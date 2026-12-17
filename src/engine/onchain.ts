// Hard Floor for options on the on-chain core (YutoriBook on HyperEVM).
//
// The core settles each option itself and records how far a gap carried the loss past the budget
// (`overshoot`, USD), where the pool's cover applies. The pool ($YTR on Elysium) cannot read
// HyperEVM, so the engine carries it over, inside its trading lock like every other chain step:
//
//   1. While the option is still being funded, its owner asks for a cover (a signed request).
//      Asked any later, a trader could buy cover only once a gap is already under way.
//   2. Once the core has started the option, the engine charges the premium from the owner's fuel.
//      That writes the policy on Elysium: who the cover goes to, and the most it may pay.
//   3. Once the core has settled it with an overshoot, the engine pays it from the pool. The cover
//      guard pays only the policy's owner, within the policy and its daily limit.
//
// Everything here is plain state plus two narrow interfaces (the book reader, the token), so the
// rules can change quickly and are tested without a chain (test/onchain.test.ts).

import { appendFileSync, readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import {
  createPublicClient,
  decodeErrorResult,
  decodeFunctionResult,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  toHex,
  type Abi,
  type Hex,
  type PublicClient,
  type Transport,
} from "viem";
import { HARD_FLOOR_RATE, premiumTokens } from "./tokenomics.js";
import { ensureAllowance, isNotAllowed, type GrantStore, type GrantToken } from "./grants.js";
import { rpcHttp } from "./rpc.js";

/** The core's option statuses (YutoriBook.Status). */
export const STATUS = { None: 0, Funding: 1, Active: 2, Closing: 3, Closed: 4, Void: 5 } as const;

export interface CoreOption {
  owner: `0x${string}`;
  status: number;
  coverable: boolean;
  noCover: boolean;
  /** Unix seconds. */
  openedAt: bigint;
  /** USD·1e6 */
  budget: bigint;
  /** USD·1e6, set when the core settles. */
  overshoot: bigint;
  /** WAD (only the fuel service reads these). */
  units?: bigint;
  strike?: bigint;
  /** On a shapes book: its shape (ShapeMath's id) and second strike (WAD). */
  shape?: number;
  strike2?: bigint;
  /** Unix seconds. */
  expiry?: bigint;
  /** Unix seconds: when its close began (0 before). The fuel it owes runs to here. */
  closeAt?: bigint;
}

/**
 * What one on-chain pass (Hard Floor, fuel, drip) may spend inside the trading lock: wall-clock
 * time, and transactions. Once either is used up no new step starts; the rest go next pass.
 */
export interface ChainBudget {
  /** Date.now() past which nothing new starts. */
  until: number;
  /** Transactions still allowed this pass. */
  sends: number;
}
export const CHAIN_BUDGET_MS = 20_000;
export const CHAIN_SENDS = 4;
export const chainBudget = (ms = CHAIN_BUDGET_MS, sends = CHAIN_SENDS): ChainBudget => ({ until: Date.now() + ms, sends });
export const budgetLeft = (b: ChainBudget) => (b.sends > 0 ? Math.max(0, b.until - Date.now()) : 0);
/** How long a send waits for its receipt: what is left of the pass, never less than a second. */
export const receiptWait = (b: ChainBudget) => Math.max(1_000, b.until - Date.now());

export interface BookReader {
  option(book: `0x${string}`, id: bigint): Promise<CoreOption>;
  optionCount?(book: `0x${string}`): Promise<bigint>;
  /** The option running on an account, as id + 1 (0: none). */
  liveOption(book: `0x${string}`, account: `0x${string}`): Promise<bigint>;
  /** Who owns an account (zero address: not an account of this book). */
  accountOwner?(book: `0x${string}`, account: `0x${string}`): Promise<`0x${string}`>;
  /**
   * When `owner` is a gift box (YutoriGift.sol), the wallet whose fuel runs its options: the giver.
   * Null for anyone else.
   */
  giftPayer?(owner: `0x${string}`): Promise<`0x${string}` | null>;
}

const GIFT_ABI = parseAbi(["function isGift(address) view returns (bool)", "function payer() view returns (address)"]);

/** "Not a gift" is kept this long only: anyone may ask about an address before a gift is made there. */
export const GIFT_NO_MS = 30_000;
const GIFT_CACHE_MAX = 20_000;

/**
 * BookReader.giftPayer with its cache: a gift's giver for good (a box is a gift forever and its giver
 * never changes), a "no" for GIFT_NO_MS, a failed read not at all. Both kept to GIFT_CACHE_MAX.
 */
export function giftPayerCache(lookup: (owner: `0x${string}`) => Promise<`0x${string}` | null>, now = () => Date.now()) {
  const yes = new Map<string, Promise<`0x${string}` | null>>();
  const no = new Map<string, number>();
  return async (owner: `0x${string}`): Promise<`0x${string}` | null> => {
    const k = owner.toLowerCase();
    const hit = yes.get(k);
    if (hit) return hit;
    const at = no.get(k);
    if (at !== undefined && now() - at < GIFT_NO_MS) return null;
    const p = lookup(owner);
    yes.set(k, p);
    try {
      const payer = await p;
      if (payer === null) {
        yes.delete(k);
        if (no.size >= GIFT_CACHE_MAX) no.clear();
        no.set(k, now());
      } else if (yes.size > GIFT_CACHE_MAX) {
        yes.clear();
        yes.set(k, p);
      }
      return payer;
    } catch (e) {
      yes.delete(k); // a failed read is asked again next time
      throw e;
    }
  };
}

export type TxState = "success" | "reverted" | "pending" | "dropped" | "unknown";

/** The part of TokenChain this needs (grants: a tank that takes premiums only as signed for). */
export interface CoverToken extends Partial<GrantToken> {
  priceUsd: number;
  /** `waitMs`: the longest its receipt is awaited; past it the error carries `sentHash` (and `sentNonce`). */
  payPremium(user: `0x${string}`, tokens: number, positionId: string, waitMs?: number): Promise<string>;
  /** A guard with a delay queues the cover (`queued`, paid later by `execute`); an older one pays at once (`paid`). */
  cover(user: `0x${string}`, tokens: number, positionId: string, waitMs?: number): Promise<CoverResult>;
  /** What a cover transaction that mined unseen did, from its receipt (null: none yet). */
  coverResult?(hash: `0x${string}`): Promise<CoverResult | null>;
  /**
   * The position's policy on Elysium, in tokens: the most it may pay, and what is queued or paid so
   * far (and by which guard). With `minBlock`, read at a block no earlier (a node behind it throws).
   */
  coverState(positionId: string, minBlock?: bigint): Promise<{ max: number; covered: number; guard?: string }>;
  /** With `nonce`, "dropped" only once that nonce went to another transaction. */
  txState(hash: `0x${string}`, nonce?: number): Promise<TxState>;
}

/** What a cover transaction did: queued covers (a guard with a delay), or what an older guard paid at once. */
export interface CoverResult {
  hash: string;
  paid?: number;
  queued?: { id: string; amount: number; readyAt: number }[];
  /** The guard it went through. */
  guard?: string;
  /** Its block: what the guard counts is read at this block or later. */
  block?: bigint;
}

export interface QueuedCover {
  /** The guard's queue id. */
  id: string;
  /** Tokens. */
  amount: number;
  /** When anyone may pay it out, ms. */
  readyAt: number;
  /** The transaction that queued it. */
  tx?: string;
  /** The guard that queued it (unset: the one the entry counted with then). Ids start over on a new guard. */
  guard?: string;
  /** Tokens it paid once executed (the vault's cap may pay less). */
  paid?: number;
  paidAt?: number;
  dropped?: boolean;
  droppedAt?: number;
}

/** A queued cover as the cover queue and the site's Safe page see it. */
export interface OwnCover extends QueuedCover {
  ref: string;
  to: string;
}

const sameGuard = (a?: string, b?: string) => !a || !b || a.toLowerCase() === b.toLowerCase();

/**
 * The guard changed: covers still queued on the old one can never be paid through the vault (it
 * no longer takes the old guard's calls), so they are dropped here and their amount is owed again
 * on the new one. What the old one paid is kept, so it still counts. True when anything changed.
 */
export function leaveGuard(r: { queued?: QueuedCover[]; guard?: string; paidBefore?: number; paidNow?: number }, guard: string, now: number): boolean {
  if (!r.guard || sameGuard(r.guard, guard)) return false;
  const old = r.guard;
  for (const q of r.queued ?? []) {
    q.guard ??= old;
    if (sameGuard(q.guard, guard)) continue;
    if (q.paid === undefined && !q.dropped) {
      q.dropped = true;
      q.droppedAt = now;
    }
  }
  r.paidBefore = (r.paidBefore ?? 0) + (r.paidNow ?? 0);
  r.paidNow = undefined;
  r.guard = guard;
  return true;
}

/** Tokens paid on guards before `guard` (its own count, coveredOf, starts at zero). */
export const paidElsewhere = (r: { queued?: QueuedCover[]; paidBefore?: number }, guard?: string) =>
  (r.paidBefore ?? 0) + (r.queued ?? []).reduce((s, q) => s + (q.guard && guard && !sameGuard(q.guard, guard) ? (q.paid ?? 0) : 0), 0);

/** Tokens known paid on `guard` itself: executed queued covers, and what an older guard paid at once. */
export const paidHere = (r: { queued?: QueuedCover[]; paidNow?: number }, guard?: string) =>
  (r.paidNow ?? 0) + (r.queued ?? []).reduce((s, q) => s + (sameGuard(q.guard, guard) ? (q.paid ?? 0) : 0), 0);

/** Record what a cover transaction queued, once per id and guard. */
export function noteQueued(r: { queued?: QueuedCover[] }, res: CoverResult): QueuedCover[] {
  const added: QueuedCover[] = [];
  for (const q of res.queued ?? []) {
    if (r.queued?.some((x) => x.id === q.id && sameGuard(x.guard, res.guard))) continue;
    const n: QueuedCover = { id: q.id, amount: q.amount, readyAt: q.readyAt, tx: res.hash, ...(res.guard ? { guard: res.guard } : {}) };
    (r.queued ??= []).push(n);
    added.push(n);
  }
  return added;
}

/** Find a queued cover by its id on a guard (unset on either side: taken as the same one). */
export const findQueued = (r: { queued?: QueuedCover[] }, id: string, guard?: string) => r.queued?.find((x) => x.id === id && sameGuard(x.guard, guard));

export type HardFloorState =
  | "awaiting" // asked for before the option was opened: the next option on the account gets it
  | "requested" // asked for while funding; the premium is charged once the option starts
  | "charged" // premium paid, policy written: covered if the core settles past the budget
  | "owed" // settled past the budget; the cover (or part of it) is still to be paid
  | "done" // nothing more to do: settled within the budget, or paid in full
  | "void" // the option never started: nothing was charged
  | "missed"; // the premium could not be charged in time: no cover, nothing charged

export interface HardFloorEntry {
  book: `0x${string}`;
  /** The option's id ("" while awaiting the open). */
  id: string;
  /** Set when the cover was asked for before the open: the account whose next option gets it. */
  account?: `0x${string}`;
  user: `0x${string}`;
  /** USD */
  budget: number;
  state: HardFloorState;
  requestedAt: number;
  /** The last tick that saw the option still being funded. */
  fundingSeenAt?: number;
  premium?: number;
  premiumTx?: string;
  /** USD past the budget, as the core settled it. */
  overshoot?: number;
  /** Tokens owed in all, fixed at the price of the day it settled. */
  owedTokens?: number;
  /** Tokens paid so far, as the cover guard counts them. */
  covered?: number;
  /** A premium or cover that went out without its receipt seen: nothing is sent again until it is settled. */
  pendingTx?: `0x${string}`;
  /** When that transaction went out. */
  pendingAt?: number;
  /** Its nonce: it is taken as dropped only once another transaction used it. */
  pendingNonce?: number;
  /** Covers the guard queued for it: paid by `execute` from `readyAt`; `paid` or `dropped` once that ran. */
  queued?: QueuedCover[];
  /** The guard that counted `covered`: a different one starts its count at zero. */
  guard?: string;
  /** Tokens paid through earlier guards (only paid ones carry over to a new guard). */
  paidBefore?: number;
  /** Tokens an older guard (one with no queue) paid at once, on `guard`. */
  paidNow?: number;
  /** The block of the last cover that mined: the guard's count is read at it or later. */
  coverBlock?: string;
  /** Cover transactions it sent: a queued cover from one of these is the engine's own. */
  coverTxs?: string[];
  /** When it was called missed: a policy that shows up on chain within the hour still makes it covered. */
  missedAt?: number;
  /** Not looked at again before this time. */
  retryAt?: number;
  notes: { t: number; text: string }[];
}

/** The same string on every chain step for one option: it names the policy on Elysium. */
export const positionIdFor = (chainId: number, book: string, id: bigint | string) => `onchain:${chainId}:${book.toLowerCase()}:${id}`;

const RETRY_MS = 3_600_000;
/** How often a covered, running option is read: its cover matters only once it settles. */
export const WATCH_MS = 60_000;
/**
 * The premium is charged only if the option was seen funding this recently. The ask itself came
 * before the open, so the trader chose nothing late; this only bounds an engine outage, during
 * which a trader could otherwise empty their fuel if the market went quietly and keep it if not.
 */
export const CHARGE_WINDOW_MS = 5 * 60_000;
/** A transaction the node says it has never seen is taken as dropped only this long after it went out (another node may not have it yet). */
export const DROPPED_AFTER_MS = 5 * 60_000;
/** Asks waiting for their options, over all traders: the engine reads each every ASK_POLL_MS. */
export const MAX_WAITING = 300;
/** Asks waiting for the next option, per trader. */
export const MAX_AWAITING_PER_USER = 3;
/** An ask still waiting (no option yet, or still funding) is read this often, not on every 5 s pass. */
export const ASK_POLL_MS = 10_000;
/** A missed entry is read again for this long: a premium that landed late still buys its cover. */
export const MISSED_RECHECK_MS = 3_600_000;
/** Finished entries (done, void, missed) are dropped from the state file after this long. */
export const KEEP_MS = 14 * 86_400_000;
/** A cover asked for before the open lapses if no option is opened on the account within this long. */
export const AWAIT_MS = 15 * 60_000;
/** Open asks per trader: enough for real use, too few to make the engine work for spam. */
export const MAX_OPEN_ASKS = 5;
/**
 * A cover is paid in tokens at the price of the day it settles, but never more than 1.5x what the
 * same loss came to at the price its premium was charged at: a token pushed down around the
 * settlement cannot make the pool pay much more than the loss.
 */
export const PRICE_DROP_ROOM = 1.5;
/** All reads of one tick together may take this long; the rest wait for the next tick. */
const READ_BUDGET_MS = 8_000;
const isOutOfFuel = (e: unknown) => /NotEnoughFuel|0x15993633/.test(String((e as Error)?.message ?? e));
const sentHashOf = (e: unknown) => ((e as { sentHash?: string })?.sentHash ?? null) as `0x${string}` | null;
export const sentNonceOf = (e: unknown) => (e as { sentNonce?: number })?.sentNonce;
/** The last time anything happened to an entry. */
const lastSeen = (e: { requestedAt?: number; notes?: { t: number }[] }) => e.notes?.at(-1)?.t ?? e.requestedAt ?? 0;

export class OnchainHardFloor {
  private entries: Record<string, HardFloorEntry> = {};

  constructor(
    private readonly opts: {
      chainId: number;
      /** Books (core versions) the engine serves; a new version is one more address here. */
      books: `0x${string}`[];
      reader: BookReader;
      /** A second, independent RPC: a settlement is paid only if both say the same. */
      verify?: BookReader;
      token: () => CoverToken | null;
      /** Traders' signed grants: a premium is charged only up to what its owner signed for. */
      grants?: GrantStore | null;
      file?: string;
      log?: (line: string) => void;
      /** Where a cover stuck in a retry loop is reported (once an hour per entry). */
      alert?: (text: string) => void;
      /**
       * Hard Floor is held: no new asks, and a cover owed is not sent until a person has looked at the
       * option (a book version with a known flaw in how it measures losses stays served meanwhile).
       */
      hold?: boolean;
      /** Whether an option's fuel is set aside (the keeper watches only those): no premium otherwise. */
      fueled?: (book: `0x${string}`, id: number) => boolean;
    },
  ) {
    if (opts.file && existsSync(opts.file)) {
      try {
        this.entries = JSON.parse(readFileSync(opts.file, "utf8")) as Record<string, HardFloorEntry>;
      } catch (e) {
        // Never lose what the file held: keep it aside, start over, and say so.
        renameSync(opts.file, `${opts.file}.broken-${Date.now()}`);
        opts.alert?.(`Hard Floor state file unreadable, kept aside and started over: ${(e as Error).message}`);
      }
    }
  }

  private alerted = new Map<string, number>();

  private log(line: string) {
    (this.opts.log ?? console.log)(`[hard floor ${new Date().toISOString()}] ${line}`);
  }

  private save() {
    if (!this.opts.file) return;
    const tmp = `${this.opts.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.entries, null, 1));
    renameSync(tmp, this.opts.file);
  }

  list(user?: string): (HardFloorEntry & { key: string })[] {
    return Object.entries(this.entries)
      .filter(([, e]) => !user || e.user.toLowerCase() === user.toLowerCase())
      .map(([key, e]) => ({ key, ...e }));
  }

  /**
   * The owner asks for a cover: on an option still being funded (`id`), or on the next option they
   * open on an account (`account`), which a fast keeper cannot start before the ask is in.
   * Asked any later, a cover could be bought into a gap already under way.
   */
  /** Whether Hard Floor is held (see `hold`): the site shows it unavailable. */
  get held(): boolean {
    return this.opts.hold === true;
  }

  async request(user: `0x${string}`, book: `0x${string}`, target: { id: bigint } | { account: `0x${string}` }, now: number): Promise<HardFloorEntry> {
    if (this.opts.hold) throw new Error("Hard Floor is paused for on-chain options until the next book version");
    const known = this.opts.books.find((b) => b.toLowerCase() === book.toLowerCase());
    if (!known) throw Object.assign(new Error("not a book this engine serves"), { status: 400 });
    if (!this.opts.token()) throw Object.assign(new Error("Hard Floor is off: no token"), { status: 400 });
    const open = Object.values(this.entries).filter((e) => e.user.toLowerCase() === user.toLowerCase() && (e.state === "awaiting" || e.state === "requested")).length;
    if (open >= MAX_OPEN_ASKS) throw Object.assign(new Error("too many covers waiting for their options"), { status: 429 });
    let key: string;
    let e: HardFloorEntry;
    if ("account" in target) {
      // Only the account's own owner may ask for its next option (nobody can hold another's account).
      if (this.opts.reader.accountOwner) {
        const owner = await this.opts.reader.accountOwner(known, target.account);
        if (owner.toLowerCase() !== user.toLowerCase()) throw Object.assign(new Error("not your account"), { status: 403 });
      }
      // Asked for the next option only: an option already running there was opened without it.
      if ((await this.opts.reader.liveOption(known, target.account)) !== 0n)
        throw Object.assign(new Error("this account already runs an option: ask for cover before opening"), { status: 409 });
      const waiting = Object.values(this.entries).filter((x) => x.state === "awaiting");
      if (waiting.filter((x) => x.user.toLowerCase() === user.toLowerCase()).length >= MAX_AWAITING_PER_USER) throw Object.assign(new Error("too many covers waiting for your next options"), { status: 429 });
      if (waiting.length >= MAX_WAITING) throw Object.assign(new Error("too many covers waiting: try again shortly"), { status: 429 });
      key = `pre:${this.opts.chainId}:${known.toLowerCase()}:${target.account.toLowerCase()}`;
      const prior = this.entries[key];
      if (prior && prior.state === "awaiting") throw Object.assign(new Error("a cover is already waiting for this account's next option"), { status: 409 });
      e = { book: known, id: "", account: target.account, user, budget: 0, state: "awaiting", requestedAt: now, notes: [{ t: now, text: "cover asked for the account's next option" }] };
    } else {
      key = positionIdFor(this.opts.chainId, known, target.id);
      if (this.entries[key]) throw Object.assign(new Error("a cover was already asked for on this option"), { status: 409 });
      // Read fresh (the second RPC, never cached): a shared read up to 10 s old could still show an
      // option as funding after it started.
      const o = await (this.opts.verify ?? this.opts.reader).option(known, target.id);
      if (o.owner.toLowerCase() !== user.toLowerCase()) throw Object.assign(new Error("not your option"), { status: 403 });
      if (o.status !== STATUS.Funding) throw Object.assign(new Error("a cover can only be bought before the option starts"), { status: 409 });
      if (!o.coverable) throw Object.assign(new Error("this market has no cover"), { status: 400 });
      if (this.entries[key]) throw Object.assign(new Error("a cover was already asked for on this option"), { status: 409 });
      e = { book: known, id: target.id.toString(), user, budget: Number(o.budget) / 1e6, state: "requested", requestedAt: now, fundingSeenAt: now, notes: [{ t: now, text: "cover asked for" }] };
    }
    const before = this.entries[key];
    this.entries[key] = e;
    try {
      this.save();
    } catch (err) {
      if (before) this.entries[key] = before;
      else delete this.entries[key];
      throw err;
    }
    return e;
  }

  /**
   * The owner withdraws an ask that has not bought anything yet: one waiting for the account's next
   * option, or one on an option still funding whose premium is not charged. The site does this when
   * the open fails or the trader cancels it, so a stale ask never attaches to a later option.
   */
  cancel(user: `0x${string}`, book: `0x${string}`, target: { id: bigint } | { account: `0x${string}` }, now: number): HardFloorEntry {
    const known = this.opts.books.find((b) => b.toLowerCase() === book.toLowerCase());
    if (!known) throw Object.assign(new Error("not a book this engine serves"), { status: 400 });
    const key = "account" in target ? `pre:${this.opts.chainId}:${known.toLowerCase()}:${target.account.toLowerCase()}` : positionIdFor(this.opts.chainId, known, target.id);
    const e = this.entries[key];
    if (!e || e.user.toLowerCase() !== user.toLowerCase()) throw Object.assign(new Error("no such ask"), { status: 404 });
    if (e.state !== "awaiting" && e.state !== "requested") throw Object.assign(new Error("this cover is already bought or over"), { status: 409 });
    if (e.pendingTx) throw Object.assign(new Error("its premium is being charged right now"), { status: 409 });
    e.state = "void";
    this.note(e, now, "cancelled by the trader: nothing charged");
    this.save();
    return e;
  }

  /**
   * One pass over every entry with something to do now. Runs inside the engine's lock, so it is
   * kept short: the options it needs are read together, under one time limit, and an entry whose
   * read is late simply waits for the next tick.
   */
  async tick(now: number, budget: ChainBudget = chainBudget()) {
    const token = this.opts.token();
    if (!token) return;
    let changed = this.prune(now);
    // A missed entry whose premium landed late after all (a slow receipt) is covered: never final within the hour.
    const late = Object.entries(this.entries).filter(([, e]) => e.state === "missed" && e.missedAt !== undefined && now - e.missedAt <= MISSED_RECHECK_MS && (e.retryAt ?? 0) <= now);
    for (const [key, e] of late) {
      if (budgetLeft(budget) <= 0) break;
      const { max } = await token.coverState(key).catch(() => ({ max: 0 }));
      e.retryAt = now + WATCH_MS;
      changed = true;
      if (max > 0) {
        e.premium = max / 100;
        e.state = "charged";
        e.missedAt = undefined;
        this.note(e, now, `its premium is on chain after all (${e.premium.toFixed(4)} $YTR): covered`);
      }
    }
    const due = Object.entries(this.entries).filter(([, e]) => e.state !== "done" && e.state !== "void" && e.state !== "missed" && (e.retryAt ?? 0) <= now);
    if (!due.length) {
      if (changed) this.save();
      return;
    }
    const read = async (e: HardFloorEntry): Promise<{ id: bigint; o: CoreOption } | { id: null } | null> => {
      if (e.state !== "awaiting") return { id: BigInt(e.id), o: await this.opts.reader.option(e.book, BigInt(e.id)) };
      const live = await this.opts.reader.liveOption(e.book, e.account!);
      if (live === 0n) return { id: null };
      return { id: live - 1n, o: await this.opts.reader.option(e.book, live - 1n) };
    };
    const readMs = Math.min(READ_BUDGET_MS, budgetLeft(budget));
    const reads = await Promise.all(
      due.map(([, e]) =>
        Promise.race([read(e).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), readMs))]),
      ),
    );
    for (let i = 0; i < due.length; i++) {
      // Out of time or sends: the rest wait for the next pass.
      if (budgetLeft(budget) <= 0) break;
      let [key, e] = due[i]!;
      const got = reads[i];
      if (!got) continue;
      try {
        if (e.state === "awaiting") {
          const moved = this.claim(key, e, got, now);
          changed = changed || moved !== null || e.state !== "awaiting";
          // Still waiting for its option: read again in a few seconds, not on every pass.
          if (e.state === "awaiting") e.retryAt = now + ASK_POLL_MS;
          if (!moved) continue;
          [key, e] = moved;
        }
        if (!("o" in got)) continue;
        changed = (await this.step(key, e, got.o, token, now, budget)) || changed;
      } catch (err) {
        const msg = (err as Error).message.split("\n")[0]!.replace(/https?:\/\/\S+/g, "<rpc>");
        this.note(e, now, `failed, will retry: ${msg}`);
        e.retryAt = now + 60_000;
        changed = true;
        if (now - (this.alerted.get(key) ?? 0) > 3_600_000) {
          this.alerted.set(key, now);
          this.opts.alert?.(`Hard Floor ${key} (${e.state}) failing: ${msg}`);
        }
      }
    }
    if (changed) this.save();
  }

  private note(e: HardFloorEntry, t: number, text: string) {
    e.notes.push({ t, text });
    if (e.notes.length > 50) e.notes.splice(0, e.notes.length - 50);
  }

  private byRef(ref: string): [string, HardFloorEntry] | undefined {
    return Object.entries(this.entries).find(([key]) => keccak256(toHex(key)).toLowerCase() === ref.toLowerCase());
  }

  /**
   * Whether an option may still be covered: a cover asked for or charged for it, or one waiting
   * for the account's next option. The keeper marks only those: each sighting costs gas.
   */
  mayCover(book: `0x${string}`, id: number, account: `0x${string}`): boolean {
    const e = this.entries[positionIdFor(this.opts.chainId, book, String(id))];
    if (e) return e.state === "requested" || e.state === "charged";
    const b = book.toLowerCase();
    const a = account.toLowerCase();
    return Object.values(this.entries).some((x) => x.state === "awaiting" && x.book.toLowerCase() === b && x.account?.toLowerCase() === a);
  }

  /** A cover the guard queued from one of this service's own cover transactions. */
  owns(ev: { ref: string; id: string; tx: string; guard?: string }): boolean {
    const e = this.byRef(ev.ref)?.[1];
    if (!e) return false;
    return !!findQueued(e, ev.id, ev.guard) || !!e.coverTxs?.some((h) => h.toLowerCase() === ev.tx.toLowerCase());
  }

  /** What the cover queue saw happen to a cover (queued, paid, dropped): recorded on its entry, which is looked at again. */
  settled(ev: { kind: "queued" | "paid" | "dropped"; id: string; ref: string; amount: number; readyAt?: number; tx: string; guard?: string }, now: number): boolean {
    const hit = this.byRef(ev.ref);
    if (!hit) return false;
    const [, e] = hit;
    let q = findQueued(e, ev.id, ev.guard);
    if (!q) {
      // Queued by a transaction whose receipt was not seen when it went out.
      q = { id: ev.id, amount: ev.kind === "queued" ? ev.amount : 0, readyAt: ev.readyAt ?? now, tx: ev.kind === "queued" ? ev.tx : undefined, ...(ev.guard ? { guard: ev.guard } : {}) };
      (e.queued ??= []).push(q);
    }
    let back = false;
    if (ev.kind === "paid" && q.paid === undefined) {
      q.paid = ev.amount;
      q.paidAt = now;
      back = ev.amount < q.amount * 0.999;
      this.note(e, now, `queued cover #${ev.id} paid: ${ev.amount.toFixed(4)} $YTR${back ? ` of ${q.amount.toFixed(4)} (the vault's cap); the rest is owed again` : ""} (${ev.tx})`);
    } else if (ev.kind === "dropped" && !q.dropped) {
      q.dropped = true;
      q.droppedAt = now;
      back = true;
      this.note(e, now, `queued cover #${ev.id} of ${q.amount.toFixed(4)} $YTR dropped by the guard: owed again`);
    } else if (ev.kind !== "queued") return false;
    // Something came back on an entry already called done: it is owed again.
    if (back && e.state === "done" && e.owedTokens !== undefined) {
      e.state = "owed";
      this.note(e, now, "owed again");
    }
    e.retryAt = now;
    this.save();
    return true;
  }

  /** The cover queue saw a new guard: what the old one still held queued is owed again on the new one. */
  guardChanged(guard: string, now: number) {
    let changed = false;
    for (const e of Object.values(this.entries)) {
      if (!leaveGuard(e, guard, now)) continue;
      changed = true;
      if (e.state === "done" && e.owedTokens !== undefined && (e.queued ?? []).some((q) => q.droppedAt === now)) e.state = "owed";
      if (e.state === "owed") e.retryAt = now;
      this.note(e, now, `the cover guard is now ${guard}: covers still queued on the old one are owed again`);
    }
    if (changed) this.save();
  }

  /** Every cover the guard queued for these entries (paid and dropped ones too), for the cover queue and the site. */
  queuedCovers(): OwnCover[] {
    return Object.entries(this.entries).flatMap(([key, e]) => (e.queued ?? []).map((q) => ({ ...q, guard: q.guard ?? e.guard, ref: keccak256(toHex(key)), to: e.user })));
  }

  private missed(e: HardFloorEntry, now: number, text: string) {
    e.state = "missed";
    e.missedAt = now;
    e.retryAt = now + WATCH_MS;
    this.note(e, now, text);
  }

  /** Finished entries older than KEEP_MS leave the state file (to `<file>.archive`, one per line). */
  private prune(now: number): boolean {
    const old = Object.entries(this.entries).filter(([, e]) => (e.state === "done" || e.state === "void" || e.state === "missed") && now - lastSeen(e) > KEEP_MS);
    if (!old.length) return false;
    if (this.opts.file) appendFileSync(`${this.opts.file}.archive`, old.map(([key, e]) => JSON.stringify({ key, ...e })).join("\n") + "\n");
    for (const [key] of old) {
      delete this.entries[key];
      this.alerted.delete(key);
    }
    return true;
  }

  /**
   * A cover asked for before the open meets its option: the first one opened on the account after
   * the ask. It becomes an ordinary entry, as if asked for while funding at the moment it opened.
   */
  private claim(key: string, e: HardFloorEntry, got: { id: bigint; o: CoreOption } | { id: null }, now: number): [string, HardFloorEntry] | null {
    const lapse = () => {
      if (now - e.requestedAt <= AWAIT_MS) return null;
      e.state = "void";
      this.note(e, now, "no option was opened on the account in time: nothing charged");
      return null;
    };
    if (!("o" in got) || got.id === null) return lapse();
    const o = got.o;
    // An option already there before the ask is not the one asked for (5 s for clock skew): a cover
    // is never bought after the start, with the market in view.
    if (Number(o.openedAt) * 1000 < e.requestedAt - 5_000) return lapse();
    if (o.owner.toLowerCase() !== e.user.toLowerCase() || !o.coverable) {
      e.state = "void";
      this.note(e, now, !o.coverable ? "the option opened on a market with no cover: nothing charged" : "the option is not the asker's: nothing charged");
      return null;
    }
    const k = positionIdFor(this.opts.chainId, e.book, got.id);
    if (this.entries[k]) {
      e.state = "void";
      this.note(e, now, "that option already has a cover asked for");
      return null;
    }
    const moved: HardFloorEntry = {
      ...e,
      id: got.id.toString(),
      budget: Number(o.budget) / 1e6,
      state: "requested",
      // It counts as seen funding when it opened: the ask came first.
      fundingSeenAt: Math.max(Number(o.openedAt) * 1000, e.requestedAt),
      notes: [...e.notes, { t: now, text: `option ${got.id} opened on the account` }],
    };
    this.entries[k] = moved;
    e.state = "done";
    this.note(e, now, `became the cover of option ${got.id}`);
    return [k, moved];
  }

  /** A transaction still in flight holds the entry; once settled the entry goes on. */
  private async inFlight(e: HardFloorEntry, token: CoverToken, now: number): Promise<TxState | null> {
    if (!e.pendingTx) return null;
    // With its nonce, "dropped" means another transaction took that nonce: it can never mine.
    let st = await token.txState(e.pendingTx, e.pendingNonce);
    // Not seen by this node is not the same as dropped: another node may still have it.
    if (st === "dropped" && now - (e.pendingAt ?? 0) < DROPPED_AFTER_MS) st = "unknown";
    if (st === "pending" || st === "unknown") {
      e.retryAt = now + 60_000;
      return st;
    }
    this.note(e, now, `${e.pendingTx} ${st}`);
    e.pendingTx = undefined;
    e.pendingNonce = undefined;
    return st;
  }

  private pend(e: HardFloorEntry, err: unknown, now: number): boolean {
    const h = sentHashOf(err);
    if (!h) return false;
    e.pendingTx = h;
    e.pendingAt = now;
    e.pendingNonce = sentNonceOf(err);
    return true;
  }

  /** What a cover that mined unseen did, read from its receipt. */
  private took(e: HardFloorEntry, r: CoverResult, now: number) {
    if (r.block !== undefined) e.coverBlock = r.block.toString();
    const added = noteQueued(e, r);
    if (added.length) {
      this.note(e, now, `${r.hash} queued cover${added.length > 1 ? "s" : ""} ${added.map((q) => `#${q.id} of ${q.amount.toFixed(4)} $YTR`).join(", ")}`);
    } else if (r.paid) {
      e.paidNow = (e.paidNow ?? 0) + r.paid;
      this.note(e, now, `${r.hash} paid ${r.paid.toFixed(4)} $YTR`);
    }
  }

  private async step(key: string, e: HardFloorEntry, o: CoreOption, token: CoverToken, now: number, budget: ChainBudget): Promise<boolean> {
    if (e.state === "requested") {
      if (o.status === STATUS.Funding) {
        e.fundingSeenAt = now;
        e.retryAt = now + ASK_POLL_MS;
        return false;
      }
      if (o.status === STATUS.Void) {
        e.state = "void";
        this.note(e, now, "the option never started: nothing charged");
        return true;
      }
      // A premium already on chain (charged before a crash or a lost record) is never called missed.
      const onChain = await token.coverState(key);
      if (onChain.max > 0) {
        e.premium = onChain.max / 100;
        e.state = "charged";
        e.retryAt = now + WATCH_MS;
        this.note(e, now, `premium already charged on chain (${e.premium.toFixed(4)} $YTR): covered`);
        return true;
      }
      if (o.noCover) {
        this.missed(e, now, "the core gives this option no cover: nothing charged");
        return true;
      }
      // Started. Charge now or never: only if it was seen funding moments ago. A cover charged
      // later (the engine was down meanwhile) could be bought into a gap already under way.
      if (o.status !== STATUS.Active || now - (e.fundingSeenAt ?? e.requestedAt) > CHARGE_WINDOW_MS) {
        this.missed(e, now, "the premium was not charged as the option started: no cover, nothing charged");
        return true;
      }
      // The keeper watches (and sights) only options whose fuel is set aside: a cover on one it does
      // not watch would lapse with its premium paid.
      if (this.opts.fueled && !this.opts.fueled(e.book, Number(e.id))) {
        this.missed(e, now, "the option's fuel is not set aside, so nothing would watch its cover: nothing charged");
        return true;
      }
      const price = token.priceUsd;
      if (!(price > 0) || !Number.isFinite(price)) throw new Error(`no usable token price (${price})`);
      const premium = premiumTokens(e.budget, price);
      // Charged only as far as the owner signed for: their kept grants go out first. None is a
      // miss now, not a wait: a grant sent after the start could be chosen with the market in view.
      if (token.allowanceOf && token.authorize) {
        const al = await ensureAllowance(token as GrantToken, { store: this.opts.grants }, e.user, "premium", premium, now, budget);
        if (al.state === "none") {
          this.missed(e, now, "no signed grant for the premium: no cover, nothing charged");
          return true;
        }
        if (al.state === "sent") {
          this.note(e, now, "its grant was sent, receipt not seen yet");
          e.retryAt = now + 10_000;
          return true;
        }
        // Out of sends: charged next pass, if still inside the window.
        if (al.state === "budget" || budgetLeft(budget) <= 0) return false;
      }
      budget.sends--;
      try {
        e.premiumTx = await token.payPremium(e.user, premium, key, receiptWait(budget));
      } catch (err) {
        if (isNotAllowed(err)) {
          this.missed(e, now, "no signed grant for the premium: no cover, nothing charged");
          return true;
        }
        if (isOutOfFuel(err)) {
          this.missed(e, now, `not enough fuel for the ${premium.toFixed(4)} $YTR premium: no cover`);
          return true;
        }
        if (!this.pend(e, err, now)) throw err;
        e.premiumTx = `${e.pendingTx}, receipt not seen yet`;
      }
      e.premium = premium;
      e.state = "charged";
      e.retryAt = now + (e.pendingTx ? 60_000 : WATCH_MS);
      this.note(e, now, `premium ${premium.toFixed(4)} $YTR to the staking pool (${e.premiumTx})`);
      this.log(`${key} premium ${premium.toFixed(4)} $YTR`);
      return true;
    }
    if (e.state === "charged") {
      const st = await this.inFlight(e, token, now);
      if (st === "pending" || st === "unknown") return true;
      if (st === "reverted" || st === "dropped") {
        // The premium never landed: nothing was charged, so there is no cover.
        const { max } = await token.coverState(key);
        if (max === 0) {
          this.missed(e, now, "the premium never landed: no cover, nothing charged");
          return true;
        }
      }
      if (o.status !== STATUS.Closed) {
        e.retryAt = now + WATCH_MS;
        return st !== null;
      }
      const over = Number(o.overshoot) / 1e6;
      e.overshoot = over;
      if (over <= 0) {
        e.state = "done";
        this.note(e, now, "settled within the budget: no cover needed");
        return true;
      }
      if (this.opts.verify) {
        const v = await this.opts.verify.option(e.book, BigInt(e.id));
        if (v.status !== STATUS.Closed || v.overshoot !== o.overshoot || v.owner.toLowerCase() !== o.owner.toLowerCase()) {
          throw new Error("the two HyperEVM RPCs disagree on this settlement: not paid until they agree");
        }
      }
      const price = token.priceUsd;
      if (!(price > 0) || !Number.isFinite(price)) throw new Error(`no usable token price (${price})`);
      // Fixed at today's price, so a retry tomorrow pays the same number of tokens; never far
      // past what the loss came to at the price the premium was charged at.
      const atPremium = e.premium ? (over / ((e.budget * HARD_FLOOR_RATE) / e.premium)) * PRICE_DROP_ROOM : Number.POSITIVE_INFINITY;
      e.owedTokens = Math.min(over / price, atPremium);
      e.state = "owed";
      e.retryAt = undefined;
      this.note(e, now, `settled $${over.toFixed(2)} past the budget: ${e.owedTokens.toFixed(4)} $YTR owed`);
    }
    if (e.state === "owed") {
      const sent = e.pendingTx;
      const sentNonce = e.pendingNonce;
      const st = await this.inFlight(e, token, now);
      if (st === "pending" || st === "unknown") return true;
      if (st === "success" && sent && token.coverResult) {
        // It mined unseen: what it queued is recorded from its receipt, so the entry waits for those
        // covers and the queue pays them out. Unread, it stays in flight and is read again.
        const r = await token.coverResult(sent).catch(() => null);
        if (!r) {
          e.pendingTx = sent;
          e.pendingNonce = sentNonce;
          e.retryAt = now + 60_000;
          return true;
        }
        this.took(e, r, now);
      }
      // What is left is read from the guard each time, so nothing is ever queued twice: its count
      // holds every cover queued or paid (one still in flight was waited for above), and gives back
      // what a cover dropped or the vault's cap held back, which is then owed again.
      const state = await token.coverState(key, e.coverBlock ? BigInt(e.coverBlock) : undefined);
      const max = state.max;
      // A new guard starts its count at zero: only what earlier guards really paid carries over.
      if (state.guard) {
        if (leaveGuard(e, state.guard, now)) this.note(e, now, `the cover guard is now ${state.guard}: covers still queued on the old one are owed again`);
        e.guard = state.guard;
      }
      const covered = state.covered + paidElsewhere(e, e.guard);
      e.covered = covered;
      if (max === 0) {
        this.missed(e, now, "no policy on the pool's side: nothing to pay");
        return true;
      }
      const ask = Math.min(e.owedTokens ?? 0, max) - covered;
      const waiting = (e.queued ?? []).filter((q) => q.paid === undefined && !q.dropped);
      if (ask <= 1e-9) {
        if (waiting.length) {
          // Queued in full: done once the guard has paid it out (the cover queue executes it).
          e.retryAt = Math.max(now + WATCH_MS, Math.min(...waiting.map((q) => q.readyAt)));
          return false;
        }
        // The guard counts more than this entry knows was paid: a cover queued that it has no
        // record of (a lost receipt). Not done until the queue's scan finds it and it is paid out.
        const known = paidHere(e, e.guard);
        if (state.covered > known + 1e-6) {
          e.retryAt = now + WATCH_MS;
          if (now - (this.alerted.get(`unknown:${key}`) ?? 0) > 3_600_000) {
            this.alerted.set(`unknown:${key}`, now);
            this.note(e, now, `the guard counts ${state.covered.toFixed(4)} $YTR, ${known.toFixed(4)} of it known paid: waiting for the rest to be paid out`);
          }
          return false;
        }
        e.state = "done";
        const paidOut = paidHere(e, e.guard) + paidElsewhere(e, e.guard);
        this.note(e, now, (e.owedTokens ?? 0) > max ? `the policy is paid out in full (${covered.toFixed(4)} $YTR)` : `cover paid in full: ${paidOut.toFixed(4)} $YTR`);
        this.log(`${key} cover done ${covered.toFixed(4)} $YTR`);
        return true;
      }
      if (this.opts.hold) {
        // Not sent: a person checks the option (its deposit against what the account really held)
        // and pays it by hand if it is a real loss.
        e.retryAt = now + 3_600_000;
        if (now - (this.alerted.get(`hold:${key}`) ?? 0) > 6 * 3_600_000) {
          this.alerted.set(`hold:${key}`, now);
          this.note(e, now, `cover of ${ask.toFixed(4)} $YTR held for review (Hard Floor paused)`);
          this.opts.alert?.(`SECURITY review: on-chain cover ${key} for ${e.user} of ${ask.toFixed(4)} $YTR is held, not paid. Check the option's deposit before paying it by hand.`);
        }
        return true;
      }
      budget.sends--;
      try {
        const r = await token.cover(e.user, ask, key, receiptWait(budget));
        (e.coverTxs ??= []).push(r.hash);
        if (r.block !== undefined) e.coverBlock = r.block.toString();
        if (r.queued?.length) {
          // The guard queues a cover and pays it only after its delay: counted as covered, not paid.
          noteQueued(e, r);
          const sum = r.queued.reduce((s, q) => s + q.amount, 0);
          e.covered = covered + sum;
          const from = Math.min(...r.queued.map((q) => q.readyAt));
          e.retryAt = sum >= ask * 0.999 ? from : now + RETRY_MS;
          this.note(e, now, `cover of ${sum.toFixed(4)} $YTR queued, paid from ${new Date(from).toISOString()}${sum < ask * 0.999 ? `; the other ${(ask - sum).toFixed(4)} $YTR (the pool's daily limit) is asked again in an hour` : ""} (${r.hash})`);
          this.log(`${key} cover queued ${sum.toFixed(4)} $YTR`);
          return true;
        }
        const paid = r.paid ?? 0;
        e.covered = covered + paid;
        e.paidNow = (e.paidNow ?? 0) + paid;
        if (paid >= ask * 0.999) {
          e.state = "done";
          this.note(e, now, `cover paid: ${paid.toFixed(4)} $YTR (${r.hash})`);
          this.log(`${key} cover ${paid.toFixed(4)} $YTR`);
        } else {
          e.retryAt = now + RETRY_MS;
          this.note(e, now, `pool paid ${paid.toFixed(4)} of ${ask.toFixed(4)} $YTR (its daily limit); the rest is asked again in an hour (${r.hash})`);
        }
      } catch (err) {
        if (!this.pend(e, err, now)) throw err;
        (e.coverTxs ??= []).push(e.pendingTx!);
        e.retryAt = now + 60_000;
        this.note(e, now, `cover sent in ${e.pendingTx}, receipt not seen yet: nothing more goes out until it settles`);
      }
      return true;
    }
    return false;
  }
}

export const BOOK_ABI = parseAbi([
  "struct Market { uint32 orderAsset; uint32 readId; uint32 dex; uint8 szDecimals; uint8 maxLeverage; uint8 maxSizeX; bool coverable; bool live; }",
  "struct Option { address owner; address account; uint32 marketId; bool isCall; uint8 status; uint8 pending; bool lastReduce; bool closeMissed; bool noCover; uint8 shrinks; uint8 closeTries; uint8 hedgeMisses; uint32 orders; uint64 openedAt; uint64 expiry; uint64 pendingAt; uint64 lastOrderAt; uint64 lateUntil; uint64 closeAt; uint64 okAt; int64 pendLots; int64 lateGrow; int64 lateCut; int64 seenHeld; Market m; address pricing; address hedge; uint256 strike; uint256 units; uint256 vol; uint256 budget; uint256 need; int256 deposit; int256 closeEquity; int256 result; uint256 overshoot; }",
  "function option(uint256 id) view returns (Option)",
  "function liveOption(address account) view returns (uint256)",
  "function accountOwner(address account) view returns (address)",
  "function optionCount() view returns (uint256)",
]);

/**
 * The shapes books (YutoriShapeBook, ONCHAIN_SHAPE_BOOKS, also in ONCHAIN_BOOKS): their options read
 * as above (`isCall` true for all but a put spread), with the shape and the second strike after.
 */
const SHAPE_BOOKS = new Set(
  (process.env.ONCHAIN_SHAPE_BOOKS ?? "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean),
);
export const isShapeBook = (book: string) => SHAPE_BOOKS.has(book.toLowerCase());
const SHAPE_TAIL_ABI = parseAbi([
  "struct Market { uint32 orderAsset; uint32 readId; uint32 dex; uint8 szDecimals; uint8 maxLeverage; uint8 maxSizeX; bool coverable; bool live; }",
  "struct Option { address owner; address account; uint32 marketId; bool isCall; uint8 status; uint8 pending; bool lastReduce; bool closeMissed; bool noCover; uint8 shrinks; uint8 closeTries; uint8 hedgeMisses; uint32 orders; uint64 openedAt; uint64 expiry; uint64 pendingAt; uint64 lastOrderAt; uint64 lateUntil; uint64 closeAt; uint64 okAt; int64 pendLots; int64 lateGrow; int64 lateCut; int64 seenHeld; Market m; address pricing; address hedge; uint256 strike; uint256 units; uint256 vol; uint256 budget; uint256 need; int256 deposit; int256 closeEquity; int256 result; uint256 overshoot; }",
  "function option(uint256 id) view returns (Option o, uint8 shape, uint256 strike2)",
]);
/** ShapeMath's ids, as the engine names them; 0 is a plain call or put. */
export const SHAPE_NAME: Record<number, string> = { 1: "call spread", 2: "put spread", 3: "straddle", 4: "strangle" };
/** How many options a shape is (ShapeMath.legs): a straddle or a strangle is a put and a call; a spread, a call or a put one. */
export const shapeLegs = (shape: number) => (shape === 3 || shape === 4 ? 2 : 1);
/** The strikes an option's size is counted on (WAD): both legs of a straddle or a strangle, else its one strike. */
export const sizeStrike = (o: { strike?: bigint; shape?: number; strike2?: bigint }) => {
  const k = o.strike ?? BigInt(0);
  return shapeLegs(o.shape ?? 0) === 2 ? k + (o.strike2 && o.strike2 > BigInt(0) ? o.strike2 : k) : k;
};

/** The options' shapes (0 each on a plain book): one multicall on a shapes book, nothing read otherwise. */
export async function readShapes(client: Pick<PublicClient, "multicall">, book: `0x${string}`, ids: readonly (number | bigint)[]): Promise<number[]> {
  return (await readShapeTails(client, book, ids)).map((t) => t.shape);
}

/** Each option's shape and second strike (WAD; 0 for a plain call or put, and on a plain book). */
export async function readShapeTails(client: Pick<PublicClient, "multicall">, book: `0x${string}`, ids: readonly (number | bigint)[]): Promise<{ shape: number; strike2: bigint }[]> {
  if (!isShapeBook(book) || ids.length === 0) return ids.map(() => ({ shape: 0, strike2: BigInt(0) }));
  const all = await client.multicall({
    contracts: ids.map((id) => ({ address: book, abi: SHAPE_TAIL_ABI, functionName: "option", args: [BigInt(id)] }) as const),
    allowFailure: false,
    multicallAddress: MULTICALL3,
  });
  return all.map((r) => ({ shape: Number(r[1]), strike2: r[2] }));
}

/** "call" / "put" / "straddle"…: what an option is, by its shape. */
export const sideName = (isCall: boolean, shape = 0) => SHAPE_NAME[shape] ?? (isCall ? "call" : "put");

export const HYPEREVM_RPC: Record<number, string> = {
  999: "https://rpc.hyperliquid.xyz/evm",
  998: "https://rpc.hyperliquid-testnet.xyz/evm",
};

// ── Multicall3 ───────────────────────────────────────────────────────────────
//
// Reads made at the same moment go out as one eth_call through Multicall3 (aggregate3, each call
// allowed to fail on its own), so the RPC bill barely grows with the number of options. If the
// batch fails as a whole (the node, or no Multicall3 on the chain), the same reads go out one by
// one, as before, for a minute.

/** Multicall3: the same address on HyperEVM mainnet (999) and testnet (998). */
export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
/** Calls per aggregate3: well under any eth_call gas cap, even for calls that simulate a hedge. */
export const MULTICALL_CHUNK = 50;
/** After a batch failed as a whole, calls go one by one this long before a batch is tried again. */
export const MULTICALL_DOWN_MS = 60_000;
const MULTICALL_ABI = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
]);

export type SubCall = { target: `0x${string}`; data: Hex };
/** One call's answer: its return data, or its revert data. */
export type SubResult = { ok: boolean; data: Hex };
type Caller = Pick<PublicClient, "call">;

/** Many calls in one eth_call per MULTICALL_CHUNK. Throws only when a chunk fails as a whole. */
export async function aggregate3(client: Caller, calls: SubCall[], chunk = MULTICALL_CHUNK): Promise<SubResult[]> {
  const parts: SubCall[][] = [];
  for (let i = 0; i < calls.length; i += chunk) parts.push(calls.slice(i, i + chunk));
  const out = await Promise.all(
    parts.map(async (part) => {
      const data = encodeFunctionData({ abi: MULTICALL_ABI, functionName: "aggregate3", args: [part.map((c) => ({ target: c.target, allowFailure: true, callData: c.data }))] });
      const r = await client.call({ to: MULTICALL3, data });
      // No code at the address answers with nothing at all.
      if (!r.data || r.data === "0x") throw new Error("Multicall3 gave no answer (not deployed on this chain?)");
      const res = decodeFunctionResult({ abi: MULTICALL_ABI, functionName: "aggregate3", data: r.data });
      if (res.length !== part.length) throw new Error(`Multicall3 answered ${res.length} of ${part.length} calls`);
      return res.map((x) => ({ ok: x.success, data: x.returnData }));
    }),
  );
  return out.flat();
}

/**
 * Joins the calls made at the same moment (the same turn of the event loop) into one aggregate3.
 * Each call says how to read its answer and how it was made before, one by one: that is what runs
 * while a batch cannot (logged once when it starts, once when batches work again).
 */
export function multicallBatcher(client: Caller, log: (line: string) => void = console.log, opts: { chunk?: number; now?: () => number } = {}) {
  const now = opts.now ?? Date.now;
  let queue: { call: SubCall; answer: (r: SubResult | null) => void }[] = [];
  let downUntil = 0;
  let down = false;
  const flush = async () => {
    const q = queue;
    queue = [];
    if (now() < downUntil) return q.forEach((x) => x.answer(null));
    try {
      const rs = await aggregate3(client, q.map((x) => x.call), opts.chunk);
      if (down) log("multicall works again: reads go out in batches");
      down = false;
      q.forEach((x, i) => x.answer(rs[i]!));
    } catch (e) {
      if (!down) log(`multicall failed, reads go out one by one for now: ${(e as Error).message.split("\n")[0]!.replace(/https?:\/\/\S+/g, "<rpc>")}`);
      down = true;
      downUntil = now() + MULTICALL_DOWN_MS;
      q.forEach((x) => x.answer(null));
    }
  };
  return <T>(call: SubCall, read: (r: SubResult) => T, single: () => Promise<T>): Promise<T> =>
    new Promise<SubResult | null>((answer) => {
      if (!queue.length) setTimeout(() => void flush(), 0);
      queue.push({ call, answer });
    }).then((r) => (r ? read(r) : single()));
}
export type Batcher = ReturnType<typeof multicallBatcher>;

/** A revert inside a batch, as an error that says so (and its error's name, if the ABI knows it). */
export function revertedError(abi: Abi, data: Hex): Error & { errorName?: string } {
  let name: string | undefined;
  try {
    name = decodeErrorResult({ abi, data }).errorName;
  } catch {
    /* an error the ABI does not know, or none at all */
  }
  return Object.assign(new Error(`execution reverted${name ? `: ${name}` : data && data !== "0x" ? ` (${data.slice(0, 10)})` : ""}`), { errorName: name });
}

/**
 * An RPC that answered "internal error" (-32603), not the contract: viem words it as a revert of the
 * call, or falls over it (a TypeError, when the error carries `data: null`).
 */
export function rpcFailed(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  let internal = false;
  for (let x = e as { code?: unknown; details?: unknown; data?: unknown; cause?: unknown } | undefined; x; x = x.cause as typeof x) {
    if (x.code === 3 || /execution reverted/i.test(String(x.details ?? "")) || (typeof x.data === "string" && x.data !== "0x")) return false;
    if (x.code === -32603) internal = true;
  }
  return internal;
}

/** An error in one line with the node's own words: viem's first line alone may say only "RPC Request failed.". */
export function rpcReason(e: unknown): string {
  const line = (s: unknown) => String(s ?? "").split("\n")[0]!;
  let details = "";
  let code: unknown;
  for (let x = e as { code?: unknown; status?: unknown; details?: unknown; cause?: unknown } | undefined; x && typeof x === "object"; x = x.cause as typeof x) {
    details ||= line(x.details);
    code ??= x.code ?? x.status;
  }
  const msg = line((e as Error)?.message ?? e);
  const more = [details && !msg.includes(details) ? details : "", code !== undefined ? `code ${String(code)}` : ""].filter(Boolean).join(", ");
  return `${msg}${more ? ` (${more})` : ""}`.replace(/https?:\/\/\S+/g, "<rpc>").slice(0, 300);
}

/** One view call through a batch; alone (readContract, as before) while batches fail. */
export function batchedRead<T>(batch: Batcher, client: Pick<PublicClient, "readContract">, address: `0x${string}`, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<T> {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  return batch(
    { target: address, data },
    (r) => {
      if (!r.ok) throw revertedError(abi, r.data);
      return decodeFunctionResult({ abi, functionName, data: r.data } as never) as T;
    },
    () =>
      (client.readContract({ address, abi, functionName, args } as never) as Promise<T>).catch((e: Error) => {
        throw rpcFailed(e) ? Object.assign(new Error("the RPC answered with an internal error"), { cause: e }) : e;
      }),
  );
}

/**
 * Reads options from the books on HyperEVM. `cacheMs` shares a read made moments ago (the Hard Floor
 * and fuel services read the same books on every pass): each paid RPC call counts against a quota.
 * Never set it on the verifying reader, which must see the chain afresh.
 */
export function hyperEvmReader(chainId: number, rpc = HYPEREVM_RPC[chainId], transport?: Transport, cacheMs = 0, giftFactories: readonly `0x${string}`[] = []): BookReader {
  if (!rpc && !transport) throw new Error(`no HyperEVM RPC for chain ${chainId}`);
  // Short and without retries: these reads run inside the trading lock.
  const client = createPublicClient({ transport: transport ?? rpcHttp(rpc, { timeout: 5_000, retryCount: 0 }) });
  const batch = multicallBatcher(client, (line) => console.log(`[onchain reader ${new Date().toISOString()}] ${line}`));
  const cache = new Map<string, { at: number; p: Promise<unknown> }>();
  const read = <T>(address: `0x${string}`, functionName: string, args: readonly unknown[] = [], abi: Abi = BOOK_ABI): Promise<T> => {
    if (!cacheMs) return batchedRead<T>(batch, client, address, abi, functionName, args);
    const key = `${address.toLowerCase()}:${functionName}:${args.map(String).join(",")}${abi === BOOK_ABI ? "" : ":shape"}`;
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && now - hit.at < cacheMs) return hit.p as Promise<T>;
    const p = batchedRead<T>(batch, client, address, abi, functionName, args);
    cache.set(key, { at: now, p });
    p.catch(() => cache.delete(key)); // a failed read is never served again
    if (cache.size > 2_000) for (const [k, v] of cache) if (now - v.at >= cacheMs) cache.delete(k);
    return p;
  };
  const giftPayer = giftPayerCache(async (owner) => {
    if (!giftFactories.length) return null;
    // Every factory answers, or the read fails: a "no" is never said on a partial answer.
    const said = await Promise.all(giftFactories.map((f) => batchedRead<boolean>(batch, client, f, GIFT_ABI as Abi, "isGift", [owner])));
    return said.some(Boolean) ? batchedRead<`0x${string}`>(batch, client, owner, GIFT_ABI as Abi, "payer") : null;
  });
  return {
    giftPayer,
    async optionCount(book) {
      return read<bigint>(book, "optionCount");
    },
    async accountOwner(book, account) {
      return read<`0x${string}`>(book, "accountOwner", [account]);
    },
    async liveOption(book, account) {
      return read<bigint>(book, "liveOption", [account]);
    },
    async option(book, id) {
      type Read = {
        owner: `0x${string}`;
        status: number;
        m: { coverable: boolean };
        noCover: boolean;
        openedAt: bigint;
        budget: bigint;
        overshoot: bigint;
        units: bigint;
        strike: bigint;
        expiry: bigint;
        closeAt: bigint;
      };
      // A shapes book's option carries its shape and second strike after the plain fields.
      const [o, shape, strike2] = isShapeBook(book) ? await read<[Read, number, bigint]>(book, "option", [id], SHAPE_TAIL_ABI) : [await read<Read>(book, "option", [id]), undefined, undefined];
      return { owner: o.owner, status: o.status, coverable: o.m.coverable, noCover: o.noCover, openedAt: o.openedAt, budget: o.budget, overshoot: o.overshoot, units: o.units, strike: o.strike, expiry: o.expiry, closeAt: o.closeAt, shape, strike2 };
    },
  };
}

const GIFT_CALL_ABI = parseAbi([
  "function claim(address to, bytes signature)",
  "function withdraw(uint32 dex, uint256 amount)",
  "error NotClaimable()",
  "error BadClaim()",
  "error NotController()",
  "error Given()",
  "error NotAll()",
  "error AccountBusy()",
  "error NotFlat()",
  "error NothingToDo()",
  "error BadMarket()",
]);

/** Gift boxes for the engine's HTTP side: whether an address is one, and whether a call on it would go through now. */
export function giftChecks(reader: BookReader, chainId: number, rpc = HYPEREVM_RPC[chainId]) {
  if (!rpc) throw new Error(`no HyperEVM RPC for chain ${chainId}`);
  const client = createPublicClient({ transport: rpcHttp(rpc, { timeout: 8_000, retryCount: 0 }) });
  /** Some address with no special rights: a call anyone may make simulates the same from it. */
  const anyone = "0x000000000000000000000000000000000000dEaD" as const;
  return {
    isGift: async (box: `0x${string}`) => (await reader.giftPayer?.(box).catch(() => null)) != null,
    async check(box: `0x${string}`, fn: "claim" | "withdraw", args: readonly unknown[]): Promise<string | null> {
      try {
        await client.simulateContract({ address: box, abi: GIFT_CALL_ABI, functionName: fn, args: args as never, account: anyone });
        return null;
      } catch (e) {
        const name = (e as { cause?: { data?: { errorName?: string } } }).cause?.data?.errorName;
        const words: Record<string, string> = {
          NotClaimable: "this gift was already claimed or taken back",
          BadClaim: "this link does not claim the gift for that wallet",
          NotController: "not claimed yet",
          NotAll: "the balance moved: reload and take it out again",
          Given: "this gift is already given",
          AccountBusy: "the option is still running, or a withdrawal is landing",
          NotFlat: "a position is still open on the account: wait for the option to settle",
        };
        return name ? (words[name] ?? name) : "the chain did not answer: try again in a moment";
      }
    },
  };
}
