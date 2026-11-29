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
import { accrueFunding, applyFill, decide, equity, newPosition, note, targetHeld, type OpenRequest, type Position, type Rules, DEFAULT_RULES, marginNeeded, MIN_ORDER_USD } from "./position.js";
import { canonical, collect, type Anchorer } from "./anchor.js";
import type { AccountPosition, Exchange } from "./exchange.js";
import type { Store } from "./store.js";
import { volFor } from "./vol.js";
import type { TokenChain } from "./token.js";
import { fuelTokens, overshootUsd, premiumTokens } from "./tokenomics.js";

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
  rules?: Rules;
  log?: (line: string) => void;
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
  /** When a failed (non-empty-tank) fuel charge was last noted, per position, to keep the log quiet. */
  private fuelRetryNoted = new Map<string, number>();
  /** A fuel charge that failed for a reason other than an empty tank waits this long before it is tried again. */
  private fuelRetryAfter = new Map<string, number>();
  /** When a failed backstop update was last noted, per position. */
  private backstopNoted = new Map<string, number>();
  /** A backstop update that failed waits this long before it is tried again. */
  private backstopRetryAfter = new Map<string, number>();
  /** Backstops of closed options whose cancel failed: retried every tick until they are gone. */
  private staleStops = new Map<string, { user: `0x${string}`; coin: string; cloid: `0x${string}` }>();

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

  /** `precheck` runs on the sized position before anything is stored or traded. */
  async open(
    req: OpenRequest,
    precheck?: (pos: Position, mark: number) => Promise<void>,
    realizedMarkup?: number,
  ): Promise<Position> {
    const snap = await this.exchange.snapshot();
    const mark = snap.marks.get(req.coin);
    if (!mark) throw new Error(`${req.coin} has no live mark on ${this.exchange.network}`);
    const { vol, source } = await volFor(req.coin, req.days, Date.now(), realizedMarkup);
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
    await this.exchange.setLeverage(
      req.user,
      req.coin,
      req.margin === "cross",
      req.leverage,
      this.exchange.network === "paper" ? null : this.store.agentKey(req.user),
    );
    // Hard Floor: the premium moves from the trader's fuel to the staking pool before anything trades.
    const token = this.opts.token;
    if (token && pos.hardFloor) {
      const premium = premiumTokens(pos.budget, token.priceUsd);
      const tx = await token.payPremium(pos.user, premium, pos.id).catch((e: unknown) => {
        const h = sentHash(e);
        if (!h) throw e;
        return `${h}, receipt not seen yet`;
      });
      pos.premiumPaid = premium;
      note(pos, { t: now, kind: "note", text: `Hard Floor premium ${premium.toFixed(4)} $YTR to the staking pool (${tx})` });
    }
    if (pos.backstopOn && this.exchange.cancelStaleStops && this.exchange.network !== "paper") {
      // A stop an earlier option left on this coin would cut the new hedge at its old price.
      await this.exchange.cancelStaleStops(pos.user, pos.coin, this.store.agentKey(pos.user)).catch((e: unknown) => {
        note(pos, { t: now, kind: "error", text: `old stops on ${pos.coin} not cleared: ${msgOf(e)}` });
      });
    }
    this.store.addPosition(pos);
    await this.step(pos, mark, 0, now);
    await this.guardMargin(pos, mark, Date.now());
    await this.store.save();
    return pos;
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
        await this.retryCovers(Date.now());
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
        for (const [id, s] of this.staleStops) {
          await this.exchange
            .cancelStop(s.user, s.coin, s.cloid, this.store.agentKey(s.user))
            .then(() => this.staleStops.delete(id))
            .catch(() => undefined);
        }
      }
      if (this.exchange.network !== "paper" && now - this.lastReconcileAt >= RECONCILE_MS) {
        this.lastReconcileAt = now;
        await this.reconcile(open, now);
      }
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
      await this.exchange.addMargin(pos.user, pos.coin, short, pos.held > 0, this.store.agentKey(pos.user));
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
    const due = open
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
      if (Math.abs(target - pos.held) * mark >= MIN_ORDER_USD) {
        // A wick may have filled the stop between two ticks: check before sizing anything.
        if (pos.backstop && (await this.settleBackstop(pos, null, now))) return;
        await this.trade(pos, target - pos.held, mark, false, now, `shrink to ${target.toPrecision(4)}`);
      }
    } else if (d.kind === "resize") {
      // Hyperliquid rejects orders under $10. A smaller resize would fail, count as an error and
      // after five close the option, so hold until the gap is worth an order.
      if (Math.abs(d.target - pos.held) * mark >= MIN_ORDER_USD) {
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
        await ex
          .cancelStop(pos.user, pos.coin, b.cloid, this.store.agentKey(pos.user))
          .then(() => (pos.backstop = undefined))
          .catch(() => undefined);
      }
      return;
    }
    // Already past it: the engine's own floor is closing the option right now.
    if (pos.held > 0 ? px >= mark : px <= mark) return;
    const size = Math.abs(pos.held);
    if (b && b.size === size && Math.abs(b.px - px) / px < BACKSTOP_SLACK) return;
    try {
      const cloid = await ex.syncStop(pos.user, pos.coin, { existing: b?.cloid, isBuy: pos.held < 0, size, triggerPx: px }, this.store.agentKey(pos.user));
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
      await this.exchange.cancelStop(s.user, s.coin, s.cloid, this.store.agentKey(s.user)).catch(() => this.staleStops.set(pos.id, s));
    }
    pos.closeReason = reason;
    pos.closedAt = now;
    note(pos, { t: now, kind: "close", text: `closed (${reason}), result $${equity(pos, mark).toFixed(2)} on a $${pos.budget} budget` });
    this.log(`${pos.id} ${pos.coin} closed (${reason}) ${equity(pos, mark).toFixed(2)}`);
    await this.payCover(pos, mark, now);
  }

  /** Hard Floor: if a gap carried the loss past the budget, the staking pool pays the difference. */
  private async payCover(pos: Position, mark: number, now: number) {
    const token = this.opts.token;
    if (!token || !pos.hardFloor || pos.coverVoid || (pos.covered && !pos.coverOwed)) return;
    // Never past where the close began, and never more than the budget again.
    const result = Math.max(equity(pos, mark), pos.closeEquity ?? Number.NEGATIVE_INFINITY);
    const over = Math.min(overshootUsd(result, pos.budget), pos.budget);
    if (over <= 0) return;
    pos.coverTokens ??= over / token.priceUsd;
    const tokens = pos.coverTokens;
    try {
      const r = await token.cover(pos.user, tokens, pos.id).catch((e: unknown) => {
        const h = sentHash(e);
        if (!h) throw e;
        return `${h}, receipt not seen yet`;
      });
      const tx = typeof r === "string" ? r : r.hash;
      // What the pool really paid: its per-cover cap, or a cover guard's daily limit, can pay less.
      const paid = typeof r === "string" ? tokens : Math.min(tokens, r.paid ?? tokens);
      pos.covered = (pos.covered ?? 0) + paid;
      const usd = (paid / tokens) * over;
      if (paid < tokens * 0.999) {
        pos.coverTokens = tokens - paid;
        pos.coverOwed = true;
        pos.coverRetryAt = now + 3_600_000;
        note(pos, { t: now, kind: "note", text: `Hard Floor: pool paid back ${paid.toFixed(4)} of ${tokens.toFixed(4)} $YTR (its limit for now); the rest is asked again in an hour (${tx})` });
      } else {
        pos.coverOwed = undefined;
        pos.coverRetryAt = undefined;
        pos.coverTokens = 0;
        note(pos, { t: now, kind: "note", text: `Hard Floor: pool paid back $${usd.toFixed(2)} (${paid.toFixed(4)} $YTR) past the floor (${tx})` });
      }
    } catch (e) {
      if (!pos.coverOwed) note(pos, { t: now, kind: "error", text: `Hard Floor cover of $${over.toFixed(2)} failed, will retry: ${msgOf(e)}` });
      pos.coverOwed = true;
    }
  }

  /** Covers that failed to send are retried, at the price the position closed at. */
  private async retryCovers(now: number) {
    const owed = this.store.positions((p) => p.status === "closed" && p.coverOwed === true && (p.coverRetryAt ?? 0) <= now);
    for (const pos of owed) await this.payCover(pos, pos.lastMark, now);
    if (owed.length) await this.store.save();
  }

  /** The filled size, or null if the order failed. */
  private async trade(pos: Position, size: number, mark: number, reduceOnly: boolean, now: number, why: string): Promise<number | null> {
    try {
      const fill = await this.exchange.execute(
        { user: pos.user, coin: pos.coin, size, mark, reduceOnly },
        this.exchange.network === "paper" ? null : this.store.agentKey(pos.user),
      );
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
      if (!isTransport(e)) pos.errors += 1;
      note(pos, { t: now, kind: "error", text: `${why} failed: ${msgOf(e)}` });
      this.log(`${pos.id} ${why} failed (${pos.errors}): ${msgOf(e)}`);
      if (pos.errors >= MAX_ERRORS && !reduceOnly) await this.closeOut(pos, mark, "error", now);
      return null;
    }
  }
}
