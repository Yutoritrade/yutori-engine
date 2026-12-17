// The keeper of the on-chain core (YutoriBook on HyperEVM): it finds every option in every book
// version the engine serves and moves each along — starts it once its money is in place (and its
// fuel is paid), hedges it, marks it above its floor well inside the core's 5-minute window (the
// pool covers a gap only after a recent sighting), closes it at expiry, settles it, and sweeps a
// position that landed after an option settled. On its own timer it records each market's oracle
// price into the pricing modules in the first minute of every hour.
//
// Anyone may do all of this on chain; the engine's keeper makes sure it happens. It sends only to
// HyperEVM (never Elysium), so it runs apart from the trading loop. Transactions go out back to back
// (a local nonce) and their receipts are awaited together at the end of a pass, the most urgent
// options first, so hundreds of options fit in one pass.
//
// The decisions are plain code over a narrow chain interface (KeeperChain), tested without a chain
// in test/keeper.test.ts; hyperEvmKeeper() is the real chain.

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, nonceManager, parseAbi, type Block, type Hex, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { batchedRead, BOOK_ABI, HYPEREVM_RPC, MULTICALL_CHUNK, multicallBatcher, revertedError, STATUS } from "./onchain.js";
import { rpcHttp } from "./rpc.js";

export interface KeeperOption {
  status: number;
  account: `0x${string}`;
  /** Unix seconds */
  expiry: number;
  closeAt: number;
  okAt: number;
  /** False when no sighting can matter: the market is not covered, or the core already gave up its cover. */
  coverable?: boolean;
  /** The market's dex: 0 is Hyperliquid's own; any other is a HIP-3 dex, whose floor waits for the mark (breachAt). */
  dex?: number;
  /** The owner set a take profit: anyone may close the option once it is worth that (YutoriBook.takeProfit). */
  takeProfit?: boolean;
}

export type Fn = "rebalance" | "observe" | "close" | "forceSettle" | "sweep" | "confirmWithdrawal" | "record" | "recordMany" | GiftFn;
/** A gift box's calls the keeper sends for people with no gas (YutoriGift.sol): anyone may send them. */
export type GiftFn = "claim" | "withdraw";
/** Gift calls waiting at most; one gift's withdrawal at most this often (each costs the keeper gas). */
const MAX_RELAYS = 20;
const RELAY_WITHDRAW_EVERY_MS = 5 * 60_000;
/**
 * Sent: `done` settles true once mined successfully, false if it reverted, "timeout" if never seen mined.
 * Not sent: the revert's error name, or the message; `missing` when the revert says the function is
 * not there at all (an unknown selector, or a revert with no data), never for a timeout or RPC error.
 */
export type SendResult = { ok: true; hash: string; done: Promise<boolean | "timeout"> } | { ok: false; error: string; missing?: boolean };

export interface KeeperChain {
  /** The latest block's timestamp, seconds. */
  time(): Promise<number>;
  optionCount(book: `0x${string}`): Promise<number>;
  option(book: `0x${string}`, id: number): Promise<KeeperOption>;
  /** Every market listed on a book. Throws on a read failure (never a short list). */
  markets(book: `0x${string}`): Promise<{ id: number; live: boolean }[]>;
  /** The account's traded markets (by index) that still hold a position. */
  openPositions(book: `0x${string}`, account: `0x${string}`): Promise<number[]>;
  /** When the account's last withdrawal went out (unix seconds, 0: none open). */
  withdrawalAt?(book: `0x${string}`, account: `0x${string}`): Promise<number>;
  /** Simulate, then broadcast without waiting: a revert never costs gas and comes back by its error's name. */
  send(target: `0x${string}`, fn: Fn, args: readonly unknown[]): Promise<SendResult>;
  /** After a send that never mined: start the nonce over from the chain. */
  resync(): Promise<void>;
  /** HYPE left for gas on the keeper's own key. */
  balance?(): Promise<number>;
  /** The hour each market was last recorded in on a pricing module (0: never); one read for all. */
  lastHours?(module: `0x${string}`, ids: number[]): Promise<number[]>;
  /** When a HIP-3 option's floor breach was first sighted (unix seconds, 0: none). */
  breachAt?(book: `0x${string}`, id: number): Promise<number>;
  /**
   * Simulates many calls together (one round trip), for calls whose answer does not depend on who
   * sends them. Each answer: null if it would go through, the revert's error name (as `send` gives
   * it) if not, undefined if unknown. Throws when the batch fails as a whole.
   */
  probe?(calls: readonly Probe[]): Promise<({ error: string; missing?: boolean } | null | undefined)[]>;
}

export type Probe = { target: `0x${string}`; fn: Fn; args: readonly unknown[] };
/** Only these are probed in a batch: anyone may call them and nothing in them depends on the sender. `close` and `forceSettle` do (the owner may), so they always simulate as the keeper; a close at a take profit is the exception: its "not yet" is the same for anyone but the owner. */
const PROBED: readonly Fn[] = ["rebalance", "observe"];
/** A book that answered it has no take profit is asked again after this long (a sub-call can also fail for gas). */
const NO_TAKE_PROFIT_MS = 10 * 60_000;
const probeKey = (target: string, fn: Fn, args: readonly unknown[]) => `${target.toLowerCase()}:${fn}:${args.map(String).join(",")}`;

/** A selector the contract does not know: the function is missing, so fall back. */
const MISSING = /selector was not recognized|unrecognized (function )?selector|unknown selector/i;
/** The core's BREACH_HOLD: a HIP-3 floor closes once a breach held this long at the mark too. */
export const BREACH_HOLD = 60;
/** Rebalance answering NotYet this long (oracle below the floor, mark above): the option is not hedged. */
export const NOT_HEDGED_ALERT = 300;

/** Answers that only mean "not now": the option is fine and the next pass tries again. */
/** How long a withdrawal is watched for its confirm: the book's WITHDRAW_LAND_MAX (10 min), after which it lapses on its own. */
const CONFIRM_WATCH = 11 * 60;
/** At most this many withdrawals watched at once: a stranger asking for many costs a few reverted simulations, no gas. */
const MAX_CONFIRMS = 200;
/** Confirms sent in one pass at most: options come first. */
const CONFIRMS_PER_PASS = 5;
const BENIGN = /^(InFlight|NothingToDo|NotYet|NotActive|Done|NotNow|PriceGap|AccountBusy)\b/;

/** How often an option above its floor is marked: well inside the core's 5-minute window. */
export const OBSERVE_EVERY = 120;
/** A settled option's account is checked for a late position this long. */
export const SWEEP_WATCH = 3_600;
/** The core lets anyone force-settle a close stuck this long (two of its FORCE_AFTER weeks). */
export const FORCE_ANYONE_AFTER = 14 * 86_400;
/** The core settles a flat close this long after its last order (SETTLE_DELAY): the keeper is woken then. */
export const SETTLE_DELAY = 30;
/** Past the due second, a little more for the block that carries it. */
const WAKE_SLACK_MS = 1_500;
/** Records are sent until this many seconds into the hour (the module takes them in the first 60). */
export const RECORD_UNTIL = 45;
/** Markets recorded per transaction (about 80k gas each, well under a small block). */
export const RECORD_BATCH = 20;
/** A funding option started this many times without starting is left alone for a while. */
export const START_TRIES = 6;
export const START_BACKOFF = 600;
/**
 * A call that passed its simulation but reverted in its block (HyperCore reads can differ between the
 * two while a transfer lands) waits before it is sent again: 10 s, doubled each time, at most 2 min
 * (a floor close must never wait long). Without it the same doomed call went out every few seconds.
 */
export const REVERT_WAIT_MS = 10_000;
export const REVERT_WAIT_MAX_MS = 120_000;
const REVERT_FORGET_MS = 10 * 60_000;
/** How long the receipts of one pass are awaited. */
const SETTLE_MS = 45_000;
/** HyperEVM keeps only a few pending transactions per sender: never more than this in flight. */
export const MAX_IN_FLIGHT = 6;
/** Simulations and reads per batch, ahead of the options they are for. */
export const PROBE_CHUNK = MULTICALL_CHUNK;
/** A batched simulation older than this is taken again before it decides anything. */
export const PROBE_FRESH_MS = 3_000;
type Pending = { what: string; done: Promise<boolean | "timeout">; key?: string };
type Work = { book: `0x${string}`; id: number; o: KeeperOption; urgency: number };

interface BookState {
  next: number;
  live: number[];
}

export interface KeeperState {
  books: Record<string, BookState>;
  /** "book:account" → watched for a late position until then. */
  sweeps: Record<string, { book: `0x${string}`; until: number }>;
  /** Funding options: how many starts went out, and when to try again after a pause. */
  starts: Record<string, { n: number; pauseUntil?: number }>;
  /** "book:account" → a withdrawal to confirm once it is seen leaving (anyone may), until then. */
  confirms?: Record<string, { book: `0x${string}`; until: number }>;
}

export class OnchainKeeper {
  private state: KeeperState;
  private running = false;
  private recording = false;
  /** A pass asked for at a set time (a close that can settle then), not on the next tick. */
  private wake: { at: number; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Pricing modules without recordMany (an older version): recorded one market at a time. */
  private singleOnly = new Set<string>();
  /** When each kind of failure was last reported, so a repeating one does not flood the alerts. */
  private reported = new Map<string, number>();
  /** Gift calls asked for over HTTP, sent at the start of the next pass. */
  private relays: { box: `0x${string}`; fn: GiftFn; args: readonly unknown[] }[] = [];
  private relayedAt = new Map<string, number>();
  /** Markets per book, read once an hour. */
  private marketCache = new Map<string, { at: number; ids: number[] }>();
  /** "module:market" recorded in `recordHour`. */
  private recorded = { hour: -1, done: new Set<string>(), missedAlerted: -1, sawWindow: false, complete: false };
  /** Options left waiting for their fuel (or running without it), noted once each while they are live. */
  private unfueledNoted = new Set<string>();
  /** Calls that reverted on chain: how many times in a row, and not before when they go again. */
  private reverts = new Map<string, { n: number; until: number }>();
  /** HIP-3 options whose rebalance answers NotYet: since when (chain seconds), and whether that was said. */
  private notYetSince = new Map<string, number>();
  private notHedgedAlerted = new Set<string>();
  /** Transactions sent by either timer and not yet settled: the nonce is never reset under one of them. */
  private flying = 0;
  /** A receipt that never came asked for a nonce reset; it waits until nothing is in flight. */
  private resyncDue = false;
  readonly stats = { ticks: 0, sent: 0, failed: 0, lastTickAt: 0, lastTickSeconds: 0, records: 0, missedRecordHours: 0, gas: null as number | null, lastError: "" };
  private gasCheckedAt = 0;
  /** This pass's batched simulations (probeKey → answer), taken at `answeredAt` (Date.now; 0: stale). */
  private answers = new Map<string, { error: string; missing?: boolean } | null | undefined>();
  private answeredAt = 0;
  /** HIP-3 breach sightings read with them ("book:id" → unix seconds). */
  private breaches = new Map<string, number>();
  private probeDown = false;

  constructor(
    private readonly opts: {
      books: `0x${string}`[];
      /** Pricing modules to record into, each with the book whose markets it prices. */
      pricing: { module: `0x${string}`; book: `0x${string}` }[];
      chain: KeeperChain;
      /** Whether an option's fuel is paid: unpaid ones are not started (closes and voids still are). */
      fueled?: (book: `0x${string}`, id: number) => boolean;
      /** An option running with no fuel set aside (its owner started it): not hedged or marked, only closed where the core allows. */
      unfueled?: (book: `0x${string}`, id: number) => boolean;
      /** Whether the pool's cover may still apply (the Hard Floor service knows): only then is a sighting worth its gas. */
      covered?: (book: `0x${string}`, id: number, account: `0x${string}`) => boolean;
      /** The local clock, ms (tests set it to the chain's). */
      now?: () => number;
      /** Below this much HYPE for gas the keeper raises an alert (it would stop sending once it runs dry). */
      minGas?: number;
      file?: string;
      log?: (line: string) => void;
      alert?: (text: string) => void;
    },
  ) {
    this.state = { books: {}, sweeps: {}, starts: {} };
    if (opts.file) {
      this.lock(opts.file);
      if (existsSync(opts.file)) {
        try {
          this.state = { ...this.state, ...(JSON.parse(readFileSync(opts.file, "utf8")) as Partial<KeeperState>) };
        } catch (e) {
          this.log(`state file unreadable, starting over: ${(e as Error).message}`);
        }
      }
    }
    this.state.sweeps ??= {};
    this.state.starts ??= {};
    this.state.confirms ??= {};
    for (const b of opts.books) this.state.books[b.toLowerCase()] ??= { next: 0, live: [] };
  }

  /** One keeper per state file (and so per key): a second one would race it for nonces. */
  private lock(file: string) {
    const lockFile = `${file}.lock`;
    if (existsSync(lockFile)) {
      const pid = Number(readFileSync(lockFile, "utf8"));
      let alive = false;
      try {
        if (pid && pid !== process.pid) {
          process.kill(pid, 0);
          alive = true;
        }
      } catch {
        alive = false;
      }
      if (alive) throw new Error(`another keeper (pid ${pid}) is running on ${file}`);
    }
    writeFileSync(lockFile, String(process.pid));
    const release = () => {
      try {
        if (readFileSync(lockFile, "utf8") === String(process.pid)) unlinkSync(lockFile);
      } catch {
        /* gone already */
      }
    };
    process.once("exit", release);
  }

  private log(line: string) {
    (this.opts.log ?? console.log)(`[keeper ${new Date().toISOString()}] ${line}`);
  }

  private save() {
    if (!this.opts.file) return;
    writeFileSync(`${this.opts.file}.tmp`, JSON.stringify(this.state));
    renameSync(`${this.opts.file}.tmp`, this.opts.file);
  }

  /** Live options per book, for the health page. */
  summary() {
    return Object.fromEntries(Object.entries(this.state.books).map(([b, s]) => [b, { live: s.live.length, next: s.next }]));
  }

  private fail(what: string, raw: string, alertKey?: string) {
    const error = raw.replace(/https?:\/\/\S+/g, "<rpc>");
    this.stats.failed++;
    this.stats.lastError = `${what}: ${error}`.slice(0, 300);
    this.log(`${what} failed: ${error.slice(0, 200)}`);
    // Numbers and hashes vary from one failure to the next; the kind does not.
    const key = alertKey ?? `${what.split(" ")[0]}:${error.replace(/0x[0-9a-fA-F]+/g, "0x").replace(/\d+/g, "#").slice(0, 60)}`;
    const at = Date.now();
    if (at - (this.reported.get(key) ?? 0) > 3_600_000) {
      this.reported.set(key, at);
      this.opts.alert?.(`keeper: ${what} failed: ${error.slice(0, 200)}`);
    }
  }

  /** Sends one call; the receipt joins `pending`. False if it was not sent (simulated revert or error). */
  private async send(target: `0x${string}`, fn: Fn, args: readonly unknown[], what: string, pending: Pending[], waitKey?: string): Promise<boolean> {
    return (await this.trySend(target, fn, args, what, pending, waitKey)).sent;
  }

  /** As `send`, with the answer that stopped it. */
  private async trySend(target: `0x${string}`, fn: Fn, args: readonly unknown[], what: string, pending: Pending[], waitKey = ""): Promise<{ sent: boolean; error?: string }> {
    const rkey = `${target.toLowerCase()}:${fn}:${args.map(String).join(",")}${waitKey}`;
    if ((this.reverts.get(rkey)?.until ?? 0) > (this.opts.now ?? Date.now)()) return { sent: false, error: "waits after a revert" };
    // The chain holds only a few pending transactions per sender: let those land before sending more.
    // What landed may change what a call would do: the batched simulations are taken again.
    if (pending.length >= MAX_IN_FLIGHT) {
      await this.settle(pending.splice(0));
      this.answers.clear();
      this.answeredAt = 0;
    }
    // A batched simulation that said "not now" stands for this one. Anything else (it would go
    // through, a real failure, or unknown) simulates again as the keeper, so sends and alerts are as before.
    const k = probeKey(target, fn, args);
    const known = this.answers.get(k);
    this.answers.delete(k);
    if (known && BENIGN.test(known.error)) return { sent: false, error: known.error };
    let r: SendResult;
    try {
      r = await this.opts.chain.send(target, fn, args);
    } catch (e) {
      this.fail(what, (e as Error).message);
      return { sent: false, error: (e as Error).message };
    }
    if (r.ok) {
      this.stats.sent++;
      this.log(`${what} ${r.hash}`);
      this.track(pending, what, r.done, rkey);
      return { sent: true };
    }
    if (!BENIGN.test(r.error)) this.fail(what, r.error);
    return { sent: false, error: r.error };
  }

  /** A sent transaction joins `pending`, and counts as in flight (for both timers) until it is settled. */
  private track(pending: Pending[], what: string, done: Promise<boolean | "timeout">, key?: string) {
    this.flying++;
    pending.push({ what, done, key });
  }

  /** Resets the nonce if a reset is due and neither timer has a transaction in flight. */
  private async resyncIfIdle() {
    if (!this.resyncDue || this.flying > 0) return;
    this.resyncDue = false;
    await this.opts.chain.resync().catch(() => undefined);
  }

  /** Waits for a pass's receipts together. One that never comes resets the nonce, once nothing else is in flight. */
  private async settle(pending: Pending[]) {
    if (!pending.length) return;
    let timedOut = false;
    const results = await Promise.all(
      pending.splice(0).map((p) =>
        Promise.race([p.done.catch(() => "timeout" as const), new Promise<"timeout">((r) => setTimeout(() => r("timeout"), SETTLE_MS + 5_000))]).then((r) => {
          this.flying--;
          if (r === "timeout") timedOut = true;
          else if (!r) {
            this.fail(p.what, "reverted on chain");
            if (p.key) {
              const nowMs = (this.opts.now ?? Date.now)();
              const last = this.reverts.get(p.key);
              // One long after the last wait ended is a new story, not the same call failing again.
              const n = last && nowMs - last.until < REVERT_FORGET_MS ? last.n + 1 : 1;
              this.reverts.set(p.key, { n, until: nowMs + Math.min(REVERT_WAIT_MS * 2 ** (n - 1), REVERT_WAIT_MAX_MS) });
            }
          } else if (p.key) this.reverts.delete(p.key);
          return r;
        }),
      ),
    );
    if (timedOut) {
      this.fail("receipts", `${results.filter((r) => r === "timeout").length} not mined in ${SETTLE_MS / 1000}s; nonce resynced`, "receipts");
      // Never under the other timer's transactions: they would be sent again with the same nonces.
      this.resyncDue = true;
    }
    await this.resyncIfIdle();
  }

  // ── options ────────────────────────────────────────────────────────────────

  /** One pass over every option. Never two at once; a failure in one option or book never stops the others. */
  /** A pass at chain second `at` (now is the chain's second); the earliest asked for wins. */
  private wakeAt(at: number, now: number) {
    if (this.wake && this.wake.at <= at) return;
    if (this.wake) clearTimeout(this.wake.timer);
    const fire = () => {
      this.wake = null;
      // A pass under way: try again in a moment, so the wake is not lost to it.
      if (this.running) this.wake = { at, timer: setTimeout(fire, 1_000) };
      else void this.tick();
    };
    this.wake = { at, timer: setTimeout(fire, Math.max(0, at - now) * 1000 + WAKE_SLACK_MS) };
    (this.wake.timer as { unref?: () => void }).unref?.();
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    const started = Date.now();
    const pending: Pending[] = [];
    try {
      await this.resyncIfIdle();
      const now = await this.opts.chain.time();
      // Someone is waiting on a gift: those go first.
      await this.sendRelays(pending);
      const busy = new Set<string>();
      // Every book read together (one batch on a real chain), then taken in order.
      const perBook = await Promise.all(
        this.opts.books.map((book) => {
          const found: Work[] = [];
          return this.collect(book, now, busy, found).then(
            () => found,
            (e: Error) => (this.fail(`book ${book.slice(0, 8)}`, e.message), found),
          );
        }),
      );
      const work = perBook.flat();
      // The most urgent first: past expiry or a close under way, then the longest unseen.
      work.sort((a, b) => a.urgency - b.urgency);
      // Only live options are remembered as noted: the set never outgrows the books.
      const live = new Set(work.map((w) => `${w.book.toLowerCase()}:${w.id}`));
      for (const k of this.unfueledNoted) if (!live.has(k)) this.unfueledNoted.delete(k);
      for (const k of this.notYetSince.keys()) if (!live.has(k)) (this.notYetSince.delete(k), this.notHedgedAlerted.delete(k));
      // Simulations (and breach reads) are taken in batches just ahead of the options they are for.
      let probedTo = 0;
      for (let i = 0; i < work.length; i++) {
        if (this.opts.chain.probe && (i >= probedTo || Date.now() - this.answeredAt > PROBE_FRESH_MS)) probedTo = await this.prefetch(work, i, now);
        const w = work[i]!;
        await this.step(w.book, w.id, w.o, now, pending);
      }
      this.answers.clear();
      this.breaches.clear();
      await this.sweep(now, busy, pending);
      await this.confirmWithdrawals(now, pending);
      await this.settle(pending);
      await this.checkGas(now);
      this.stats.ticks++;
      this.stats.lastTickAt = now;
      this.stats.lastTickSeconds = (Date.now() - started) / 1000;
      this.save();
    } catch (e) {
      this.fail("tick", (e as Error).message);
    } finally {
      // Left unsettled by a failed pass: no longer counted, so a due nonce reset is not held forever.
      this.flying -= pending.length;
      this.answers.clear();
      this.breaches.clear();
      this.running = false;
    }
  }

  /** The calls `step` would simulate for an option that anyone may make: what a batch can answer ahead. */
  private probesFor(book: `0x${string}`, id: number, o: KeeperOption, now: number): Probe[] {
    const key = `${book.toLowerCase()}:${id}`;
    const call = (fn: Fn): Probe => ({ target: book, fn, args: [BigInt(id)] });
    if (o.status === STATUS.Funding) {
      if (now >= o.expiry || (this.opts.fueled && !this.opts.fueled(book, id))) return [];
      const s = this.state.starts[key];
      return s?.pauseUntil && now < s.pauseUntil ? [] : [call("rebalance")];
    }
    if (o.status !== STATUS.Active || now >= o.expiry || this.opts.unfueled?.(book, id)) return [];
    // An observe may follow (a breach on HIP-3, or a sighting due): asked ahead too, in case.
    const out = o.takeProfit ? [call("close"), call("rebalance")] : [call("rebalance")];
    return o.dex || (o.coverable !== false && now - o.okAt >= OBSERVE_EVERY) ? [...out, call("observe")] : out;
  }

  /**
   * Simulates the next options' calls in one batch (with their breach reads), up to PROBE_CHUNK.
   * Returns the index of the first option not covered. A batch that fails leaves every call to
   * simulate on its own, as before (said once until batches work again).
   */
  private async prefetch(work: Work[], from: number, now: number): Promise<number> {
    const calls: Probe[] = [];
    const reads: { key: string; book: `0x${string}`; id: number }[] = [];
    let i = from;
    for (; i < work.length; i++) {
      const { book, id, o } = work[i]!;
      const c = this.probesFor(book, id, o, now).filter((p) => PROBED.includes(p.fn) || (p.fn === "close" && o.takeProfit));
      const breach = !!(o.dex && this.opts.chain.breachAt && o.status === STATUS.Active && now < o.expiry && !this.opts.unfueled?.(book, id));
      if (i > from && calls.length + reads.length + c.length + (breach ? 1 : 0) > PROBE_CHUNK) break;
      calls.push(...c);
      if (breach) reads.push({ key: `${book.toLowerCase()}:${id}`, book, id });
    }
    this.answers.clear();
    this.breaches.clear();
    const [answers, breaches] = await Promise.all([
      calls.length
        ? this.opts.chain.probe!(calls).then(
            (a) => (this.probeDown && this.log("batched simulations work again"), (this.probeDown = false), a),
            (e: Error) => {
              if (!this.probeDown) this.log(`batched simulations failed, each call simulates on its own for now: ${e.message.split("\n")[0]!.replace(/https?:\/\/\S+/g, "<rpc>")}`);
              this.probeDown = true;
              return [];
            },
          )
        : [],
      Promise.all(reads.map((r) => this.opts.chain.breachAt!(r.book, r.id).catch(() => 0))),
    ]);
    calls.forEach((c, k) => answers[k] !== undefined && this.answers.set(probeKey(c.target, c.fn, c.args), answers[k]));
    reads.forEach((r, k) => this.breaches.set(r.key, breaches[k]!));
    this.answeredAt = Date.now();
    return i;
  }

  private async collect(book: `0x${string}`, now: number, busy: Set<string>, work: Work[]) {
    const st = this.state.books[book.toLowerCase()]!;
    // The count and the options already known are read together; new ones after.
    const known = st.live.slice();
    const [count, first] = await Promise.all([this.opts.chain.optionCount(book), this.readOptions(book, known)]);
    const fresh: number[] = [];
    while (st.next < count) fresh.push(st.next++);
    st.live.push(...fresh);
    const reads = [...first, ...(await this.readOptions(book, fresh))];
    const still: number[] = [];
    for (const r of reads) {
      if ("e" in r) {
        still.push(r.id);
        this.fail(`option ${r.id}`, r.e.message);
        continue;
      }
      const { id, o } = r;
      if (o.status === STATUS.Closed || o.status === STATUS.Void) {
        if (o.status === STATUS.Closed) this.state.sweeps[`${book.toLowerCase()}:${o.account.toLowerCase()}`] = { book, until: now + SWEEP_WATCH };
        delete this.state.starts[`${book.toLowerCase()}:${id}`];
        continue;
      }
      still.push(id);
      busy.add(`${book.toLowerCase()}:${o.account.toLowerCase()}`);
      const urgency =
        o.status === STATUS.Closing || (o.status === STATUS.Active && now >= o.expiry) ? -1e12 : o.status === STATUS.Active ? o.okAt : o.status === STATUS.Funding ? 1e12 : 0;
      work.push({ book, id, o, urgency });
    }
    st.live = still;
  }

  /** Options read together; one that cannot be read comes back as its error. */
  private readOptions(book: `0x${string}`, ids: number[]) {
    return Promise.all(ids.map((id) => this.opts.chain.option(book, id).then((o) => ({ id, o }), (e: Error) => ({ id, e }))));
  }

  /** What one option needs now. */
  private async step(book: `0x${string}`, id: number, o: KeeperOption, now: number, pending: Pending[]) {
    const tag = `${book.slice(0, 8)}#${id}`;
    const key = `${book.toLowerCase()}:${id}`;
    if (o.status === STATUS.Funding) {
      // Past expiry a funding option is called off (anyone may).
      if (now >= o.expiry) {
        await this.send(book, "close", [BigInt(id)], `void ${tag}`, pending);
        return;
      }
      if (this.opts.fueled && !this.opts.fueled(book, id)) {
        if (!this.unfueledNoted.has(key)) {
          this.unfueledNoted.add(key);
          this.log(`${tag} waits for its fuel: not started`);
        }
        return;
      }
      const s = (this.state.starts[key] ??= { n: 0 });
      if (s.pauseUntil && now < s.pauseUntil) return;
      if (await this.send(book, "rebalance", [BigInt(id)], `start ${tag}`, pending)) {
        s.n++;
        // Each start re-places money Hyperliquid did not take: past a few, something is wrong.
        if (s.n >= START_TRIES) {
          s.n = 0;
          s.pauseUntil = now + START_BACKOFF;
          this.fail(`start ${tag}`, `still funding after ${START_TRIES} tries; paused ${START_BACKOFF / 60} min`, `funding:${key}`);
        }
      }
      return;
    }
    if (o.status === STATUS.Active) {
      if (now >= o.expiry) {
        await this.send(book, "close", [BigInt(id)], `expiry close ${tag}`, pending);
        return;
      }
      if (this.opts.unfueled?.(book, id)) {
        // Started by its owner without fuel: the engine does not hedge or mark it. It is closed only
        // where the core lets anyone (at its floor); a close that is not allowed fails its simulation.
        if (!this.unfueledNoted.has(key)) {
          this.unfueledNoted.add(key);
          this.fail(`${tag}`, "running without its fuel set aside: not hedged or marked; closed at its floor or expiry", `unfueled:${key}`);
        }
        await this.send(book, "close", [BigInt(id)], `unfueled close ${tag}`, pending);
        return;
      }
      // HIP-3: a floor breach sighted at the oracle waits for the mark. While the sighting is young,
      // a close either clears it (the mark is above the floor) or closes once it held a minute;
      // failing both, an observe moves okAt past the sighting, which ends it.
      if (o.dex && this.opts.chain.breachAt) {
        const at = this.breaches.get(key) ?? (await this.opts.chain.breachAt(book, id).catch(() => 0));
        if (at > 0 && now - at < 2 * BREACH_HOLD) {
          if (await this.send(book, "close", [BigInt(id)], `breach close ${tag}`, pending)) return;
          if (await this.send(book, "observe", [BigInt(id)], `breach observe ${tag}`, pending)) return;
        }
      }
      // The owner's take profit, before another hedge: the book refuses (NotYet) until it is reached.
      // A price hovering at the target can revert in its block: that wait is its own, never an expiry close's.
      if (o.takeProfit && (await this.send(book, "close", [BigInt(id)], `take profit ${tag}`, pending, ":tp"))) return;
      // Hedge (and at the floor, begin the close); then the sighting the pool's cover relies on.
      const reb = await this.trySend(book, "rebalance", [BigInt(id)], `rebalance ${tag}`, pending);
      if (o.dex) this.watchNotYet(key, tag, reb, now);
      const traded = reb.sent;
      // A sighting costs gas and only matters to the pool's cover: none for an option that cannot get one.
      const sighting = o.coverable !== false && (this.opts.covered?.(book, id, o.account) ?? true);
      if (!traded && sighting && now - o.okAt >= OBSERVE_EVERY) await this.send(book, "observe", [BigInt(id)], `observe ${tag}`, pending);
      return;
    }
    if (o.status === STATUS.Closing) {
      // A close settles SETTLE_DELAY after its order: a pass runs then, not up to a tick later.
      if (o.closeAt && now < o.closeAt + SETTLE_DELAY) this.wakeAt(o.closeAt + SETTLE_DELAY, now);
      if (o.closeAt && now >= o.closeAt + FORCE_ANYONE_AFTER) {
        await this.send(book, "forceSettle", [BigInt(id)], `force settle ${tag}`, pending);
        return;
      }
      await this.send(book, "close", [BigInt(id)], `close ${tag}`, pending);
    }
  }

  /**
   * A HIP-3 option whose rebalance keeps answering NotYet sits below its floor at the oracle and
   * above it at the mark: the core neither hedges nor closes it. Said once, after a few minutes.
   */
  private watchNotYet(key: string, tag: string, r: { sent: boolean; error?: string }, now: number) {
    if (r.sent || !/^NotYet\b/.test(r.error ?? "")) {
      this.notYetSince.delete(key);
      this.notHedgedAlerted.delete(key);
      return;
    }
    const since = this.notYetSince.get(key) ?? now;
    this.notYetSince.set(key, since);
    if (now - since <= NOT_HEDGED_ALERT || this.notHedgedAlerted.has(key)) return;
    this.notHedgedAlerted.add(key);
    const text = `${tag} on a HIP-3 market has answered NotYet to every rebalance for ${Math.round((now - since) / 60)} min: below its floor at the oracle, above it at the mark, so it is not being hedged`;
    this.log(text);
    this.opts.alert?.(`keeper: ${text}`);
  }

  /** A position that landed after its option settled is closed reduce-only, so the account is free again. */
  private async sweep(now: number, busy: Set<string>, pending: Pending[]) {
    const watched: { s: { book: `0x${string}` }; account: `0x${string}` }[] = [];
    for (const [key, s] of Object.entries(this.state.sweeps)) {
      // A new option on the account owns what it holds now: nothing there is left over any more.
      if (now > s.until || busy.has(key)) {
        delete this.state.sweeps[key];
        continue;
      }
      watched.push({ s, account: key.split(":")[1] as `0x${string}` });
    }
    // Every watched account read together (one batch on a real chain); then the sweeps go out.
    const open = await Promise.all(watched.map(({ s, account }) => this.opts.chain.openPositions(s.book, account).then((v) => ({ v }), (e: Error) => ({ e }))));
    for (const [i, { s, account }] of watched.entries()) {
      const r = open[i]!;
      try {
        if ("e" in r) throw r.e;
        for (const index of r.v) {
          await this.send(s.book, "sweep", [account, BigInt(index)], `sweep ${account.slice(0, 8)}/${index}`, pending);
        }
      } catch (e) {
        this.fail(`sweep ${account.slice(0, 8)}`, (e as Error).message);
      }
    }
  }

  /**
   * The site asks after a withdrawal: the keeper confirms it once it is seen leaving, so the trader
   * signs once. Only for the books it keeps, a bounded number at a time, each for at most CONFIRM_WATCH.
   */
  /**
   * A gift call to send in the next pass (the caller checked it simulates). False when too many wait,
   * or this gift's withdrawal went out moments ago.
   */
  relay(box: `0x${string}`, fn: GiftFn, args: readonly unknown[], nowMs = Date.now()): boolean {
    const key = `${box.toLowerCase()}:${fn}`;
    if (this.relays.length >= MAX_RELAYS || this.relays.some((r) => `${r.box.toLowerCase()}:${r.fn}` === key)) return false;
    if (fn === "withdraw" && nowMs - (this.relayedAt.get(key) ?? -Infinity) < RELAY_WITHDRAW_EVERY_MS) return false;
    this.relays.push({ box, fn, args });
    if (fn === "withdraw") this.relayedAt.set(key, nowMs);
    for (const [k, at] of this.relayedAt) if (nowMs - at >= RELAY_WITHDRAW_EVERY_MS) this.relayedAt.delete(k);
    // Not on the next timer: someone is looking at a spinner.
    if (!this.running) setTimeout(() => void this.tick(), 0);
    return true;
  }

  private async sendRelays(pending: Pending[]) {
    // Half the chain's in-flight room at most: the options' own sends come next in the pass. The rest waits for the next pass.
    for (const r of this.relays.splice(0, Math.max(1, Math.floor(MAX_IN_FLIGHT / 2)))) {
      const what = `gift ${r.fn} ${r.box.slice(0, 8)}`;
      let sent = false;
      try {
        const s = await this.opts.chain.send(r.box, r.fn, r.args);
        if (s.ok) {
          sent = true;
          this.stats.sent++;
          this.log(`${what} ${s.hash}`);
          this.track(pending, what, s.done);
        } else this.log(`${what} not sent: ${s.error}`); // someone else's mistake, not the keeper's: no alert
      } catch (e) {
        this.log(`${what} failed: ${(e as Error).message.split("\n")[0]}`);
      }
      // Nothing went out: the holder may ask again at once.
      if (!sent) this.relayedAt.delete(`${r.box.toLowerCase()}:${r.fn}`);
    }
  }

  askConfirm(book: `0x${string}`, account: `0x${string}`, now: number): boolean {
    if (!this.opts.books.some((b) => b.toLowerCase() === book.toLowerCase())) return false;
    const confirms = (this.state.confirms ??= {});
    const key = `${book.toLowerCase()}:${account.toLowerCase()}`;
    if (!confirms[key] && Object.keys(confirms).length >= MAX_CONFIRMS) return false;
    confirms[key] = { book, until: now + CONFIRM_WATCH };
    return true;
  }

  private async confirmWithdrawals(now: number, pending: Pending[]) {
    const confirms = (this.state.confirms ??= {});
    let sends = 0;
    for (const [key, c] of Object.entries(confirms)) {
      if (now > c.until || sends >= CONFIRMS_PER_PASS) {
        if (now > c.until) delete confirms[key];
        continue;
      }
      const account = key.split(":")[1] as `0x${string}`;
      // Only a real withdrawal, still recent: the book clears an empty slot too (confirmWithdrawal
      // succeeds with nothing to confirm), so without this anyone could make the keeper spend gas.
      if (!this.opts.chain.withdrawalAt) {
        delete confirms[key];
        continue;
      }
      let at: number;
      try {
        at = await this.opts.chain.withdrawalAt(c.book, account);
      } catch (e) {
        this.fail(`withdrawal ${account.slice(0, 8)}`, (e as Error).message);
        continue;
      }
      if (at === 0 || now - at > CONFIRM_WATCH) {
        delete confirms[key];
        continue;
      }
      sends++;
      // NotYet until Hyperliquid shows the money gone: asked again next pass.
      const r = await this.trySend(c.book, "confirmWithdrawal", [account], `confirm withdrawal ${account.slice(0, 8)}`, pending);
      if (r.sent) delete confirms[key];
    }
  }

  /** Once an hour: is there gas left? A keeper that runs dry leaves every option unmarked. */
  private async checkGas(now: number) {
    if (!this.opts.chain.balance || now - this.gasCheckedAt < 3_600) return;
    this.gasCheckedAt = now;
    try {
      const gas = await this.opts.chain.balance();
      this.stats.gas = gas;
      const min = this.opts.minGas ?? 0.05;
      if (gas < min) this.fail("gas", `the keeper has ${gas.toFixed(4)} HYPE left for gas (below ${min}): top it up`, "gas-low");
    } catch (e) {
      this.fail("gas", (e as Error).message);
    }
  }

  // ── prices ─────────────────────────────────────────────────────────────────

  /**
   * Called every few seconds on its own timer: in the first seconds of each hour, records every live
   * market into every pricing module, retrying until each is in. A market not recorded by the end of
   * the window is reported: the module's quotes go stale after two missed hours.
   */
  async recordTick() {
    if (this.recording || !this.opts.pricing.length) return;
    // Far from the window by the local clock (a minute of slack either way): no chain read at all.
    const ms = (this.opts.now ?? Date.now)();
    // This hour is all in: nothing to read until the next one.
    if (this.recorded.complete && Math.floor(ms / 3_600_000) === this.recorded.hour) return;
    const local = Math.floor(ms / 1000) % 3_600;
    if (local > 120 && local < 3_540 && !(this.recorded.sawWindow && this.recorded.missedAlerted !== Math.floor(ms / 3_600_000))) return;
    this.recording = true;
    const pending: Pending[] = [];
    try {
      await this.resyncIfIdle();
      const now = await this.opts.chain.time();
      const hour = Math.floor(now / 3_600);
      const into = now % 3_600;
      if (hour !== this.recorded.hour) this.recorded = { hour, done: new Set(), missedAlerted: this.recorded.missedAlerted, sawWindow: false, complete: false };
      if (into < RECORD_UNTIL) this.recorded.sawWindow = true;
      // Outside the window there is nothing to send, and nothing to report for an hour it did not see.
      if (into >= RECORD_UNTIL && (!this.recorded.sawWindow || this.recorded.missedAlerted === hour)) return;
      const want: { module: `0x${string}`; id: number }[] = [];
      for (const p of this.opts.pricing) {
        for (const id of await this.marketsOf(p.book, now)) want.push({ module: p.module, id });
      }
      const left = want.filter((w) => !this.recorded.done.has(`${w.module}:${w.id}`));
      if (!left.length) {
        this.recorded.complete = true;
        return;
      }
      if (into >= 60) {
        // Only an hour whose window this keeper saw: started later, it cannot know what went in.
        if (this.recorded.sawWindow && this.recorded.missedAlerted !== hour) {
          this.recorded.missedAlerted = hour;
          this.stats.missedRecordHours++;
          this.fail("record", `${left.length} market(s) not recorded this hour: ${left.map((w) => `${w.module.slice(0, 8)}/${w.id}`).join(", ")}`, `record-missed:${hour}`);
        }
        return;
      }
      if (into >= RECORD_UNTIL) return; // too close to the end: it could land after the window
      const lastHours = this.opts.chain.lastHours?.bind(this.opts.chain);
      const batched: { module: `0x${string}`; ids: number[] }[] = [];
      for (const p of this.opts.pricing) {
        const ids = left.filter((w) => w.module === p.module).map((w) => w.id);
        if (!ids.length) continue;
        if (!lastHours || this.singleOnly.has(p.module)) {
          for (const id of ids) this.recordOne(p.module, id, pending);
          continue;
        }
        // One read says what is already in (by anyone); the rest goes in a few transactions, not one per market.
        const seen = await lastHours(p.module, ids);
        const todo = ids.filter((id, i) => {
          if (seen[i] === hour) this.recorded.done.add(`${p.module}:${id}`);
          return seen[i] !== hour;
        });
        for (let i = 0; i < todo.length; i += RECORD_BATCH) batched.push({ module: p.module, ids: todo.slice(i, i + RECORD_BATCH) });
      }
      for (const b of batched) {
        let r: SendResult;
        try {
          r = await this.opts.chain.send(b.module, "recordMany", [b.ids]);
        } catch (e) {
          this.fail(`record ${b.module}`, (e as Error).message);
          continue;
        }
        if (r.ok) {
          this.log(`record ${b.module.slice(0, 8)} ${b.ids.length} market(s) ${r.hash}`);
          // What went in is read back from the module: a market it skipped is tried again next pass.
          this.track(
            pending,
            `record ${b.module}`,
            r.done.then(async (ok) => {
              if (ok !== true) return ok;
              const after = await lastHours!(b.module, b.ids).catch(() => [] as number[]);
              b.ids.forEach((id, i) => {
                if (after[i] === hour) {
                  this.recorded.done.add(`${b.module}:${id}`);
                  this.stats.records++;
                }
              });
              return true;
            }),
          );
        } else if (/^NotNow\b/.test(r.error)) {
          // the window closed under it
        } else if (/^Done\b/.test(r.error)) {
          // never from a batch, which skips; kept for safety
        } else if (r.missing || MISSING.test(r.error)) {
          // An older module without recordMany: one market at a time from now on.
          this.singleOnly.add(b.module);
          this.log(`record ${b.module.slice(0, 8)}: no batch (${r.error}), one market at a time`);
          for (const id of b.ids) this.recordOne(b.module, id, pending);
        } else {
          // A timeout or an RPC error says nothing about the module: the batch is tried again next pass.
          this.fail(`record ${b.module}`, r.error);
        }
      }
      await Promise.all(this.oneByOne);
      this.oneByOne = [];
      await this.settle(pending);
    } catch (e) {
      this.fail("record", (e as Error).message);
    } finally {
      // Records still going out one by one add to `pending` (and to the in-flight count) as they
      // are sent: wait for them, or that count would never come back down.
      await Promise.allSettled(this.oneByOne);
      this.oneByOne = [];
      this.flying -= pending.length;
      this.recording = false;
    }
  }

  private oneByOne: Promise<void>[] = [];

  /** One market, one transaction (an older module, or a test chain without lastHours). Sent in order. */
  private recordOne(module: `0x${string}`, id: number, pending: Pending[]) {
    const prev = this.oneByOne.at(-1) ?? Promise.resolve();
    this.oneByOne.push(
      prev.then(async () => {
        const k = `${module}:${id}`;
        let r: SendResult;
        try {
          r = await this.opts.chain.send(module, "record", [id]);
        } catch (e) {
          this.fail(`record ${k}`, (e as Error).message);
          return;
        }
        if (r.ok) {
          this.log(`record ${module.slice(0, 8)}/${id} ${r.hash}`);
          // Only a mined record counts: a receipt that timed out is tried again.
          this.track(pending, `record ${k}`, r.done.then((ok) => (ok === true && this.recorded.done.add(k), this.stats.records += ok === true ? 1 : 0, ok)));
        } else if (/^Done\b/.test(r.error)) {
          this.recorded.done.add(k); // someone recorded it already
        } else if (!/^NotNow\b/.test(r.error)) {
          this.fail(`record ${k}`, r.error);
        }
      }),
    );
  }

  private async marketsOf(book: `0x${string}`, now: number) {
    const c = this.marketCache.get(book);
    if (c && now - c.at < 3_600) return c.ids;
    const ids = (await this.opts.chain.markets(book)).filter((m) => m.live).map((m) => m.id);
    this.marketCache.set(book, { at: now, ids });
    return ids;
  }
}

// ── the real chain ──────────────────────────────────────────────────────────

const KEEPER_ABI = parseAbi([
  "struct Market { uint32 orderAsset; uint32 readId; uint32 dex; uint8 szDecimals; uint8 maxLeverage; uint8 maxSizeX; bool coverable; bool live; }",
  "function optionCount() view returns (uint256)",
  "function market(uint256 id) view returns (Market)",
  "function tradedMarkets(address account) view returns (Market[])",
  "function readOf(address account, uint32 readId) view returns (int256 held, uint64 markRaw, uint64 oracleRaw)",
  "function lastWithdrawal(address account) view returns (uint64 at, uint256 amount, int256 totalBefore)",
  "function rebalance(uint256 id)",
  "function observe(uint256 id)",
  "function close(uint256 id)",
  "function forceSettle(uint256 id)",
  "function sweep(address account, uint256 index)",
  "function confirmWithdrawal(address account)",
  "function record(uint32 marketId)",
  "function recordMany(uint32[] marketIds) returns (uint256)",
  "function lastHours(uint32[] marketIds) view returns (uint32[])",
  "function breachAt(uint256 id) view returns (uint256)",
  "function takeProfit(uint256 id) view returns (uint128)",
  // a gift box's (YutoriGift.sol), sent for its holder
  "function claim(address to, bytes signature)",
  "function withdraw(uint32 dex, uint256 amount)",
  "error NotClaimable()", "error BadClaim()", "error NotController()", "error NotAll()",
  // the core's, its library's and the pricing module's errors, so a revert comes back by name
  "error InFlight()", "error NothingToDo()", "error NotYet()", "error NotActive()", "error NoPrice()", "error PriceGap()", "error LowGas()",
  "error NotOwner()", "error AccountBusy()", "error NotFlat()", "error ReadFailed(address)", "error BadMarket()",
  "error Done()", "error NotNow()", "error NotWarm()", "error Stale()", "error VolOutOfRange(uint256)",
]);

/** The core's gas floor for calls that run the hedge module (MIN_GAS 1.2M), with room to spare. */
const BOOK_GAS_FLOOR = 1_350_000n;
const GAS_CAP = 2_800_000n;

/** A block read this recently is used again (the record timer, fees): HyperEVM makes one a second or so. */
export const BLOCK_FRESH_MS = 2_000;

/** For a chain built here: tests and measurements hand in their own transport (and log). */
export interface KeeperChainOpts {
  transport?: Transport;
  log?: (line: string) => void;
}

type Reads = Omit<KeeperChain, "send" | "resync" | "balance">;

function keeperClient(chainId: number, rpc: string | undefined, o: KeeperChainOpts) {
  if (!rpc && !o.transport) throw new Error(`no HyperEVM RPC for chain ${chainId}`);
  const url = rpc ?? "http://localhost";
  const chain = defineChain({ id: chainId, name: `hyperevm-${chainId}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [url] } }, blockTime: 1_000 });
  const pub = createPublicClient({ chain, transport: o.transport ?? rpcHttp(url, { timeout: 10_000, retryCount: 1 }), pollingInterval: 500 });
  // Reads made at the same moment go out as one eth_call (Multicall3); one by one while that fails.
  const batch = multicallBatcher(pub, o.log ?? ((line) => console.log(`[keeper ${new Date().toISOString()}] ${line}`)));
  const read = <T>(address: `0x${string}`, functionName: string, args: readonly unknown[] = []) => batchedRead<T>(batch, pub, address, KEEPER_ABI, functionName, args);
  let last: { at: number; block: Block } | null = null;
  /** The latest block, once per pass: one read in the last BLOCK_FRESH_MS is used again. */
  const recentBlock = () => (last && Date.now() - last.at <= BLOCK_FRESH_MS ? last.block : undefined);
  /** Books without a take profit (older versions): not asked for each option on every pass. */
  const noTakeProfit = new Map<string, number>();
  const hasTakeProfit = async (book: `0x${string}`, id: number): Promise<boolean> => {
    const k = book.toLowerCase();
    if (Date.now() - (noTakeProfit.get(k) ?? -Infinity) < NO_TAKE_PROFIT_MS) return false;
    try {
      return (await read<bigint>(book, "takeProfit", [BigInt(id)])) > 0n;
    } catch (e) {
      // Not read this time: the option is kept as usual, and its target asked again on the next pass.
      if (/revert/i.test((e as Error).message)) noTakeProfit.set(k, Date.now());
      return false;
    }
  };
  const reads: Reads = {
    async time() {
      let b = recentBlock();
      if (!b) {
        b = await pub.getBlock();
        last = { at: Date.now(), block: b };
      }
      return Number(b.timestamp);
    },
    async optionCount(book) {
      return Number(await read<bigint>(book, "optionCount"));
    },
    async option(book, id) {
      const [o, takeProfit] = await Promise.all([
        batchedRead<{ status: number; account: `0x${string}`; expiry: bigint; closeAt: bigint; okAt: bigint; noCover: boolean; m: { coverable: boolean; dex: number } }>(batch, pub, book, BOOK_ABI, "option", [BigInt(id)]),
        hasTakeProfit(book, id),
      ]);
      return { status: o.status, account: o.account, expiry: Number(o.expiry), closeAt: Number(o.closeAt), okAt: Number(o.okAt), coverable: o.m.coverable && !o.noCover, dex: Number(o.m.dex), takeProfit };
    },
    async breachAt(book, id) {
      return Number(await read<bigint>(book, "breachAt", [BigInt(id)]));
    },
    async markets(book) {
      const out: { id: number; live: boolean }[] = [];
      // A batch at a time, in order, until the first market that is not there.
      for (let from = 0; from < 256; from += MULTICALL_CHUNK) {
        const ids = Array.from({ length: Math.min(MULTICALL_CHUNK, 256 - from) }, (_, k) => from + k);
        const got = await Promise.allSettled(ids.map((i) => read<{ live: boolean }>(book, "market", [BigInt(i)])));
        for (const [k, g] of got.entries()) {
          if (g.status === "fulfilled") {
            out.push({ id: ids[k]!, live: g.value.live });
            continue;
          }
          // Past the last market the read reverts; any other failure must not pass for "no more markets".
          if (/revert/i.test((g.reason as Error).message)) return out;
          throw g.reason;
        }
      }
      return out;
    },
    async openPositions(book, acct) {
      const traded = await read<{ readId: number }[]>(book, "tradedMarkets", [acct]);
      const held = await Promise.all(traded.map((t) => read<readonly [bigint, bigint, bigint]>(book, "readOf", [acct, t.readId])));
      const open: number[] = [];
      held.forEach(([h], i) => h !== 0n && open.push(i));
      return open;
    },
    async withdrawalAt(book, acct) {
      const [at] = await read<readonly [bigint, bigint, bigint]>(book, "lastWithdrawal", [acct]);
      return Number(at);
    },
    async lastHours(module, ids) {
      const h = await read<readonly number[]>(module, "lastHours", [ids]);
      return h.map(Number);
    },
    async probe(calls) {
      return Promise.all(
        calls.map((c) =>
          batch(
            { target: c.target, data: encodeFunctionData({ abi: KEEPER_ABI, functionName: c.fn, args: c.args } as never) },
            (r) => (r.ok ? null : revertAnswer(r.data)),
            // No batch: unknown, so the call simulates on its own, as before.
            async () => undefined,
          ),
        ),
      );
    },
  };
  return { chain, pub, reads, recentBlock, url };
}

/** A batched simulation's revert, named as `send` names it (the error's name; else what is known). */
function revertAnswer(data: Hex): { error: string; missing?: boolean } {
  const e = revertedError(KEEPER_ABI, data);
  return e.errorName ? { error: e.errorName } : { error: e.message, missing: !data || data === "0x" };
}

/** The keeper's reads and batched simulations on HyperEVM, without a key (nothing here can send). */
export function hyperEvmKeeperReads(chainId: number, rpc = HYPEREVM_RPC[chainId], o: KeeperChainOpts = {}): Reads {
  return keeperClient(chainId, rpc, o).reads;
}

export function hyperEvmKeeper(chainId: number, key: Hex, rpc = HYPEREVM_RPC[chainId], o: KeeperChainOpts = {}): KeeperChain & { address: `0x${string}` } {
  const { chain, pub, reads, recentBlock, url } = keeperClient(chainId, rpc, o);
  // Nonces counted here, so transactions go out back to back without waiting for each other.
  const account = privateKeyToAccount(key, { nonceManager });
  const wallet = createWalletClient({ chain, transport: o.transport ?? rpcHttp(url, { timeout: 10_000 }), account });
  return {
    address: account.address,
    ...reads,
    async send(target, fn, args) {
      let gas: bigint;
      try {
        await pub.simulateContract({ address: target, abi: KEEPER_ABI, functionName: fn as never, args: args as never, account: account.address, gas: GAS_CAP });
        const est = await pub.estimateContractGas({ address: target, abi: KEEPER_ABI, functionName: fn as never, args: args as never, account: account.address });
        gas = (est * 13n) / 10n;
        // A price record reads Hyperliquid's precompiles, which cost more when it runs than the estimate
        // saw (on mainnet a listing sent at its bare estimate failed its read): more room for those.
        if (fn === "record" || fn === "recordMany") gas = (est * 3n) / 2n + 200_000n;
        if (fn !== "record" && fn !== "recordMany" && gas < BOOK_GAS_FLOOR) gas = BOOK_GAS_FLOOR;
        if (gas > GAS_CAP) gas = GAS_CAP;
      } catch (e) {
        let c: unknown = e;
        // A revert that carries nothing (no error name, no reason, no unknown signature): the call hit no function.
        let bare = false;
        for (let x: unknown = e; x; x = (x as { cause?: unknown }).cause) {
          const r = x as { name?: string; data?: unknown; reason?: string; signature?: string; raw?: string };
          if (r.name === "ContractFunctionRevertedError" && !r.data && !r.reason && !r.signature && (!r.raw || r.raw === "0x")) bare = true;
        }
        while (c && !(c as { data?: { errorName?: string } }).data?.errorName && (c as { cause?: unknown }).cause) c = (c as { cause?: unknown }).cause;
        const name = (c as { data?: { errorName?: string } })?.data?.errorName;
        return { ok: false, error: name ?? ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).split("\n")[0]!, missing: !name && bare };
      }
      // Fees with headroom, so a transaction is not left behind when the base fee moves.
      // The pass's own block while it is fresh: not read again (viem takes `block` here, untyped).
      const block = recentBlock();
      const fees = await pub.estimateFeesPerGas((block ? { block } : undefined) as never);
      const hash = await wallet.writeContract({
        address: target,
        abi: KEEPER_ABI,
        functionName: fn as never,
        args: args as never,
        gas,
        chain,
        maxFeePerGas: fees.maxFeePerGas * 2n,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      });
      const done = pub.waitForTransactionReceipt({ hash, timeout: SETTLE_MS }).then(
        (r) => r.status === "success",
        () => "timeout" as const,
      );
      return { ok: true, hash, done };
    },
    async resync() {
      nonceManager.reset({ address: account.address, chainId });
    },
    async balance() {
      return Number(await pub.getBalance({ address: account.address })) / 1e18;
    },
  };
}
