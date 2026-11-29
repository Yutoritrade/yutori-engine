import { BASE, type Scenario } from "./sim.js";

const s = (name: string, what: string, over: Partial<Scenario>): Scenario => ({ ...BASE, name, what, ...over });

/** Every scenario runs on the same history and the same option opens. */
export const SCENARIOS: Scenario[] = [
  s("baseline", "5 s loop, 0.4 s orders, normal books", {}),
  s("slow", "15 s loop, 2 s orders (p99 ≈ 13 s)", { tickMs: 15_000, execMedianMs: 2_000 }),
  s("stalls", "engine frozen 2 min twice a day and 15 min once a week (slow chain receipts, restarts)", { stallsPerDay: 2, stallMs: 120_000, weeklyStallMs: 900_000 }),
  s("thin", "spread and impact ×5", { costMult: 5 }),
  s("jumps", "a 3–10% jump between two ticks every 3 days", { jumpsPerDay: 1 / 3, jumpMin: 0.03, jumpMax: 0.1 }),
  s("crash", "−12% in 90 s, half back in 20 min, once a week", { flashCrash: true }),
  s("cheap-vol", "options priced at 70% of the vol measured", { volMult: 0.7 }),
  s("small", "$10 budgets: Hyperliquid's $10 minimum order bites", { budget: 10 }),
  s("shrink-80", "shrink once at 80% loss instead of closing", { shrinkAt: [0.8] }),
  s("shrink-70-90", "shrink at 70% and again at 90%", { shrinkAt: [0.7, 0.9] }),
  s("shrink-50-80-93", "shrink at 50%, 80% and 93%", { shrinkAt: [0.5, 0.8, 0.93] }),
  s("worst", "slow + stalls + thin + jumps + crash at once", {
    tickMs: 15_000,
    execMedianMs: 2_000,
    stallsPerDay: 2,
    stallMs: 120_000,
    weeklyStallMs: 900_000,
    costMult: 5,
    jumpsPerDay: 1 / 3,
    jumpMin: 0.03,
    jumpMax: 0.1,
    flashCrash: true,
  }),
  s("worst-shrink", "worst, with shrinks at 70% and 90%", {
    tickMs: 15_000,
    execMedianMs: 2_000,
    stallsPerDay: 2,
    stallMs: 120_000,
    weeklyStallMs: 900_000,
    costMult: 5,
    jumpsPerDay: 1 / 3,
    jumpMin: 0.03,
    jumpMax: 0.1,
    flashCrash: true,
    shrinkAt: [0.7, 0.9],
  }),
];
