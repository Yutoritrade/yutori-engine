// How $YTR is wired into the engine. Pure rules, no I/O (tested in
// test/tokenomics.test.ts); token.ts does the on-chain side.
//
//   Fuel       every position burns fuel while the engine runs it:
//              0.02% of the option's full notional per day, paid in $YTR.
//   Hard Floor a premium of 2% of the budget, in $YTR, goes to the staking
//              pool; if a gap carries the loss past the floor, the pool pays
//              the overshoot back.
//   Tiers      staked $YTR (valued in USD) lowers the cushion the engine adds
//              to realized volatility and raises the size limit. Every market
//              (stocks and commodities too) is open to every tier.

export const FUEL_RATE_PER_DAY = 0.0002;
export const HARD_FLOOR_RATE = 0.02;

export interface Tier {
  name: "open" | "staker" | "core";
  minStakeUsd: number;
  /** Cushion over realized vol (Derive implied vol is used as it is). */
  realizedMarkup: number;
  /** May trade stocks, indices and commodities. */
  allMarkets: boolean;
  /** Multiplies the engine's per-position budget cap. */
  budgetMultiplier: number;
}

export const TIERS: readonly Tier[] = [
  { name: "open", minStakeUsd: 0, realizedMarkup: 1.25, allMarkets: true, budgetMultiplier: 1 },
  { name: "staker", minStakeUsd: 10, realizedMarkup: 1.15, allMarkets: true, budgetMultiplier: 2 },
  { name: "core", minStakeUsd: 100, realizedMarkup: 1.1, allMarkets: true, budgetMultiplier: 5 },
];

/** With the token switched off, everyone gets the same terms the engine had before it. */
export const NO_TOKEN_TIER: Tier = { name: "open", minStakeUsd: 0, realizedMarkup: 1.25, allMarkets: true, budgetMultiplier: 1 };

export function tierFor(stakeUsd: number): Tier {
  let best = TIERS[0]!;
  for (const t of TIERS) if (stakeUsd >= t.minStakeUsd) best = t;
  return best;
}

/** Fuel for running `notionalUsd` of option for `hours`, in tokens at `priceUsd`. */
export function fuelTokens(notionalUsd: number, hours: number, priceUsd: number): number {
  if (priceUsd <= 0) throw new Error("token price must be positive");
  return (notionalUsd * FUEL_RATE_PER_DAY * (hours / 24)) / priceUsd;
}

/**
 * Hard Floor covers options up to this many times their budget in size. The premium is a share of
 * the budget, so a much larger position would put more on the stakers than it pays them.
 */
export { MAX_SIZE_X as HARD_FLOOR_MAX_SIZE } from "./position.js";

/** Hard Floor premium for a budget, in tokens. */
export function premiumTokens(budgetUsd: number, priceUsd: number): number {
  if (priceUsd <= 0) throw new Error("token price must be positive");
  return (budgetUsd * HARD_FLOOR_RATE) / priceUsd;
}

/** How much past the floor a closed position lost, in USD (0 if it held). */
export function overshootUsd(resultUsd: number, budgetUsd: number): number {
  return Math.max(0, -resultUsd - budgetUsd);
}
