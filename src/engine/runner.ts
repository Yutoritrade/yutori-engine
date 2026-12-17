// The loop. Every tick: one market snapshot, then for each open position one
// decision and at most one trade. A tick never overlaps the previous one.
//
// Safety, in the order it bites:
//   - no snapshot (API down, stale data): no trades this tick, logged;
//   - a coin missing from the snapshot: that position is skipped and flagged;
//   - a failed trade: counted; after MAX_ERRORS in a row the position is closed;
//   - a close that fails or fills partly is retried every tick until it fills, whatever its reason.

import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { accrueFunding, applyFill, decide, equity, newPosition, note, targetHeld, type OpenRequest, type Position, type Rules, DEFAULT_RULES, marginNeeded, RESIZE_MIN_USD, termDays } from "./position.js";
import type { Alert } from "./alert.js";
import { canonical, collect, type Anchorer } from "./anchor.js";
import { isRateLimited, type AccountPosition, type Exchange } from "./exchange.js";
import type { Store } from "./store.js";
import { volFor } from "./vol.js";
import { refFor, type TokenChain } from "./token.js";
import { budgetLeft, chainBudget, DROPPED_AFTER_MS, findQueued, leaveGuard, noteQueued, paidElsewhere, paidHere, PRICE_DROP_ROOM, receiptWait, sentNonceOf, type ChainBudget, type CoverResult, type OwnCover, type QueuedCover } from "./onchain.js";
import { fuelTokens, HARD_FLOOR_RATE, overshootUsd, premiumTokens } from "./tokenomics.js";
import { ensureAllowance, isNotAllowed, type AllowanceResult, type GrantKind, type GrantStore } from "./grants.js";

export const MAX_ERRORS = 5;
/** Accounts the engine works on at once inside one tick. One account's positions go one after another. */
export const CONCURRENCY = 16;
/** Fuel charges sent per tick at most; the rest are due next tick (nothing is lost, they wait 5 s). */
export const FUEL_PER_TICK = 25;
/** The backstop sits where the option has lost this many budgets (the engine's own floor is at 0.97). */
export const BACKSTOP_AT = 1;
/** Moved only when its price shifts more than this share, or its size changes. */
const BACKSTOP_SLACK = 0.003;
/** The stop's own costs, as a share of what it sells: taker and builder fee, and slippage. */
const BACKSTOP_COST = 0.003;
/**
 * A failed order is tried again on the next tick, then after 10, 20, 40 … s: a book that refuses it
 * now rarely takes it 5 s later, and every try is one of the trader's Hyperliquid actions.
 */
const RETRY_BASE_MS = 10_000;
/** The longest wait between tries: a close is tried at least this often, a resize or a stale cancel less. */
const CLOSE_RETRY_MAX_MS = 60_000;
const RESIZE_RETRY_MAX_MS = 300_000;
const CANCEL_RETRY_MAX_MS = 600_000;
export const retryWait = (fails: number, max: number) => (fails < 2 ? 0 : Math.min(max, RETRY_BASE_MS * 2 ** (fails - 2)));
/** Past Hyperliquid's allowance (one action per 10 s): one essential action per trader per this. */
export const LIMITED_SPACING_MS = 12_000;
/** How often each trader's allowance is read (an info read, free); every minute while past it. */
const LIMIT_READ_MS = 5 * 60_000;
const LIMITED_READ_MS = 60_000;
/** Without a way to read the allowance, a trader past it is tried again after this. */
const LIMITED_FOR_MS = 10 * 60_000;
/** New options are refused when fewer actions than this are left: more than one option takes in its life. */
export const OPEN_HEADROOM = 500;

export type ActionKind = "resize" | "close" | "stop" | "cancel" | "margin" | "leverage";

/** One trader's Hyperliquid action allowance as last read, and what the engine sent since. */
interface UserLimit {
  used?: number;
  cap?: number;
  cumVlm?: number;
  readAt?: number;
  /** Actions sent since the last read (tries Hyperliquid refused included: an estimate errs high). */
  sent: number;
  /** Everything sent since the engine started, by kind. */
  byKind: Partial<Record<ActionKind, number>>;
  /** Past the allowance: only closes, a first backstop and margin go out, spaced. */
  limited?: { since: number; until: number };
  lastEssential?: number;
}

/**
 * Run `fn` for every item, accounts side by side (at most `limit` at once) and one account's items
 * in order. Groups start in the order their first item appears, so sorting `items` by urgency puts
 * the most urgent accounts first. One item failing never stops the others.
 */
export async function byAccount<T extends { user: string }>(items: T[], fn: (item: T) => Promise<void>, onError: (item: T, e: unknown) => void, limit = CONCURRENCY) {
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const k = it.user.toLowerCase();
    const g = groups.get(k);
    if (g) g.push(it);
    else groups.set(k, [it]);
  }
  const queue = [...groups.values()];
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const group = queue[next++]!;
      for (const it of group) {
        try {
          await fn(it);
        } catch (e) {
          try {
            onError(it, e);
          } catch {
            /* a failing error handler must not end the batch while other accounts still trade */
          }
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
}

/** The market is at or past the backstop's trigger: it may have fired. */
export const backstopCrossed = (pos: Position, mark: number) => !!pos.backstop && (pos.held > 0 ? mark <= pos.backstop.px : mark >= pos.backstop.px);

/** Closes in progress first, then the positions nearest their floor: under load they never wait behind the rest. */
export function byUrgency(open: Position[], marks: Map<string, number>): Position[] {
  const score = (p: Position) => (p.closing ? -Infinity : equity(p, marks.get(p.coin) ?? p.lastMark) / p.budget);
  return [...open].sort((a, b) => score(a) - score(b));
}

/** The text of anything thrown, Error or not. */
const msgOf = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0] ?? "";
/**
 * Failures of the connection rather than of the order (rate limit, network, timeout): they say
 * nothing about the position, so they do not count towards closing it for errors.
 */
const isTransport = (e: unknown) => /\b429\b|rate.?limit|too many requests|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|timed? ?out|aborted/i.test(msgOf(e));

/** The fuel tank's custom error, by name or by its selector. */
const isOutOfFuel = (e: unknown) => /NotEnoughFuel|0x15993633/.test(String((e as Error)?.message ?? e));
/** A transaction that went out but whose receipt was not seen: it may have mined, so never resend it. */
const sentHash = (e: unknown) => (e as { sentHash?: string })?.sentHash ?? null;

/** A position's covers in the shape the on-chain Hard Floor keeps them, for the shared rules (onchain.ts). */
const coverView = (p: Position): { queued?: QueuedCover[]; guard?: string; paidBefore?: number; paidNow?: number } => ({ queued: p.coverQueued, guard: p.coverGuard, paidBefore: p.coverPaidBefore, paidNow: p.coverPaidNow });
const coverBack = (p: Position, v: ReturnType<typeof coverView>) => {
  p.coverQueued = v.queued;
  p.coverGuard = v.guard;
  p.coverPaidBefore = v.paidBefore;
  p.coverPaidNow = v.paidNow;
};

/**
 * Take a size the account reached outside the engine (a manual trade, a liquidation) as if it
 * traded at `mark`, so equity stays the mark-to-market of what is really held.
 */
function bookOutside(pos: Position, actual: number, mark: number) {
  pos.cash -= (actual - pos.held) * mark;
  pos.held = actual;
}
/** How often, on live networks, the account's positions are checked against the engine's book. */
export const RECONCILE_MS = 60_000;
/**
 * Hyperliquid approves the agent key for 90 days and only the trader can renew it. An option may run
 * past that; if the approval is not renewed, its options close this long before it ends, while the key
 * can still trade.
 */
export const APPROVAL_CLOSE_BEFORE_MS = 3 * 86_400_000;
/** How often each trader's approval end is read from Hyperliquid. */
const APPROVAL_CHECK_MS = 10 * 60_000;

export interface RunnerOptions {
  tickMs: number;
  /** Dropping this file closes every open position on the next tick. */
  closeAllFile?: string;
  /** Puts batches of decisions on Elysium; without it nothing is anchored. */
  anchorer?: Anchorer;
  /** How often a batch goes out (a close always sends one). Default 10 minutes. */
  anchorEveryMs?: number;
  /** $YTR on Elysium: fuel, Hard Floor premiums and covers. Without it the token is off. */
  token?: TokenChain | null;
  /** Grants traders signed on the site after the open: used once a position's own grant is spent. */
  grants?: GrantStore | null;
  rules?: Rules;
  log?: (line: string) => void;
  /** Where notable events go (sentinel alerts use the same channel). */
  alert?: Alert;
  /**
   * Every other Elysium step, run inside the lock within the pass's budget (`tick`), and the cover
   * guard's log scan (`scan`), read-only, run first so the sends never starve it.
   */
  onchain?: { tick(now: number, budget?: ChainBudget): Promise<void>; scan?(now: number): Promise<void> } | null;
}

export class Runner {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastSnapshotAt = 0;
  private lastAnchorAt = Date.now();
  private lastReconcileAt = 0;
  private closedSinceAnchor = false;
  /** Serialises ticks, opens and closes: each waits for the one before it. */
  private lock: Promise<unknown> = Promise.resolve();

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }
  /** Run `fn` in the engine's lock, between ticks (chain steps never overlap a tick). */
  exclusiveCall<T>(fn: () => Promise<T>): Promise<T> {
    return this.exclusive(fn);
  }
  /** When a failed (non-empty-tank) fuel charge was last noted, per position, to keep the log quiet. */
  private fuelRetryNoted = new Map<string, number>();
  /** Each trader's approval end as last read, per agent key (null: none, undefined: not approved). */
  private approvals = new Map<string, { agent: string; at: number; until: number | null | undefined }>();
  /** A fuel charge that failed for a reason other than an empty tank waits this long before it is tried again. */
  private fuelRetryAfter = new Map<string, number>();
  /** When a failed backstop update was last noted, per position. */
  private backstopNoted = new Map<string, number>();
  /** A backstop update that failed waits this long before it is tried again. */
  private backstopRetryAfter = new Map<string, number>();
  /** Backstops of closed options whose cancel failed: retried, backing off, until they are gone. */
  private staleStops = new Map<string, { user: `0x${string}`; coin: string; cloid: `0x${string}`; fails?: number; at?: number }>();
  /** Failed orders in a row per position, and when the next may go. */
  private retry = new Map<string, { fails: number; at: number }>();
  /** Each trader's Hyperliquid action allowance, by lowercase address. */
  private limits = new Map<string, UserLimit>();

  constructor(
    private exchange: Exchange,
    private store: Store,
    private opts: RunnerOptions,
  ) {}

  private log(line: string) {
    (this.opts.log ?? console.log)(`[engine ${new Date().toISOString()}] ${line}`);
  }

  /** The token the engine works with now (the admin page can swap it while running). */
  get token() {
    return this.opts.token ?? null;
  }

  setToken(t: RunnerOptions["token"]) {
    this.opts.token = t;
  }

  start() {
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs);
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  health() {
    return { network: this.exchange.network, lastSnapshotAt: this.lastSnapshotAt, open: this.store.positions((p) => p.status === "open").length };
  }

  /** How an open would size now (the same mark and vol as `open`), for the fuel grant the site signs. */
  async quote(req: OpenRequest, realizedMarkup?: number): Promise<{ units: number; mark: number; days: number }> {
    const snap = await this.exchange.snapshot();
    const mark = snap.marks.get(req.coin);
    if (!mark) throw new Error(`${req.coin} has no live mark on ${this.exchange.network}`);
    const now = Date.now();
    const { vol, source } = await volFor(req.coin, termDays(req, now), now, realizedMarkup);
    const pos = newPosition("quote", req, mark, vol, source, now);
    return { units: pos.units, mark, days: termDays(req, now) };
  }

  /** `precheck` runs on the sized position before anything is stored or traded. */
  async open(
    req: OpenRequest,
    precheck?: (pos: Position, mark: number) => Promise<void>,
    realizedMarkup?: number,
  ): Promise<Position> {
    await this.checkHeadroom(req.user);
    const snap = await this.exchange.snapshot();
    const mark = snap.marks.get(req.coin);
    if (!mark) throw new Error(`${req.coin} has no live mark on ${this.exchange.network}`);
    const { vol, source } = await volFor(req.coin, termDays(req, Date.now()), Date.now(), realizedMarkup);
    const now = Date.now();
    const pos = newPosition(randomUUID(), req, mark, vol, source, now);
    // New isolated positions keep their margin above the budget (older ones are left as they were).
    pos.marginGuard = req.margin === "isolated";
    // So does shrinking near the floor: only positions opened under these rules shrink.
    if (this.opts.rules?.shrinkAt?.length) pos.shrinkAt = [...this.opts.rules.shrinkAt];
    if (this.exchange.syncStop) pos.backstopOn = true;
    await precheck?.(pos, mark);
    return this.exclusive(() => this.place(req, pos, mark, now));
  }

  /** The trading half of an open, run with no tick in between. */
  private async place(req: OpenRequest, pos: Position, mark: number, now: number): Promise<Position> {
    // Leverage and margin mode are set per coin on the account before the first order.
    await this.act(req.user, "leverage", () =>
      this.exchange.setLeverage(
        req.user,
        req.coin,
        req.margin === "cross",
        req.leverage,
        this.exchange.network === "paper" ? null : this.store.agentKey(req.user),
      ),
    );
    // Hard Floor: the premium moves from the trader's fuel to the staking pool before anything trades.
    const token = this.opts.token;
    if (token && pos.hardFloor) {
      const premium = premiumTokens(pos.budget, token.priceUsd);
      const unsigned = () => Object.assign(new Error("sign the fuel grant"), { status: 400 });
      // Only what the trader signed for: their grant goes to the tank first; short of it, nothing trades.
      const al = await this.allowance(pos, "premium", premium, now);
      if (al && al.state !== "ok") throw al.state === "none" ? unsigned() : Object.assign(new Error("the fuel grant is on its way to the tank; try again in a minute"), { status: 503 });
      const tx = await token.payPremium(pos.user, premium, pos.id).catch((e: unknown) => {
        if (isNotAllowed(e)) throw unsigned();
        const h = sentHash(e);
        if (!h) throw e;
        return `${h}, receipt not seen yet`;
      });
      pos.premiumPaid = premium;
      note(pos, { t: now, kind: "note", text: `Hard Floor premium ${premium.toFixed(4)} $YTR to the staking pool (${tx})` });
    }
    if (pos.backstopOn && this.exchange.cancelStaleStops && this.exchange.network !== "paper") {
      // A stop an earlier option left on this coin would cut the new hedge at its old price.
      const ex = this.exchange;
      await this.act(pos.user, "cancel", () => ex.cancelStaleStops!(pos.user, pos.coin, this.store.agentKey(pos.user))).catch((e: unknown) => {
        note(pos, { t: now, kind: "error", text: `old stops on ${pos.coin} not cleared: ${msgOf(e)}` });
      });
    }
    this.store.addPosition(pos);
    await this.step(pos, mark, 0, now);
    await this.guardMargin(pos, mark, Date.now());
    await this.store.save();
    return pos;
  }

  /**
   * Bring the trader's signed `kind` allowance up to `need`: the position's own grant goes to the
   * tank first, then any later one they signed on the site. Null: a tank that takes no grants.
   */
  private async allowance(pos: Position, kind: GrantKind, need: number, now: number, budget?: ChainBudget): Promise<AllowanceResult | null> {
    const token = this.opts.token;
    if (!token || typeof token.allowanceOf !== "function") return null;
    const own = pos.grant && !pos.grant.sent ? [pos.grant] : [];
    return ensureAllowance(token, { store: this.opts.grants, own }, pos.user, kind, need, now, budget, (g) => {
      if (pos.grant && g.signature.toLowerCase() === pos.grant.signature.toLowerCase()) pos.grant.sent = true;
    });
  }

  /** The signed allowance is used up mid-term: said once; the position keeps running, nothing more is burned. */
  private grantRanOut(pos: Position, now: number) {
    if (pos.grantShort) return;
    pos.grantShort = true;
    note(pos, { t: now, kind: "error", text: "fuel: the signed fuel grant is used up; nothing more is burned until the trader signs another on the site" });
    void this.opts.alert?.("warn", `fuel grant used up for ${pos.user} on ${pos.symbol} (${pos.id}): the position runs on, unpaid, until they sign again`);
  }

  async close(pos: Position) {
    return this.exclusive(async () => {
      if (pos.status !== "open") return;
      const snap = await this.exchange.snapshot();
      const mark = snap.marks.get(pos.coin) ?? pos.lastMark;
      await this.closeOut(pos, mark, "manual", Date.now());
      await this.store.save();
    });
  }

  /** Send a batch if one is due: on the interval, or right after a close. */
  async anchor(force = false) {
    const anchorer = this.opts.anchorer;
    if (!anchorer) return;
    const now = Date.now();
    const due = force || this.closedSinceAnchor || now - this.lastAnchorAt >= (this.opts.anchorEveryMs ?? 600_000);
    if (!due) return;
    const batch = collect(this.store.positions(), this.exchange.network, now);
    this.lastAnchorAt = now;
    this.closedSinceAnchor = false;
    if (!batch) return;
    const rec = await anchorer.send(batch);
    await this.store.addAnchor(rec, canonical(batch));
    await this.store.save();
    this.log(`anchor ${rec.status} ${rec.hash} (${rec.count} entries)${rec.tx ? ` tx ${rec.tx}` : ""}${rec.error ? ` ${rec.error}` : ""}`);
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.exclusive(async () => {
        await this.tickOnce();
        // The guard's log scan first (it only reads), then every chain step that sends, on one budget.
        await this.opts.onchain?.scan?.(Date.now()).catch((e) => this.log(`cover guard scan failed: ${(e as Error).message}`));
        const budget = chainBudget();
        await this.retryCovers(Date.now(), budget);
        await this.opts.onchain?.tick(Date.now(), budget).catch((e) => this.log(`on-chain Hard Floor failed: ${(e as Error).message}`));
        await this.anchor().catch((e) => this.log(`anchor failed: ${(e as Error).message}`));
      });
    } finally {
      this.busy = false;
    }
  }

  private async tickOnce() {
    {
      const open = this.store.positions((p) => p.status === "open");
      if (open.length === 0) return;
      let snap;
      try {
        snap = await this.exchange.snapshot();
        this.lastSnapshotAt = Date.now();
      } catch (e) {
        this.log(`no market snapshot, holding every position: ${(e as Error).message}`);
        return;
      }
      const now = Date.now();
      if (this.opts.closeAllFile && existsSync(this.opts.closeAllFile)) {
        this.log(`close-all requested: closing ${open.length} positions`);
        await byAccount(
          open,
          (pos) => this.closeOut(pos, snap.marks.get(pos.coin) ?? pos.lastMark, "manual", now),
          (pos, e) => this.log(`${pos.id} close-all failed: ${msgOf(e)}`),
        );
        // The request file is consumed once nothing is left open.
        if (this.store.positions((p) => p.status === "open").length === 0) unlinkSync(this.opts.closeAllFile);
        await this.store.save();
        return;
      }
      if (this.staleStops.size && this.exchange.cancelStop) {
        const ex = this.exchange;
        for (const [id, s] of this.staleStops) {
          if ((s.at ?? 0) > now) continue;
          await this.act(s.user, "cancel", () => ex.cancelStop!(s.user, s.coin, s.cloid, this.store.agentKey(s.user)))
            .then(() => this.staleStops.delete(id))
            .catch(() => {
              s.fails = (s.fails ?? 0) + 1;
              s.at = now + retryWait(s.fails, CANCEL_RETRY_MAX_MS);
            });
        }
      }
      if (this.exchange.network !== "paper" && now - this.lastReconcileAt >= RECONCILE_MS) {
        this.lastReconcileAt = now;
        await this.reconcile(open, now);
      }
      await this.closeBeforeApprovalEnds(open, now);
      await this.readLimits(open, now);
      await byAccount(
        byUrgency(open, snap.marks),
        async (pos) => {
          if (pos.status !== "open") return;
          const mark = snap.marks.get(pos.coin);
          if (!mark) {
            note(pos, { t: now, kind: "error", text: `${pos.coin} missing from the snapshot` });
            return;
          }
          await this.step(pos, mark, snap.funding.get(pos.coin) ?? 0, now);
        },
        (pos, e) => {
          note(pos, { t: now, kind: "error", text: `step failed: ${msgOf(e)}` });
          this.log(`${pos.id} step failed: ${msgOf(e)}`);
        },
      );
      await this.store.save();
      if (this.opts.token) {
        await this.chargeFuel(open, Date.now());
        await this.store.save();
      }
    }
  }

  /**
   * If the account's size in a coin no longer matches what the engine holds
   * (the user traded it by hand, or a fill was missed), the engine stops
   * trusting its own book: it notes the gap and takes the account's size, so
   * its next resize brings the account to the option's delta again.
   */
  /**
   * An option that outlives its trader's approval keeps running while the trader renews it. Unrenewed,
   * it is closed `APPROVAL_CLOSE_BEFORE_MS` before the approval ends: after that the engine could not
   * trade it at all, and only the backstop on Hyperliquid would be left.
   */
  private async closeBeforeApprovalEnds(open: Position[], now: number) {
    const ex = this.exchange;
    if (ex.network === "paper" || !ex.agentValidUntil) return;
    const users = new Map(open.map((p) => [p.user.toLowerCase(), p.user]));
    // Read the stale ones, 16 at a time, so a long list of traders does not hold up the loop.
    const stale = [...users].filter(([k, user]) => {
      const agent = this.store.agent(user)?.agent;
      const seen = this.approvals.get(k);
      return agent && (!seen || seen.agent !== agent || now - seen.at >= APPROVAL_CHECK_MS);
    });
    for (let i = 0; i < stale.length; i += 16) {
      await Promise.all(
        stale.slice(i, i + 16).map(async ([k, user]) => {
          const agent = this.store.agent(user)!.agent;
          const seen = this.approvals.get(k);
          const read = await ex.agentValidUntil!(user, agent).then(
            (u) => ({ ok: true as const, u }),
            () => ({ ok: false as const, u: null }),
          );
          // A failed read keeps the last answer for the same key and asks again next time.
          if (!read.ok) this.approvals.set(k, seen?.agent === agent ? { ...seen, at: now } : { agent, at: now - APPROVAL_CHECK_MS + 60_000, until: null });
          else this.approvals.set(k, { agent, at: now, until: read.u });
        }),
      );
    }
    for (const [k] of users) {
      const until = this.approvals.get(k)?.until;
      if (typeof until !== "number" || now < until - APPROVAL_CLOSE_BEFORE_MS) continue;
      for (const pos of open) {
        if (pos.user.toLowerCase() !== k || pos.status !== "open" || pos.closing || pos.expiry <= until - 3_600_000) continue;
        pos.closing = "approval";
        note(pos, { t: now, kind: "note", text: `trading approval on Hyperliquid ends ${new Date(until).toISOString().slice(0, 16)}Z and was not renewed: closing while the key still trades` });
        this.log(`${pos.id} closing: approval ends ${new Date(until).toISOString()}`);
      }
    }
  }

  private async reconcile(open: Position[], now: number) {
    // One read per account: every coin the engine runs for it, on whichever dex.
    const accounts = new Map<string, Promise<Map<string, AccountPosition> | null>>();
    const read = (pos: Position) => {
      const k = pos.user.toLowerCase();
      let r = accounts.get(k);
      if (!r) {
        const coins = open.filter((p) => p.user.toLowerCase() === k).map((p) => p.coin);
        r = this.exchange.accountPositions
          ? this.exchange.accountPositions(pos.user, coins).catch(() => null)
          : Promise.resolve(null);
        accounts.set(k, r);
      }
      return r;
    };
    await byAccount(
      open,
      (pos) => this.reconcileOne(pos, read, now),
      (pos, e) => this.log(`${pos.id} reconcile failed: ${msgOf(e)}`),
    );
  }

  private async reconcileOne(pos: Position, read: (pos: Position) => Promise<Map<string, AccountPosition> | null>, now: number) {
    {
      if (pos.status !== "open") return;
      const all = await read(pos);
      const known = all?.get(pos.coin);
      const actual = all ? (known?.size ?? 0) : await this.exchange.positionSize(pos.user, pos.coin).catch(() => null);
      if (actual === null) return;
      // The backstop fired (the engine was down or slow): book its real fill and end the option.
      if (pos.backstop && (await this.settleBackstop(pos, actual, now))) return;
      // Hyperliquid closed the perp on its own (a liquidation): end the option rather than reopen it.
      if (pos.marginGuard && actual === 0 && Math.abs(pos.held) > 0) {
        note(pos, { t: now, kind: "error", text: "the perp is gone from the account (liquidated on Hyperliquid); closing the option" });
        this.log(`${pos.id} ${pos.coin} perp gone from the account; closing as liquidated`);
        bookOutside(pos, 0, pos.lastMark);
        await this.closeOut(pos, pos.lastMark, "liquidated", now);
        return;
      }
      if (Math.abs(actual - pos.held) > Math.max(1e-9, Math.abs(pos.units) * 0.01)) {
        note(pos, { t: now, kind: "error", text: `account holds ${actual}, engine expected ${pos.held.toPrecision(6)}; taking the account's size` });
        this.log(`${pos.id} ${pos.coin} out of sync: account ${actual}, engine ${pos.held}`);
        // An option never holds more than its own size. Size added on top is the trader's own
        // trade: the pool does not cover its losses.
        if (pos.hardFloor && !pos.coverVoid && Math.abs(actual) > Math.abs(pos.units) * 1.1) {
          pos.coverVoid = true;
          note(pos, { t: now, kind: "error", text: "size added by hand beyond the option's; Hard Floor cover is off for this position" });
        }
        bookOutside(pos, actual, pos.lastMark);
      }
      await this.guardMargin(pos, pos.lastMark, now, all ? (known?.isolatedMargin ?? null) : undefined);
    }
  }

  /**
   * Keep an isolated position's margin at least the budget plus maintenance, so the floor
   * closes the option before Hyperliquid could liquidate its perp. Tops up from free USDC.
   */
  private async guardMargin(pos: Position, mark: number, now: number, known?: number | null) {
    if (!pos.marginGuard || pos.status !== "open" || pos.held === 0 || this.exchange.network === "paper") return;
    try {
      const asset = (await this.exchange.assets()).get(pos.coin);
      const current = known !== undefined ? known : await this.exchange.isolatedMargin(pos.user, pos.coin);
      if (!asset || current === null) return;
      const target = marginNeeded(pos.budget, pos.units * mark, asset.maxLeverage);
      const short = target - current;
      if (short <= Math.max(0.5, pos.budget * 0.02)) return;
      if (!this.allowed(pos.user, true, now)) return;
      await this.act(pos.user, "margin", () => this.exchange.addMargin(pos.user, pos.coin, short, pos.held > 0, this.store.agentKey(pos.user)));
      note(pos, { t: now, kind: "note", text: `margin topped up by $${short.toFixed(2)} to $${target.toFixed(2)}, so the floor comes before any liquidation` });
    } catch (e) {
      note(pos, { t: now, kind: "error", text: `margin top-up failed: ${(e as Error).message.split("\n")[0]}` });
    }
  }

  /**
   * Burn fuel for every full hour the engine has run each position, on the
   * option's full notional. A trader out of fuel has the position closed:
   * the engine does not work for free.
   */
  private async chargeFuel(open: Position[], now: number) {
    const token = this.opts.token!;
    let due = open
      // A position on its way out is not charged for the hours its close takes, and a charge that
      // just failed steps aside for a minute so it cannot hold up the others every tick.
      .filter((pos) => pos.status === "open" && !pos.closing && (this.fuelRetryAfter.get(pos.id) ?? 0) <= now)
      .map((pos) => {
        const since = pos.fuelPaidUntil ?? pos.openedAt;
        const hours = Math.floor((now - since) / 3_600_000);
        return { pos, since, hours, tokens: hours >= 1 ? fuelTokens(pos.units * pos.entryMark, hours, token.priceUsd) : 0 };
      })
      .filter((c) => c.hours >= 1)
      // The longest overdue first; the rest wait for the next tick.
      .sort((x, y) => x.since - y.since)
      // One charge per account per tick: two burns from the same tank, sent before either is
      // mined, would both be checked against the same balance.
      .filter((c, i, all) => all.findIndex((o) => o.pos.user.toLowerCase() === c.pos.user.toLowerCase()) === i)
      .slice(0, FUEL_PER_TICK);
    if (due.length === 0) return;
    // Never past what the trader signed for: their grant goes out first (on a pass budget of its
    // own, still in the lock), whole hours the allowance covers are burned, and none is not a close.
    if (typeof token.allowanceOf === "function") {
      const budget = chainBudget();
      const kept: typeof due = [];
      for (const c of due) {
        let al: AllowanceResult | null;
        try {
          al = await this.allowance(c.pos, "burn", c.tokens, now, budget);
        } catch (e) {
          this.fuelRetryAfter.set(c.pos.id, now + 60_000);
          this.log(`${c.pos.id} fuel grant check failed, retrying: ${msgOf(e)}`);
          continue;
        }
        if (!al || al.state === "ok") {
          if (c.pos.grantShort) {
            c.pos.grantShort = undefined;
            note(c.pos, { t: now, kind: "note", text: "fuel: a new signed grant covers it again" });
          }
          kept.push(c);
          continue;
        }
        const perHour = c.tokens / c.hours;
        const fit = Math.floor((al.have + 1e-9) / perHour);
        if (al.state === "none" && fit >= 1) {
          kept.push({ ...c, hours: fit, tokens: perHour * fit });
          continue;
        }
        if (al.state === "none") this.grantRanOut(c.pos, now);
        this.fuelRetryAfter.set(c.pos.id, now + (al.state === "none" ? 600_000 : 60_000));
      }
      due = kept;
      if (due.length === 0) return;
    }
    // Sent back to back and confirmed together: one wait for the whole batch, not one per position.
    const results: { hash?: string; error?: unknown }[] =
      typeof token.burnFuelMany === "function"
        ? await token.burnFuelMany(due.map((c) => ({ user: c.pos.user, tokens: c.tokens, positionId: c.pos.id })))
        : await Promise.all(due.map(async () => ({}))).then(async (r) => {
            for (let i = 0; i < due.length; i++) {
              const c = due[i]!;
              r[i] = await token.burnFuel(c.pos.user, c.tokens, c.pos.id).then(
                (hash) => ({ hash }),
                (error: unknown) => ({ error }),
              );
            }
            return r;
          });
    const empty: Position[] = [];
    due.forEach((c, i) => {
      const { pos, since, hours, tokens } = c;
      const r = results[i] ?? { error: new Error("no result") };
      if (r.error === undefined) {
        this.fuelRetryAfter.delete(pos.id);
        pos.fuelPaidUntil = since + hours * 3_600_000;
        pos.fuelBurned = (pos.fuelBurned ?? 0) + tokens;
        note(pos, { t: now, kind: "note", text: `fuel: burned ${tokens.toFixed(4)} $YTR for ${hours}h` });
        return;
      }
      const e = r.error;
      const msg = msgOf(e);
      if (sentHash(e)) {
        // It may have mined: count it, rather than burn the same hours twice.
        pos.fuelPaidUntil = since + hours * 3_600_000;
        pos.fuelBurned = (pos.fuelBurned ?? 0) + tokens;
        note(pos, { t: now, kind: "note", text: `fuel: ${msg}` });
      } else if (isNotAllowed(e)) {
        // Past the signed allowance: not the trader running dry, so no close.
        this.grantRanOut(pos, now);
        this.fuelRetryAfter.set(pos.id, now + 600_000);
      } else if (isOutOfFuel(e)) {
        note(pos, { t: now, kind: "error", text: `fuel ran out (${msg}); closing` });
        empty.push(pos);
      } else if ((this.fuelRetryAfter.set(pos.id, now + 60_000), now - (this.fuelRetryNoted.get(pos.id) ?? 0) > 600_000)) {
        // Not the trader's fault (RPC down, engine out of gas): keep the position, retry in a minute.
        this.fuelRetryNoted.set(pos.id, now);
        note(pos, { t: now, kind: "error", text: `fuel charge failed, will retry: ${msg}` });
        this.log(`${pos.id} fuel charge failed, retrying: ${msg}`);
      }
    });
    await byAccount(
      empty,
      (pos) => this.closeOut(pos, pos.lastMark, "fuel", now),
      (pos, e) => this.log(`${pos.id} fuel close failed: ${msgOf(e)}`),
    );
  }

  private async step(pos: Position, mark: number, fundingRate: number, now: number) {
    accrueFunding(pos, mark, fundingRate, (now - pos.lastTick) / 3_600_000);
    pos.lastMark = mark;
    pos.lastTick = now;
    // A backstop that may have fired (price at or past it, or a close under way): settle it from
    // the account before anything trades on a size that may no longer be there.
    if (pos.backstop && (pos.closing || backstopCrossed(pos, mark)) && (await this.settleBackstop(pos, null, now))) return;
    if (pos.closing) return this.closeOut(pos, mark, pos.closing, now);
    const d = decide(pos, mark, now, this.opts.rules ?? DEFAULT_RULES);
    if (d.kind === "close") return this.closeOut(pos, mark, d.reason, now);
    if (d.kind === "shrink") {
      const before = pos.units;
      pos.units = d.units;
      pos.shrinks = (pos.shrinks ?? 0) + 1;
      note(pos, { t: now, kind: "note", text: `near the floor: option shrunk from ${before.toPrecision(4)} to ${d.units.toPrecision(4)} units, so it runs on to expiry within the same budget` });
      const target = targetHeld(pos, mark, now);
      if (Math.abs(target - pos.held) * mark >= RESIZE_MIN_USD && this.mayTrade(pos, false, now)) {
        // A wick may have filled the stop between two ticks: check before sizing anything.
        if (pos.backstop && (await this.settleBackstop(pos, null, now))) return;
        await this.trade(pos, target - pos.held, mark, false, now, `shrink to ${target.toPrecision(4)}`);
      }
    } else if (d.kind === "resize") {
      // Hyperliquid rejects orders under $10. A smaller resize would fail, count as an error and
      // after five close the option, so hold until the gap is worth an order.
      if (Math.abs(d.target - pos.held) * mark >= RESIZE_MIN_USD && this.mayTrade(pos, false, now)) {
        if (pos.backstop && (await this.settleBackstop(pos, null, now))) return;
        await this.trade(pos, d.target - pos.held, mark, false, now, `resize to ${d.target.toPrecision(4)}`);
      }
    }
    await this.syncBackstop(pos, mark, now);
  }

  /**
   * If the account holds less than the engine's book and the backstop filled (in full or in
   * part), book that fill at its real average price and fees and close the rest at the floor.
   * True when it did; false when the stop has not filled (other paths handle the gap).
   */
  private async settleBackstop(pos: Position, actual: number | null, now: number): Promise<boolean> {
    const ex = this.exchange;
    const b = pos.backstop;
    if (!b || !ex.stopFills || pos.held === 0) return false;
    const size = actual ?? (await ex.positionSize(pos.user, pos.coin).catch(() => null));
    if (size === null || Math.abs(size) >= Math.abs(pos.held) - 1e-9) return false;
    const r = await ex.stopFills(pos.user, pos.coin, b.cloid, pos.openedAt).catch(() => null);
    if (!r || !(r.filled > 0)) return false;
    const sold = Math.min(r.filled, Math.abs(pos.held));
    applyFill(pos, -Math.sign(pos.held) * sold, r.avgPx, r.fee);
    pos.held = Math.round(pos.held * 1e9) / 1e9;
    note(pos, { t: now, kind: "note", text: `the backstop on Hyperliquid sold ${sold.toPrecision(4)} at ${r.avgPx.toPrecision(6)}: closing at the floor` });
    this.log(`${pos.id} ${pos.coin} backstop filled ${sold} at ${r.avgPx}`);
    // Anything else that moved the account (a hand trade on top) is taken at the fill price.
    if (Math.abs(pos.held - size) > Math.max(1e-9, Math.abs(pos.units) * 0.01)) bookOutside(pos, size, r.avgPx);
    // Filled, or about to be cancelled with the rest: either way not ours to move any more.
    if (r.resting) this.staleStops.set(pos.id, { user: pos.user, coin: pos.coin, cloid: b.cloid });
    pos.backstop = undefined;
    await this.closeOut(pos, r.avgPx, "floor", now);
    return true;
  }

  /**
   * Keep the backstop where this option would have lost its whole budget, for the size it holds
   * now: a stop that Hyperliquid itself triggers, so the most a trader can lose does not depend on
   * the engine being up. Moved only when it has to be; a failure is noted and retried next tick.
   */
  private async syncBackstop(pos: Position, mark: number, now: number) {
    const ex = this.exchange;
    if (!pos.backstopOn || !ex.syncStop || ex.network === "paper" || pos.status !== "open" || pos.closing || pos.held === 0) return;
    if ((this.backstopRetryAfter.get(pos.id) ?? 0) > now) return;
    // Where the option, after the stop's own fee and slippage, has lost exactly its budget:
    // cash + held·P − funding − |held|·P·cost = −budget·BACKSTOP_AT, solved for P.
    const px = (-pos.budget * BACKSTOP_AT - pos.cash + pos.funding) / (pos.held * (1 - Math.sign(pos.held) * BACKSTOP_COST));
    const b = pos.backstop;
    // No price at which the budget can be lost (the hedge is small against what it has made):
    // nothing to guard, so no stop is left resting at a stale level either.
    if (!(px > 0)) {
      if (b && ex.cancelStop) {
        await this.act(pos.user, "cancel", () => ex.cancelStop!(pos.user, pos.coin, b.cloid, this.store.agentKey(pos.user)))
          .then(() => (pos.backstop = undefined))
          .catch(() => this.backstopRetryAfter.set(pos.id, now + 60_000));
      }
      return;
    }
    // Already past it: the engine's own floor is closing the option right now.
    if (pos.held > 0 ? px >= mark : px <= mark) return;
    const size = Math.abs(pos.held);
    if (b && b.size === size && Math.abs(b.px - px) / px < BACKSTOP_SLACK) return;
    // Past the allowance a missing stop is still placed; one already resting is not moved (the
    // hedge is not resized meanwhile, so it stays close to right).
    if (!this.allowed(pos.user, !b, now)) return;
    try {
      const cloid = await this.act(pos.user, "stop", () => ex.syncStop!(pos.user, pos.coin, { existing: b?.cloid, isBuy: pos.held < 0, size, triggerPx: px }, this.store.agentKey(pos.user)));
      if (!b) note(pos, { t: now, kind: "note", text: `backstop on Hyperliquid at ${px.toPrecision(6)}: closes the option there even if the engine is down` });
      pos.backstop = { cloid, px, size };
      this.backstopRetryAfter.delete(pos.id);
    } catch (e) {
      this.backstopRetryAfter.set(pos.id, now + 60_000);
      if (now - (this.backstopNoted.get(pos.id) ?? 0) > 600_000) {
        this.backstopNoted.set(pos.id, now);
        note(pos, { t: now, kind: "error", text: `backstop not placed, will retry: ${msgOf(e)}` });
        this.log(`${pos.id} backstop failed: ${msgOf(e)}`);
      }
    }
  }

  private async closeOut(pos: Position, mark: number, reason: NonNullable<Position["closeReason"]>, now: number) {
    if (pos.status !== "open") return;
    pos.closeEquity ??= equity(pos, mark);
    if (pos.held !== 0) {
      // A close that just failed waits its turn; past the allowance it goes out spaced. Either way it stays closing.
      if (!this.mayTrade(pos, true, now)) {
        pos.closing = reason;
        return;
      }
      const filled = await this.trade(pos, -pos.held, mark, true, now, `close (${reason})`);
      // Less than one lot left, which no order can send and no account can hold: float dust.
      if (filled === 0 && pos.held !== 0) bookOutside(pos, 0, mark);
      if (filled === null || Math.abs(pos.held) > 1e-12) {
        // Partially filled or failed: stay open and finish this close next tick.
        pos.closing = reason;
        note(pos, { t: now, kind: "note", text: `close (${reason}) not complete, held ${pos.held}; retrying` });
        return;
      }
    }
    pos.closing = undefined;
    pos.status = "closed";
    this.closedSinceAnchor = true;
    if (pos.backstop && this.exchange.cancelStop) {
      const s = { user: pos.user, coin: pos.coin, cloid: pos.backstop.cloid };
      // A failed cancel is retried every tick: a stop left resting would cut the next option on this coin.
      const ex = this.exchange;
      await this.act(s.user, "cancel", () => ex.cancelStop!(s.user, s.coin, s.cloid, this.store.agentKey(s.user))).catch(() => this.staleStops.set(pos.id, s));
    }
    pos.closeReason = reason;
    pos.closedAt = now;
    note(pos, { t: now, kind: "close", text: `closed (${reason}), result $${equity(pos, mark).toFixed(2)} on a $${pos.budget} budget` });
    this.log(`${pos.id} ${pos.coin} closed (${reason}) ${equity(pos, mark).toFixed(2)}`);
    await this.payCover(pos, mark, now);
  }

  /**
   * Hard Floor: if a gap carried the loss past the budget, the staking pool pays the difference.
   * What is left to pay is read from the cover guard each time, and nothing is sent while an
   * earlier cover is still in flight, so a cover is never paid twice.
   */
  private async payCover(pos: Position, mark: number, now: number, budget: ChainBudget = chainBudget()) {
    const token = this.opts.token;
    if (!token || !pos.hardFloor || pos.coverVoid || (pos.covered && !pos.coverOwed)) return;
    // Never past where the close began, and never more than the budget again.
    const result = Math.max(equity(pos, mark), pos.closeEquity ?? Number.NEGATIVE_INFINITY);
    const over = Math.min(overshootUsd(result, pos.budget), pos.budget);
    if (over <= 0) return;
    const askAgainIn = (ms: number) => {
      pos.coverOwed = true;
      pos.coverRetryAt = now + ms;
    };
    try {
      if (pos.coverPendingTx) {
        const sent = pos.coverPendingTx;
        // As the on-chain Hard Floor does: with its nonce, "dropped" only once another transaction
        // took that nonce, and never within minutes of the send (another node may still hold it).
        let st = await token.txState(sent, pos.coverPendingNonce);
        if (st === "dropped" && now - (pos.coverPendingAt ?? 0) < DROPPED_AFTER_MS) st = "unknown";
        if (st === "pending" || st === "unknown") return askAgainIn(60_000);
        if (st === "success") {
          // Mined unseen: what it queued is recorded from its receipt; unread, it stays in flight.
          const r = await token.coverResult(sent).catch(() => null);
          if (!r) return askAgainIn(60_000);
          this.tookCover(pos, r);
        }
        note(pos, { t: now, kind: "note", text: `Hard Floor: cover ${sent} ${st}` });
        pos.coverPendingTx = undefined;
        pos.coverPendingAt = undefined;
        pos.coverPendingNonce = undefined;
      }
      if (!(token.priceUsd > 0) || !Number.isFinite(token.priceUsd)) throw new Error(`no usable token price (${token.priceUsd})`);
      // Fixed at the first attempt, so a retry pays the same number of tokens at any later price.
      // Never far past what the loss came to at the price the premium was paid at: a token price
      // pushed down at the moment of the cover cannot make the pool pay many times the loss.
      const atPremium = pos.premiumPaid ? (over / ((pos.budget * HARD_FLOOR_RATE) / pos.premiumPaid)) * PRICE_DROP_ROOM : Number.POSITIVE_INFINITY;
      pos.coverTotal ??= pos.coverTokens || Math.min(over / token.priceUsd, atPremium);
      const total = pos.coverTotal;
      const state = await token.coverState(pos.id, pos.coverBlock ? BigInt(pos.coverBlock) : undefined);
      const max = state.max;
      // A new guard starts its count at zero: only what earlier guards really paid carries over.
      const v = coverView(pos);
      if (state.guard) {
        if (leaveGuard(v, state.guard, now)) note(pos, { t: now, kind: "note", text: `Hard Floor: the cover guard is now ${state.guard}; covers still queued on the old one are owed again` });
        v.guard = state.guard;
      }
      coverBack(pos, v);
      const covered = state.covered + paidElsewhere(v, v.guard);
      pos.covered = covered;
      const ask = Math.min(total, max) - covered;
      // The guard counts a queued cover at once: the position is done only once each is paid out
      // (the cover queue executes them); one dropped or cut by the vault's cap is owed again.
      const waiting = (pos.coverQueued ?? []).filter((q) => q.paid === undefined && !q.dropped);
      if (ask <= 1e-9 && waiting.length && max > 0) return askAgainIn(Math.max(60_000, Math.min(...waiting.map((q) => q.readyAt)) - now));
      // The guard counts more than this position knows was paid (a cover queued with no record of
      // it): not done until the queue's scan finds it and it is paid out.
      if (ask <= 1e-9 && max > 0 && state.covered > paidHere(v, v.guard) + 1e-6) return askAgainIn(60_000);
      if (ask <= 1e-9) {
        if (pos.coverOwed || max === 0) {
          note(pos, { t: now, kind: "note", text: max === 0 ? "Hard Floor: no policy on the pool's side, nothing to pay" : `Hard Floor: paid in full, ${covered.toFixed(4)} $YTR` });
        }
        pos.coverOwed = undefined;
        pos.coverRetryAt = undefined;
        pos.coverTokens = 0;
        return;
      }
      // Out of sends or time this pass: asked again next tick.
      if (budgetLeft(budget) <= 0) return askAgainIn(0);
      budget.sends--;
      const r = await token.cover(pos.user, ask, pos.id, receiptWait(budget)).catch((e: unknown) => {
        const h = sentHash(e);
        if (!h) throw e;
        pos.coverPendingTx = h as `0x${string}`;
        pos.coverPendingAt = now;
        pos.coverPendingNonce = sentNonceOf(e);
        (pos.coverTxs ??= []).push(h);
        return null;
      });
      if (!r) {
        note(pos, { t: now, kind: "note", text: `Hard Floor: cover sent in ${pos.coverPendingTx}, receipt not seen yet; nothing more goes out until it settles` });
        return askAgainIn(60_000);
      }
      (pos.coverTxs ??= []).push(r.hash);
      if (r.block !== undefined) pos.coverBlock = r.block.toString();
      if (r.queued?.length) {
        // Queued, not paid: the guard pays it out after its delay, unless the Safe stops it.
        const qv = coverView(pos);
        noteQueued(qv, r);
        coverBack(pos, qv);
        const sum = r.queued.reduce((s, q) => s + q.amount, 0);
        const from = Math.min(...r.queued.map((q) => q.readyAt));
        pos.covered = covered + sum;
        askAgainIn(sum < ask * 0.999 ? 3_600_000 : Math.max(60_000, from - now));
        note(pos, { t: now, kind: "note", text: `Hard Floor: cover of ${sum.toFixed(4)} $YTR queued, paid from ${new Date(from).toISOString()}${sum < ask * 0.999 ? `; the other ${(ask - sum).toFixed(4)} $YTR (the pool's limit for now) is asked again in an hour` : ""} (${r.hash})` });
        return;
      }
      // What the pool really paid: its per-cover cap, or the guard's daily limit, can pay less.
      const paid = Math.min(ask, r.paid ?? 0);
      pos.covered = covered + paid;
      pos.coverPaidNow = (pos.coverPaidNow ?? 0) + paid;
      pos.coverTokens = Math.max(0, Math.min(total, max) - pos.covered);
      const usd = (paid / total) * over;
      if (paid < ask * 0.999) {
        askAgainIn(3_600_000);
        note(pos, { t: now, kind: "note", text: `Hard Floor: pool paid back ${paid.toFixed(4)} of ${ask.toFixed(4)} $YTR (its limit for now); the rest is asked again in an hour (${r.hash})` });
      } else {
        pos.coverOwed = undefined;
        pos.coverRetryAt = undefined;
        pos.coverTokens = 0;
        note(pos, { t: now, kind: "note", text: `Hard Floor: pool paid back $${usd.toFixed(2)} (${paid.toFixed(4)} $YTR) past the floor (${r.hash})` });
        void this.opts.alert?.("info", `Hard Floor cover paid: ${paid.toFixed(2)} $YTR ($${usd.toFixed(2)}) to ${pos.user} for ${pos.symbol} (${r.hash})`);
      }
    } catch (e) {
      if (!pos.coverOwed) note(pos, { t: now, kind: "error", text: `Hard Floor cover of $${over.toFixed(2)} failed, will retry: ${msgOf(e)}` });
      askAgainIn(60_000);
    }
  }

  private byRef(ref: string) {
    return this.store.positions((p) => !!p.hardFloor && p.coverTotal !== undefined && refFor(p.id).toLowerCase() === ref.toLowerCase())[0];
  }

  /** A cover the guard queued from one of this engine's own cover transactions for a position. */
  ownsCover(ev: { ref: string; id: string; tx: string; guard?: string }): boolean {
    const pos = this.byRef(ev.ref);
    return !!pos && (!!findQueued(coverView(pos), ev.id, ev.guard) || !!pos.coverTxs?.some((h) => h.toLowerCase() === ev.tx.toLowerCase()));
  }

  /** What the cover queue saw happen to a position's queued cover; it is looked at again on the next tick. */
  coverSettled(ev: { kind: "queued" | "paid" | "dropped"; id: string; ref: string; amount: number; readyAt?: number; tx: string; guard?: string }, now: number): boolean {
    const pos = this.byRef(ev.ref);
    if (!pos) return false;
    let q = findQueued(coverView(pos), ev.id, ev.guard);
    if (!q) {
      q = { id: ev.id, amount: ev.kind === "queued" ? ev.amount : 0, readyAt: ev.readyAt ?? now, tx: ev.tx, ...(ev.guard ? { guard: ev.guard } : {}) };
      (pos.coverQueued ??= []).push(q);
    }
    if (ev.kind === "paid" && q.paid === undefined) {
      q.paid = ev.amount;
      q.paidAt = now;
      note(pos, { t: now, kind: "note", text: `Hard Floor: queued cover #${ev.id} paid back ${ev.amount.toFixed(4)} $YTR (${ev.tx})` });
      void this.opts.alert?.("info", `Hard Floor cover paid: ${ev.amount.toFixed(2)} $YTR to ${pos.user} for ${pos.symbol} (${ev.tx})`);
    } else if (ev.kind === "dropped" && !q.dropped) {
      q.dropped = true;
      q.droppedAt = now;
      note(pos, { t: now, kind: "note", text: `Hard Floor: queued cover #${ev.id} dropped by the guard; owed again` });
    } else if (ev.kind !== "queued") return false;
    // Looked at again: done once nothing is waiting, or owed again for what came back.
    pos.coverOwed = true;
    pos.coverRetryAt = now;
    void this.store.save();
    return true;
  }

  /** The cover queue saw a new guard: covers still queued on the old one are owed again on the new one. */
  coverGuardChanged(guard: string, now: number) {
    let changed = false;
    for (const pos of this.store.positions((p) => !!p.coverQueued?.length)) {
      const v = coverView(pos);
      if (!leaveGuard(v, guard, now)) continue;
      coverBack(pos, v);
      changed = true;
      note(pos, { t: now, kind: "note", text: `Hard Floor: the cover guard is now ${guard}; covers still queued on the old one are owed again` });
      pos.coverOwed = true;
      pos.coverRetryAt = now;
    }
    if (changed) void this.store.save();
  }

  /** Every cover the guard queued for positions (paid and dropped ones too), for the cover queue and the site. */
  queuedCovers(): OwnCover[] {
    return this.store
      .positions((p) => !!p.coverQueued?.length)
      .flatMap((p) => p.coverQueued!.map((q) => ({ ...q, guard: q.guard ?? p.coverGuard, ref: refFor(p.id), to: p.user })));
  }

  /** What a cover that mined unseen did, read from its receipt. */
  private tookCover(pos: Position, r: CoverResult) {
    if (r.block !== undefined) pos.coverBlock = r.block.toString();
    const v = coverView(pos);
    noteQueued(v, r);
    coverBack(pos, v);
    if (!r.queued?.length && r.paid) pos.coverPaidNow = (pos.coverPaidNow ?? 0) + r.paid;
  }

  /** Covers that failed to send are retried, at the price the position closed at, within the pass's budget. */
  private async retryCovers(now: number, budget: ChainBudget = chainBudget()) {
    const owed = this.store.positions((p) => p.status === "closed" && p.coverOwed === true && (p.coverRetryAt ?? 0) <= now);
    for (const pos of owed) {
      if (budgetLeft(budget) <= 0) break;
      await this.payCover(pos, pos.lastMark, now, budget);
    }
    if (owed.length) await this.store.save();
  }

  /** The filled size, or null if the order failed. */
  private async trade(pos: Position, size: number, mark: number, reduceOnly: boolean, now: number, why: string): Promise<number | null> {
    try {
      const fill = await this.act(pos.user, reduceOnly ? "close" : "resize", () =>
        this.exchange.execute({ user: pos.user, coin: pos.coin, size, mark, reduceOnly }, this.exchange.network === "paper" ? null : this.store.agentKey(pos.user)),
      );
      this.retry.delete(pos.id);
      if (fill.size !== 0) {
        applyFill(pos, fill.size, fill.price, fill.fee);
        // Fills are whole lots; summing floats drifts (0.3 - 0.1 = 0.19999999999999998).
        pos.held = Math.round(pos.held * 1e9) / 1e9;
      }
      pos.protocolFees = (pos.protocolFees ?? 0) + (fill.protocolFee ?? 0);
      pos.errors = 0;
      note(pos, { t: now, kind: "resize", text: `${why}: filled ${fill.size.toPrecision(4)} at ${fill.price.toPrecision(6)}` });
      return fill.size;
    } catch (e) {
      const limited = isRateLimited(e);
      // Past the allowance says nothing about the position: no error towards closing it (the close
      // could not go either), and the user's gate, not this position's, spaces what follows.
      if (!isTransport(e) && !limited) pos.errors += 1;
      if (!limited) {
        const r = this.retry.get(pos.id) ?? { fails: 0, at: 0 };
        r.fails += 1;
        r.at = now + retryWait(r.fails, reduceOnly ? CLOSE_RETRY_MAX_MS : RESIZE_RETRY_MAX_MS);
        this.retry.set(pos.id, r);
      }
      note(pos, { t: now, kind: "error", text: `${why} failed: ${msgOf(e)}` });
      this.log(`${pos.id} ${why} failed (${pos.errors}): ${msgOf(e)}`);
      if (pos.errors >= MAX_ERRORS && !reduceOnly) await this.closeOut(pos, mark, "error", now);
      return null;
    }
  }

  private limitOf(user: string): UserLimit {
    const k = user.toLowerCase();
    let l = this.limits.get(k);
    if (!l) this.limits.set(k, (l = { sent: 0, byKind: {} }));
    return l;
  }

  /** Send one Hyperliquid action for `user`: counted, and a refusal for the allowance noticed. */
  private async act<T>(user: `0x${string}`, kind: ActionKind, fn: () => Promise<T>): Promise<T> {
    const l = this.limitOf(user);
    l.sent += 1;
    l.byKind[kind] = (l.byKind[kind] ?? 0) + 1;
    try {
      return await fn();
    } catch (e) {
      if (isRateLimited(e)) this.limitHit(user, msgOf(e), Date.now());
      throw e;
    }
  }

  /** The trader is past Hyperliquid's allowance: hedging stops for them, said once. */
  private limitHit(user: `0x${string}`, why: string, now: number) {
    const l = this.limitOf(user);
    const m = /\((\d+)\s*>\s*(\d+)\)/.exec(why);
    if (m) {
      l.used = Number(m[1]);
      l.cap = Number(m[2]);
      l.readAt = now;
      l.sent = 0;
    }
    l.lastEssential = now;
    if (l.limited) {
      l.limited.until = now + LIMITED_FOR_MS;
      return;
    }
    l.limited = { since: now, until: now + LIMITED_FOR_MS };
    const text = `${user} is past Hyperliquid's request allowance${l.used !== undefined ? ` (${l.used} used of ${l.cap})` : ""}: hedging paused for this trader; closes, missing backstops and margin still go out, one per ${LIMITED_SPACING_MS / 1000}s`;
    this.log(text);
    void this.opts.alert?.("warn", text);
  }

  /**
   * May an action go out for `user` now? Always, unless they are past the allowance: then only an
   * essential one (a close, a missing backstop, margin), one per LIMITED_SPACING_MS.
   */
  private allowed(user: string, essential: boolean, now: number): boolean {
    const l = this.limits.get(user.toLowerCase());
    if (!l?.limited) return true;
    if (!this.exchange.rateLimit && now >= l.limited.until) {
      l.limited = undefined; // no way to read it: try again, a refusal pauses it once more
      return true;
    }
    if (!essential || now - (l.lastEssential ?? 0) < LIMITED_SPACING_MS) return false;
    l.lastEssential = now;
    return true;
  }

  /** An order for this position may go now: its last failure has waited its turn and the trader's allowance lets it. */
  private mayTrade(pos: Position, close: boolean, now: number) {
    if ((this.retry.get(pos.id)?.at ?? 0) > now) return false;
    return this.allowed(pos.user, close, now);
  }

  private applyLimit(user: `0x${string}`, r: { used: number; cap: number; cumVlm: number }, now: number) {
    const l = this.limitOf(user);
    Object.assign(l, { used: r.used, cap: r.cap, cumVlm: r.cumVlm, readAt: now, sent: 0 });
    if (r.used >= r.cap && !l.limited) this.limitHit(user, `(${r.used} > ${r.cap})`, now);
    else if (r.used < r.cap && l.limited) {
      l.limited = undefined;
      this.log(`${user} is back under Hyperliquid's request allowance (${r.used} of ${r.cap}): hedging resumes`);
    }
  }

  /** Read each trader's allowance (free): every few minutes, every minute while they are past it. */
  private async readLimits(open: Position[], now: number) {
    const ex = this.exchange;
    if (ex.network === "paper" || !ex.rateLimit) return;
    const users = [...new Map(open.map((p) => [p.user.toLowerCase(), p.user])).values()].filter((u) => {
      const l = this.limits.get(u.toLowerCase());
      return !l?.readAt || now - l.readAt >= (l.limited ? LIMITED_READ_MS : LIMIT_READ_MS);
    });
    for (let i = 0; i < users.length; i += 16) {
      await Promise.all(
        users.slice(i, i + 16).map((u) =>
          ex.rateLimit!(u).then(
            (r) => this.applyLimit(u, r, now),
            () => undefined,
          ),
        ),
      );
    }
  }

  /** New options wait while the trader's account is near or past its allowance: their hedge orders would be refused. */
  private async checkHeadroom(user: `0x${string}`) {
    const ex = this.exchange;
    const now = Date.now();
    const l = this.limitOf(user);
    if (ex.network !== "paper" && ex.rateLimit && (!l.readAt || now - l.readAt >= LIMITED_READ_MS)) {
      await ex.rateLimit(user).then(
        (r) => this.applyLimit(user, r, now),
        () => undefined, // an unread allowance does not stop an open
      );
    }
    const left = l.used !== undefined && l.cap !== undefined ? l.cap - l.used - l.sent : Number.POSITIVE_INFINITY;
    if (l.limited || left < OPEN_HEADROOM) {
      const used = l.used !== undefined ? `${l.used + l.sent} of the ${l.cap} actions` : "all the actions";
      throw Object.assign(
        new Error(`this Hyperliquid account has used ${used} it is allowed so far (one more per $1 traded); new options are paused until it has room for ${OPEN_HEADROOM} more, so their hedge is not refused`),
        { status: 429 },
      );
    }
  }

  /** Each trader's allowance as last read, the estimate since, and what the engine sent, for the admin page. */
  rateLimits() {
    return [...this.limits.entries()].map(([user, l]) => ({
      user,
      used: l.used !== undefined ? l.used + l.sent : null,
      cap: l.cap ?? null,
      cumVlm: l.cumVlm ?? null,
      readAt: l.readAt ?? null,
      limited: !!l.limited,
      limitedSince: l.limited?.since ?? null,
      sentByKind: { ...l.byKind },
    }));
  }
}
