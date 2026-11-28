// A synthetic option position and the one pure decision the engine makes for
// it each tick. Everything here is deterministic and has no I/O, so it is
// tested directly (test/engine-core.test.ts).

import { delta, price, YEAR_MS, type Side } from "../math.js";

export type Status = "open" | "closed";
export type CloseReason = "expiry" | "floor" | "manual" | "error" | "fuel" | "liquidated";

export interface LogEntry {
  t: number;
  kind: "open" | "resize" | "close" | "error" | "note";
  text: string;
}

export type MarginMode = "cross" | "isolated";

export interface Position {
  id: string;
  user: `0x${string}`;
  symbol: string; // what the site shows: NVDA
  coin: string; // Hyperliquid coin id: xyz:NVDA
  margin: MarginMode;
  leverage: number;
  side: Side;
  strike: number;
  units: number; // option size in coin units (q)
  vol: number; // annualized vol it was priced at
  volSource: "derive" | "realized";
  budget: number; // USD, the most the user can lose
  openedAt: number;
  expiry: number;
  entryMark: number;
  held: number; // signed perp size held now, in coin units
  cash: number; // cash flow from fills, net of fees (USD)
  fees: number;
  funding: number; // estimated funding paid (USD, positive = paid)
  lastMark: number;
  lastTick: number;
  errors: number; // consecutive failed actions
  status: Status;
  closeReason?: CloseReason;
  closedAt?: number;
  log: LogEntry[];
  /** Time of the last log entry already put on Elysium. */
  anchoredUntil?: number;
  /** $YTR: fuel charged up to this time, in tokens so far; Hard Floor premium and cover. */
  fuelPaidUntil?: number;
  fuelBurned?: number;
  hardFloor?: boolean;
  premiumPaid?: number;
  covered?: number; // tokens paid back by the pool
  tier?: string;
  /** yutori's builder fee paid on this position's orders, USD. */
  protocolFees?: number;
  /** Isolated margin is kept above the budget so Hyperliquid cannot liquidate before the floor. */
  marginGuard?: boolean;
  /** A close that has started and not finished yet: every tick retries it, nothing resizes. */
  closing?: CloseReason;
  /** Hard Floor cover is off: the account added size beyond what the option can hold. */
  coverVoid?: boolean;
  /** A cover that failed to send, retried by the runner. */
  coverOwed?: boolean;
}

/**
 * Margin an option needs so Hyperliquid cannot liquidate its perp before the floor: the whole
 * budget with a 5% cushion, plus the maintenance margin on the full option size (half the
 * initial margin at the coin's maximum leverage).
 */
export function marginNeeded(budget: number, notional: number, maxLeverage: number): number {
  return budget * 1.05 + notional / (2 * maxLeverage);
}

export interface Rules {
  /** Resize when |target − held| exceeds this share of the option size. */
  band: number;
  /** Close a little before the loss reaches the budget, to leave room for slippage. */
  floorBuffer: number;
}

export const DEFAULT_RULES: Rules = { band: 0.05, floorBuffer: 0.03 };

/** Hyperliquid refuses orders worth less than this (USD). */
export const MIN_ORDER_USD = 10;

/** Mark-to-market result of the replica, after fees and funding. */
export const equity = (p: Position, mark: number) => p.cash + p.held * mark - p.funding;

export type Decision =
  | { kind: "hold" }
  | { kind: "resize"; target: number }
  | { kind: "close"; reason: CloseReason };

export function targetHeld(p: Position, mark: number, now: number): number {
  const t = Math.max(0, (p.expiry - now) / YEAR_MS);
  return p.units * delta(p.side, mark, p.strike, t, p.vol);
}

export function decide(p: Position, mark: number, now: number, rules: Rules = DEFAULT_RULES): Decision {
  if (p.status !== "open") return { kind: "hold" };
  if (now >= p.expiry) return { kind: "close", reason: "expiry" };
  if (equity(p, mark) <= -p.budget * (1 - rules.floorBuffer)) return { kind: "close", reason: "floor" };
  const target = targetHeld(p, mark, now);
  if (Math.abs(target - p.held) > rules.band * p.units) return { kind: "resize", target };
  return { kind: "hold" };
}

/** Book a fill: `size` signed (buy > 0), at `px`, paying `fee` in USD. */
export function applyFill(p: Position, size: number, px: number, fee: number) {
  p.cash -= size * px + fee;
  p.fees += fee;
  p.held += size;
}

/** Funding over `hours` at an hourly `rate`: longs pay when the rate is positive. */
export function accrueFunding(p: Position, mark: number, rate: number, hours: number) {
  p.funding += p.held * mark * rate * hours;
}

export interface OpenRequest {
  user: `0x${string}`;
  symbol: string;
  coin: string;
  margin: MarginMode;
  leverage: number;
  side: Side;
  moneyness: number;
  days: number;
  budget: number;
  hardFloor?: boolean;
  tier?: string;
}

/** Size an option so its premium at `vol` equals the budget. */
export function sizeOption(req: OpenRequest, mark: number, vol: number) {
  const strike = mark * req.moneyness;
  const premium = price(req.side, mark, strike, req.days / 365, vol);
  const units = req.budget / premium;
  // A far out-of-the-money option can be worth almost nothing: its size would be absurd.
  if (!Number.isFinite(units) || premium < mark * 1e-5) throw new Error("this strike is worth almost nothing at this length; pick one closer to the price");
  return { strike, units, premium };
}

export function newPosition(
  id: string,
  req: OpenRequest,
  mark: number,
  vol: number,
  volSource: Position["volSource"],
  now: number,
): Position {
  const { strike, units } = sizeOption(req, mark, vol);
  return {
    id,
    user: req.user,
    symbol: req.symbol,
    coin: req.coin,
    margin: req.margin,
    leverage: req.leverage,
    side: req.side,
    strike,
    units,
    vol,
    volSource,
    budget: req.budget,
    openedAt: now,
    expiry: now + req.days * 86_400_000,
    entryMark: mark,
    held: 0,
    cash: 0,
    fees: 0,
    funding: 0,
    lastMark: mark,
    lastTick: now,
    hardFloor: req.hardFloor ?? false,
    tier: req.tier,
    fuelPaidUntil: now,
    fuelBurned: 0,
    protocolFees: 0,
    errors: 0,
    status: "open",
    log: [
      {
        t: now,
        kind: "open",
        text: `${req.side} ${req.symbol} (${req.margin} ${req.leverage}×) strike ${strike.toPrecision(6)} for ${req.days}d, budget $${req.budget}, ${units.toPrecision(4)} units at vol ${(vol * 100).toFixed(1)}% (${volSource})`,
      },
    ],
  };
}

/** Keep the decision log bounded. */
export function note(p: Position, entry: LogEntry, max = 200) {
  p.log.push(entry);
  if (p.log.length > max) p.log.splice(0, p.log.length - max);
}
