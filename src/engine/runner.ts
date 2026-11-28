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
import { accrueFunding, applyFill, decide, equity, newPosition, note, type OpenRequest, type Position, type Rules, DEFAULT_RULES, marginNeeded, MIN_ORDER_USD } from "./position.js";
import { canonical, collect, type Anchorer } from "./anchor.js";
import type { Exchange } from "./exchange.js";
import type { Store } from "./store.js";
import { volFor } from "./vol.js";
import type { TokenChain } from "./token.js";
import { fuelTokens, overshootUsd, premiumTokens } from "./tokenomics.js";

export const MAX_ERRORS = 5;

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
        for (const pos of open) await this.closeOut(pos, snap.marks.get(pos.coin) ?? pos.lastMark, "manual", now);
        // The request file is consumed once nothing is left open.
        if (this.store.positions((p) => p.status === "open").length === 0) unlinkSync(this.opts.closeAllFile);
        await this.store.save();
        return;
      }
      if (this.exchange.network !== "paper" && now - this.lastReconcileAt >= RECONCILE_MS) {
        this.lastReconcileAt = now;
        await this.reconcile(open, now);
      }
      for (const pos of open) {
        if (pos.status !== "open") continue;
        const mark = snap.marks.get(pos.coin);
        if (!mark) {
          note(pos, { t: now, kind: "error", text: `${pos.coin} missing from the snapshot` });
          continue;
        }
        await this.step(pos, mark, snap.funding.get(pos.coin) ?? 0, now);
      }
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
    for (const pos of open) {
      const actual = await this.exchange.positionSize(pos.user, pos.coin).catch(() => null);
      if (actual === null) continue;
      // Hyperliquid closed the perp on its own (a liquidation): end the option rather than reopen it.
      if (pos.marginGuard && actual === 0 && Math.abs(pos.held) > 0) {
        note(pos, { t: now, kind: "error", text: "the perp is gone from the account (liquidated on Hyperliquid); closing the option" });
        this.log(`${pos.id} ${pos.coin} perp gone from the account; closing as liquidated`);
        bookOutside(pos, 0, pos.lastMark);
        await this.closeOut(pos, pos.lastMark, "liquidated", now);
        continue;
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
      await this.guardMargin(pos, pos.lastMark, now);
    }
  }

  /**
   * Keep an isolated position's margin at least the budget plus maintenance, so the floor
   * closes the option before Hyperliquid could liquidate its perp. Tops up from free USDC.
   */
  private async guardMargin(pos: Position, mark: number, now: number) {
    if (!pos.marginGuard || pos.status !== "open" || pos.held === 0 || this.exchange.network === "paper") return;
    try {
      const asset = (await this.exchange.assets()).get(pos.coin);
      const current = await this.exchange.isolatedMargin(pos.user, pos.coin);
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
    for (const pos of open) {
      if (pos.status !== "open") continue;
      const since = pos.fuelPaidUntil ?? pos.openedAt;
      const hours = Math.floor((now - since) / 3_600_000);
      if (hours < 1) continue;
      const tokens = fuelTokens(pos.units * pos.entryMark, hours, token.priceUsd);
      try {
        await token.burnFuel(pos.user, tokens, pos.id);
        pos.fuelPaidUntil = since + hours * 3_600_000;
        pos.fuelBurned = (pos.fuelBurned ?? 0) + tokens;
        note(pos, { t: now, kind: "note", text: `fuel: burned ${tokens.toFixed(4)} $YTR for ${hours}h` });
      } catch (e) {
        const msg = (e as Error).message.split("\n")[0] ?? "";
        if (sentHash(e)) {
          // It may have mined: count it, rather than burn the same hours twice.
          pos.fuelPaidUntil = since + hours * 3_600_000;
          pos.fuelBurned = (pos.fuelBurned ?? 0) + tokens;
          note(pos, { t: now, kind: "note", text: `fuel: ${msg}` });
        } else if (isOutOfFuel(e)) {
          note(pos, { t: now, kind: "error", text: `fuel ran out (${msg}); closing` });
          await this.closeOut(pos, pos.lastMark, "fuel", now);
        } else if (now - (this.fuelRetryNoted.get(pos.id) ?? 0) > 600_000) {
          // Not the trader's fault (RPC down, engine out of gas): keep the position, retry next tick.
          this.fuelRetryNoted.set(pos.id, now);
          note(pos, { t: now, kind: "error", text: `fuel charge failed, will retry: ${msg}` });
          this.log(`${pos.id} fuel charge failed, retrying: ${msg}`);
        }
      }
    }
  }

  private async step(pos: Position, mark: number, fundingRate: number, now: number) {
    accrueFunding(pos, mark, fundingRate, (now - pos.lastTick) / 3_600_000);
    pos.lastMark = mark;
    pos.lastTick = now;
    if (pos.closing) return this.closeOut(pos, mark, pos.closing, now);
    const d = decide(pos, mark, now, this.opts.rules ?? DEFAULT_RULES);
    if (d.kind === "close") return this.closeOut(pos, mark, d.reason, now);
    if (d.kind === "hold") return;
    // Hyperliquid rejects orders under $10. A smaller resize would fail, count as an error and
    // after five close the option, so hold until the gap is worth an order.
    if (Math.abs(d.target - pos.held) * mark < MIN_ORDER_USD) return;
    await this.trade(pos, d.target - pos.held, mark, false, now, `resize to ${d.target.toPrecision(4)}`);
  }

  private async closeOut(pos: Position, mark: number, reason: NonNullable<Position["closeReason"]>, now: number) {
    if (pos.status !== "open") return;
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
    pos.closeReason = reason;
    pos.closedAt = now;
    note(pos, { t: now, kind: "close", text: `closed (${reason}), result $${equity(pos, mark).toFixed(2)} on a $${pos.budget} budget` });
    this.log(`${pos.id} ${pos.coin} closed (${reason}) ${equity(pos, mark).toFixed(2)}`);
    await this.payCover(pos, mark, now);
  }

  /** Hard Floor: if a gap carried the loss past the budget, the staking pool pays the difference. */
  private async payCover(pos: Position, mark: number, now: number) {
    const token = this.opts.token;
    if (!token || !pos.hardFloor || pos.coverVoid || pos.covered) return;
    const over = overshootUsd(equity(pos, mark), pos.budget);
    if (over <= 0) return;
    const tokens = over / token.priceUsd;
    try {
      const tx = await token.cover(pos.user, tokens, pos.id).catch((e: unknown) => {
        const h = sentHash(e);
        if (!h) throw e;
        return `${h}, receipt not seen yet`;
      });
      pos.covered = tokens;
      pos.coverOwed = undefined;
      note(pos, { t: now, kind: "note", text: `Hard Floor: pool paid back $${over.toFixed(2)} (${tokens.toFixed(4)} $YTR) past the floor (${tx})` });
    } catch (e) {
      if (!pos.coverOwed) note(pos, { t: now, kind: "error", text: `Hard Floor cover of $${over.toFixed(2)} failed, will retry: ${(e as Error).message.split("\n")[0]}` });
      pos.coverOwed = true;
    }
  }

  /** Covers that failed to send are retried, at the price the position closed at. */
  private async retryCovers(now: number) {
    const owed = this.store.positions((p) => p.status === "closed" && p.coverOwed === true);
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
      pos.errors += 1;
      note(pos, { t: now, kind: "error", text: `${why} failed: ${(e as Error).message}` });
      this.log(`${pos.id} ${why} failed (${pos.errors}): ${(e as Error).message}`);
      if (pos.errors >= MAX_ERRORS && !reduceOnly) await this.closeOut(pos, mark, "error", now);
      return null;
    }
  }
}
