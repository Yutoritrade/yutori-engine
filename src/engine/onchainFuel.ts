// Fuel for options on the on-chain core. The engine runs on $YTR: an on-chain option is started by
// the engine's keeper only once its term's fuel is set aside in the owner's fuel tank on Elysium
// (0.02% of the option's size per day, for the whole term). As the option runs the engine burns
// what it has worked for, once an hour; when the core settles it, the last of it is burned and what
// is left is freed. An option that never starts costs nothing.
//
// Like every Elysium step this runs inside the engine's trading lock. Plain state plus two narrow
// interfaces (the book reader, the token): tested without a chain in test/onchainFuel.test.ts.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { FUEL_RATE_PER_DAY } from "./tokenomics.js";
import { budgetLeft, chainBudget, DROPPED_AFTER_MS, KEEP_MS, positionIdFor, receiptWait, rpcReason, sentNonceOf, sizeStrike, STATUS, type BookReader, type ChainBudget, type CoreOption, type TxState } from "./onchain.js";
import { ensureAllowance, isNotAllowed, type GrantStore, type GrantToken } from "./grants.js";

export interface FuelToken extends Partial<GrantToken> {
  priceUsd: number;
  /** `waitMs`: the longest a receipt is awaited; past it the error carries `sentHash` (and `sentNonce`). */
  reserveFuel(user: `0x${string}`, tokens: number, until: number, positionId: string, waitMs?: number): Promise<string>;
  burnReserved(positionId: string, tokens: number, waitMs?: number): Promise<string>;
  releaseFuel(positionId: string, waitMs?: number): Promise<string>;
  reserveOf(positionId: string): Promise<{ user: `0x${string}`; left: number } | null>;
  txState(hash: `0x${string}`, nonce?: number): Promise<TxState>;
}

export type FuelState =
  | "waiting" // funding, no fuel set aside yet: the keeper does not start it
  | "reserved" // the term's fuel is set aside: the keeper may start and run it
  | "releasing" // ended: what it used is burned; the rest is being freed
  | "done" // settled: what it used is burned, the rest freed
  | "void"; // never started: nothing burned, any reserve freed

export interface FuelEntry {
  book: `0x${string}`;
  id: string;
  user: `0x${string}`;
  state: FuelState;
  /** Tokens set aside for the term. */
  reserved?: number;
  /** Tokens burned so far. */
  burned?: number;
  /** When the reserve was made and when the term ends, unix seconds. */
  from?: number;
  until?: number;
  lastBurnAt?: number;
  /** When the option was first seen running: fuel is owed from then, never while it was still funding. */
  activeFrom?: number;
  /** The last time (s) it was seen still funding with its fuel set aside: its start came after. */
  fundingSeenAt?: number;
  /** When it was first seen ended: fuel is owed up to then, and no further. */
  endedAt?: number;
  pendingTx?: `0x${string}`;
  /** When that transaction went out (ms). */
  pendingAt?: number;
  /** Its nonce: it is taken as dropped only once another transaction used it. */
  pendingNonce?: number;
  retryAt?: number;
  note?: string;
  /** Started without its fuel (by its owner): the keeper leaves it alone until a reserve is in. */
  unfueled?: boolean;
  /** Since when its reserve has been failing (ms); past RESERVE_GIVE_UP_MS it is no longer asked for. */
  reserveFailSince?: number;
  /** The reserve is no longer tried (given up, or past the point a reserve could lock anything). */
  noReserve?: boolean;
  /** When it reached done or void (ms): dropped from the state file KEEP_MS later. */
  finishedAt?: number;
}

/** A reserve stays locked this long past expiry at most; then anyone may free it. */
const RESERVE_GRACE = 7 * 86_400;
const BURN_EVERY = 3_600;
/** A running option's fuel is looked at once a minute, not on every pass. */
const WATCH_MS = 60_000;
/** An option with its fuel set aside, waiting for the keeper's start, is looked at this often: its
 * burn counts from when it is first seen running, so a late look would leave its first minute unpaid. */
const START_WATCH_MS = 5_000;
/** A failed step (mostly an RPC hiccup) is tried again this soon. */
const RETRY_AFTER_FAIL_MS = 10_000;
const READ_BUDGET_MS = 8_000;
/** A started option whose reserve keeps failing is given up on after this long, with one alert. */
export const RESERVE_GIVE_UP_MS = 24 * 3_600_000;
/** A given-up or past-due entry is still read this often, to free or close its record when it ends. */
const IDLE_MS = 3_600_000;
const isOutOfFuel = (e: unknown) => /NotEnoughFuel|0x15993633/.test(String((e as Error)?.message ?? e));
const sentHashOf = (e: unknown) => ((e as { sentHash?: string })?.sentHash ?? null) as `0x${string}` | null;

/** Tokens for running an option of `units` at `strike` for `seconds` (a two-leg shape passes both strikes' sum: sizeStrike). */
export function termFuel(units: bigint, strike: bigint, seconds: number, priceUsd: number): number {
  const notionalUsd = (Number(units) / 1e18) * (Number(strike) / 1e18);
  return (notionalUsd * FUEL_RATE_PER_DAY * (seconds / 86_400)) / priceUsd;
}

export class OnchainFuel {
  private entries: Record<string, FuelEntry> = {};
  private next: Record<string, number> = {};
  private alerted = new Map<string, number>();

  constructor(
    private readonly opts: {
      chainId: number;
      books: `0x${string}`[];
      reader: BookReader;
      token: () => FuelToken | null;
      /** Traders' signed grants: a reserve is set aside only up to what its owner signed for. */
      grants?: GrantStore | null;
      file?: string;
      log?: (line: string) => void;
      /** Where a fuel step stuck in a retry loop is reported (once an hour per entry). */
      alert?: (text: string) => void;
      /** Told when an option's fuel is set aside: the keeper can start it now, not on its next pass. */
      onReserved?: () => void;
    },
  ) {
    if (opts.file && existsSync(opts.file)) {
      try {
        const saved = JSON.parse(readFileSync(opts.file, "utf8")) as { entries: Record<string, FuelEntry>; next: Record<string, number> };
        this.entries = saved.entries ?? {};
        this.next = saved.next ?? {};
      } catch (e) {
        // Kept aside, never lost: reserves on chain are read again as options are found.
        renameSync(opts.file, `${opts.file}.broken-${Date.now()}`);
        opts.alert?.(`fuel state file unreadable, kept aside and started over: ${(e as Error).message}`);
      }
    }
  }

  private log(line: string) {
    (this.opts.log ?? console.log)(`[fuel ${new Date().toISOString()}] ${line}`);
  }

  private save() {
    if (!this.opts.file) return;
    writeFileSync(`${this.opts.file}.tmp`, JSON.stringify({ entries: this.entries, next: this.next }));
    renameSync(`${this.opts.file}.tmp`, this.opts.file);
  }

  /** For the keeper: start an option only once its fuel is set aside. */
  isFueled(book: `0x${string}`, id: number): boolean {
    return this.entries[positionIdFor(this.opts.chainId, book, String(id))]?.state === "reserved";
  }

  /** For the keeper: an option seen running with no fuel set aside (its owner started it). Unknown is not unfueled. */
  isUnfueled(book: `0x${string}`, id: number): boolean {
    const e = this.entries[positionIdFor(this.opts.chainId, book, String(id))];
    return !!e && e.state === "waiting" && !!e.unfueled && !e.pendingTx;
  }

  list(user?: string) {
    return Object.entries(this.entries)
      .filter(([, e]) => !user || e.user.toLowerCase() === user.toLowerCase())
      .map(([key, e]) => ({ key, ...e }));
  }

  /** One pass, inside the engine's lock. Reads go out together under one time limit. */
  async tick(nowMs: number, budget: ChainBudget = chainBudget()) {
    const token = this.opts.token();
    if (!token || budgetLeft(budget) <= 0) return;
    const now = Math.floor(nowMs / 1000);
    let changed = false;
    // Finished entries leave the file after a while (`next` keeps them from being found again).
    for (const [key, e] of Object.entries(this.entries)) {
      // Finished before entries kept the time: counted from now, so they leave too.
      if ((e.state === "done" || e.state === "void") && e.finishedAt === undefined) {
        e.finishedAt = nowMs;
        changed = true;
      }
      if ((e.state === "done" || e.state === "void") && nowMs - (e.finishedAt ?? nowMs) > KEEP_MS) {
        delete this.entries[key];
        this.alerted.delete(key);
        changed = true;
      }
    }
    // New options on every book (the counts are read together: one batch).
    const counts = await Promise.all(this.opts.books.map((book) => (this.opts.reader.optionCount ? this.opts.reader.optionCount(book).then(Number, () => -1) : -1)));
    for (const [i, book] of this.opts.books.entries()) {
      const count = counts[i]!;
      const b = book.toLowerCase();
      for (let id = this.next[b] ?? 0; id < count; id++) {
        const key = positionIdFor(this.opts.chainId, book, String(id));
        this.entries[key] ??= { book, id: String(id), user: "0x0000000000000000000000000000000000000000", state: "waiting" };
      }
      if (count >= 0) this.next[b] = Math.max(this.next[b] ?? 0, count);
    }
    const due = Object.entries(this.entries).filter(([, e]) => e.state !== "done" && e.state !== "void" && (e.retryAt ?? 0) <= nowMs);
    const readMs = Math.min(READ_BUDGET_MS, budgetLeft(budget));
    const reads = await Promise.all(
      due.map(([, e]) => Promise.race([this.opts.reader.option(e.book, BigInt(e.id)).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), readMs))])),
    );
    for (let i = 0; i < due.length; i++) {
      // Out of time or sends: the rest wait for the next pass.
      if (budgetLeft(budget) <= 0) break;
      const [key, e] = due[i]!;
      const o = reads[i];
      if (!o) continue;
      try {
        changed = (await this.step(key, e, o, token, now, nowMs, budget)) || changed;
        if ((e.state === "done" || e.state === "void") && e.finishedAt === undefined) e.finishedAt = nowMs;
      } catch (err) {
        const msg = rpcReason(err);
        e.note = `failed, will retry: ${msg}`;
        // Mostly a node's hiccup: tried again within seconds (each pass is bounded, inside the lock).
        e.retryAt = nowMs + RETRY_AFTER_FAIL_MS;
        changed = true;
        if (e.state === "waiting" && e.unfueled) e.reserveFailSince ??= nowMs;
        if (nowMs - (this.alerted.get(key) ?? 0) > 3_600_000) {
          this.alerted.set(key, nowMs);
          this.opts.alert?.(`fuel ${key} (${e.state}) failing: ${msg}`);
        }
      }
    }
    if (changed) this.save();
  }

  /** A transaction in flight holds the entry until it settles. */
  private async inFlight(e: FuelEntry, token: FuelToken, nowMs: number): Promise<TxState | null> {
    if (!e.pendingTx) return null;
    // With its nonce, "dropped" means another transaction took that nonce: it can never mine.
    let st = await token.txState(e.pendingTx, e.pendingNonce);
    // Not seen by this node is not the same as dropped: another node may still have it.
    if (st === "dropped" && nowMs - (e.pendingAt ?? 0) < DROPPED_AFTER_MS) st = "unknown";
    if (st === "pending" || st === "unknown") {
      e.retryAt = nowMs + 30_000;
      return st;
    }
    e.pendingTx = undefined;
    e.pendingNonce = undefined;
    return st;
  }

  /** One transaction, counted against the pass, its receipt awaited no longer than the pass has left. */
  private async send(e: FuelEntry, nowMs: number, budget: ChainBudget, fn: (waitMs: number) => Promise<string>): Promise<boolean> {
    budget.sends--;
    try {
      await fn(receiptWait(budget));
      return true;
    } catch (err) {
      const h = sentHashOf(err);
      if (!h) throw err;
      e.pendingTx = h;
      e.pendingAt = nowMs;
      e.pendingNonce = sentNonceOf(err);
      return true; // went out: nothing more is sent until it settles, and the chain says what it did
    }
  }

  private async step(key: string, e: FuelEntry, o: CoreOption, token: FuelToken, now: number, nowMs: number, budget: ChainBudget): Promise<boolean> {
    // A gift's fuel is its giver's: the box that owns it signs nothing.
    const payer = (await this.opts.reader.giftPayer?.(o.owner)) ?? o.owner;
    e.user = payer;
    const st = await this.inFlight(e, token, nowMs);
    if (st === "pending" || st === "unknown") return true;
    if (st === "reverted" || st === "dropped") {
      // The chain says what really happened: read the reserve again.
      const r = await token.reserveOf(key);
      if (e.state === "reserved" && !r) e.state = "waiting";
    }

    if (e.state === "waiting") {
      // What the chain already holds for it (a restart, or a lost record): never guessed from nothing.
      const r = await token.reserveOf(key);
      if (o.status === STATUS.Void || o.status === STATUS.Closed) {
        if (!r) {
          e.state = "void";
          return true;
        }
        e.reserved = e.reserved ?? r.left;
        if (r.left > 1e-12) {
          await this.send(e, nowMs, budget, (w) => token.releaseFuel(key, w));
          e.state = "releasing";
          e.note = `${r.left.toFixed(6)} $YTR left in its reserve, being freed`;
        } else {
          e.state = o.status === STATUS.Void ? "void" : "done";
          e.note = "its fuel was burned before this record";
        }
        return true;
      }
      if (r) {
        // Running with a reserve this record did not know: carry on from what is left of it.
        e.state = "reserved";
        e.unfueled = undefined;
        e.reserved = r.left;
        e.burned = 0;
        e.from = now;
        e.until = Math.max(now + 1, Number(o.expiry ?? 0n));
        e.lastBurnAt = now;
        if (o.status !== STATUS.Funding) e.activeFrom = now;
        e.note = `${r.left.toFixed(4)} $YTR left in its reserve`;
        return true;
      }
      if (o.status !== STATUS.Funding) {
        // Started without its fuel (by its owner, not our keeper): the keeper leaves it alone until it has some.
        e.unfueled = true;
        e.note = "started before its fuel was set aside";
      }
      if (e.noReserve) {
        e.retryAt = nowMs + IDLE_MS;
        return false;
      }
      const expiry = Number(o.expiry ?? 0n);
      // The tank takes no reserve that would already be due: past expiry and grace there is nothing to lock.
      if (expiry + RESERVE_GRACE <= now) {
        e.noReserve = true;
        e.note = "past its expiry and grace: no fuel can be set aside any more";
        e.retryAt = nowMs + IDLE_MS;
        return true;
      }
      if (e.unfueled && e.reserveFailSince !== undefined && nowMs - e.reserveFailSince > RESERVE_GIVE_UP_MS) {
        e.noReserve = true;
        e.note = "started without its fuel, and none could be set aside for a day: given up";
        e.retryAt = nowMs + IDLE_MS;
        this.opts.alert?.(`fuel ${key}: started by its owner without fuel; no reserve for ${RESERVE_GIVE_UP_MS / 3_600_000} h, no longer tried (the keeper leaves it alone)`);
        return true;
      }
      // Past expiry (inside the grace): no term left to set fuel aside for. The keeper calls off a
      // funding one and closes a running one; this record follows once the core says so.
      if (expiry <= now) {
        const changed = e.note !== "past its expiry: no fuel to set aside";
        e.note = "past its expiry: no fuel to set aside";
        e.retryAt = nowMs + WATCH_MS;
        return changed;
      }
      const price = token.priceUsd;
      if (!(price > 0) || !Number.isFinite(price)) throw new Error(`no usable token price (${price})`);
      const tokens = termFuel(o.units ?? 0n, sizeStrike(o), Math.max(0, expiry - now), price);
      if (!(tokens > 0)) throw new Error("option size unknown");
      const needsGrant = () => {
        // The trader signs again on the site: asked again in a minute, while the option waits.
        e.note = `needs a signed grant of ${tokens.toFixed(4)} $YTR for the term (sign again on the site)`;
        e.retryAt = nowMs + 60_000;
        if (e.unfueled) e.reserveFailSince ??= nowMs;
        return true;
      };
      // The tank sets aside only what the owner signed for: their kept grants go out first.
      if (token.allowanceOf && token.authorize) {
        const al = await ensureAllowance(token as GrantToken, { store: this.opts.grants }, payer, "reserve", tokens, nowMs, budget);
        if (al.state === "none") return needsGrant();
        if (al.state === "sent") {
          e.note = "its grant was sent, receipt not seen yet";
          e.retryAt = nowMs + 30_000;
          return true;
        }
        // The grant took this pass's last send: the reserve goes out on the next one.
        if (al.state === "budget" || budgetLeft(budget) <= 0) return false;
      }
      try {
        await this.send(e, nowMs, budget, (w) => token.reserveFuel(payer, tokens, expiry + RESERVE_GRACE, key, w));
      } catch (err) {
        if (isNotAllowed(err)) return needsGrant();
        if (isOutOfFuel(err)) {
          // The trader may still top up: asked again in a minute, while the option waits.
          e.note = `needs ${tokens.toFixed(4)} $YTR of fuel set aside: not enough in the tank`;
          e.retryAt = nowMs + 60_000;
          if (e.unfueled) e.reserveFailSince ??= nowMs;
          return true;
        }
        throw err;
      }
      e.reserveFailSince = undefined;
      e.reserved = tokens;
      e.burned = 0;
      e.from = now;
      e.until = expiry;
      e.lastBurnAt = now;
      e.state = e.pendingTx ? "waiting" : "reserved";
      if (!e.pendingTx) e.unfueled = undefined;
      // Still funding as its fuel went aside: the start can only come after.
      if (o.status === STATUS.Funding) e.fundingSeenAt = now;
      e.note = `${tokens.toFixed(4)} $YTR set aside for the term`;
      this.log(`${key} ${e.note}`);
      if (e.state === "reserved") this.opts.onReserved?.();
      return true;
    }

    if (e.state === "reserved" || e.state === "releasing") {
      const ended = o.status === STATUS.Closed || o.status === STATUS.Void;
      const running = o.status === STATUS.Active || o.status === STATUS.Closing || o.status === STATUS.Closed;
      // First seen running: from now. First seen already closing or closed, it started and its close
      // began between two looks: from the last look that saw it funding (a few seconds at most).
      if (running && e.activeFrom === undefined) e.activeFrom = o.status !== STATUS.Active && e.fundingSeenAt !== undefined ? Math.min(now, e.fundingSeenAt) : now;
      if (ended && e.endedAt === undefined) e.endedAt = now;
      if (!ended && !running) {
        // Still funding: nothing is owed yet; the start is watched for closely.
        if (e.state === "reserved") e.fundingSeenAt = now;
        e.retryAt = nowMs + (e.state === "reserved" ? START_WATCH_MS : WATCH_MS);
        return false;
      }
      // What is burned is what the reserve no longer holds: the chain's count, never a local one.
      const r = await token.reserveOf(key);
      const left = r?.left ?? 0;
      // Once freeing has started the reserve no longer says what was burned: the count stays as it was.
      if (e.state === "reserved") e.burned = Math.max(0, (e.reserved ?? 0) - left);
      if (e.state === "releasing") {
        if (left <= 1e-12) {
          e.state = o.status === STATUS.Void ? "void" : "done";
          e.note = e.burned === undefined ? "the rest of its reserve freed" : `burned ${e.burned.toFixed(6)} of ${(e.reserved ?? 0).toFixed(6)} $YTR; the rest freed`;
          this.log(`${key} ${e.note}`);
          return true;
        }
        await this.send(e, nowMs, budget, (w) => token.releaseFuel(key, w));
        return true;
      }
      // Owed: the share of the term it has run, from when it was first seen running, up to where
      // its close began on the core (never the engine's later sighting: its downtime is not owed).
      const from = e.activeFrom ?? now;
      const until = Math.max(from + 1, e.until ?? now);
      const closeAt = Number(o.closeAt ?? 0n);
      const ranTo = Math.min(closeAt > 0 ? closeAt : (e.endedAt ?? now), until);
      const owed = o.status === STATUS.Void ? 0 : Math.min(e.reserved ?? 0, ((e.reserved ?? 0) * Math.max(0, ranTo - from)) / (until - from));
      const toBurn = Math.min(left, owed - (e.burned ?? 0));
      if (toBurn > 1e-9 && (ended || now - (e.lastBurnAt ?? 0) >= BURN_EVERY)) {
        await this.send(e, nowMs, budget, (w) => token.burnReserved(key, toBurn, w));
        e.lastBurnAt = now;
        return true; // the next pass reads what was burned, then frees the rest if it has ended
      }
      if (ended) {
        if (left > 1e-12) await this.send(e, nowMs, budget, (w) => token.releaseFuel(key, w));
        e.state = "releasing";
        return true;
      }
      e.retryAt = nowMs + WATCH_MS;
      return false;
    }
    return false;
  }
}
