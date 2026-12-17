import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { buyback, type BuybackChain } from "../src/engine/buyback.js";

const SAFE = "0x00000000000000000000000000000000000000f7" as const;
const MOD = "0x00000000000000000000000000000000000000a1" as const;
const BURN = "0x00000000000000000000000000000000000000b1" as const;
const TOKEN = "0x00000000000000000000000000000000000000c1" as const;
const POOL = "0x00000000000000000000000000000000000000000000000000000000000000d1" as const;
const ME = "0x00000000000000000000000000000000000000e1" as const;
const U = (n: number) => BigInt(Math.round(n * 1e6)); // USDC micro
const H = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n; // HYPE wei

/** The three chains, with what is sent landing only when the test says so. */
function world() {
  const w = {
    safeUsdc: U(100),
    spotUsdc: 0n,
    spotHype: 0n,
    evm: H(0.1),
    ely: H(0.05),
    enabled: true,
    left: U(50),
    totalPulled: 0n,
    pending: [] as (() => void)[],
    receipts: new Map<string, "pending" | "ok" | "reverted">(),
    burnResult: null as null | { ok: boolean; burned: bigint; error?: string },
    hypePx: 25,
    perHype: 1000,
    fill: true,
    sent: [] as string[],
    burnedTotal: 0n,
    pools: new Map<string, bigint>(),
  };
  let n = 0;
  const tx = (k: string) => {
    const h = `0x${(++n).toString(16).padStart(64, "0")}` as const;
    w.sent.push(k);
    w.receipts.set(h, "ok");
    return h;
  };
  const chain: BuybackChain = {
    address: ME,
    module: async () => ({ safe: SAFE, keeper: ME, recipient: ME, enabled: w.enabled, left: w.left, totalPulled: w.totalPulled, dailyCap: U(50) }),
    burner: async () => ({ token: TOKEN, poolId: POOL, rounds: 0n, totalBurned: w.burnedTotal }),
    safeUsdc: async () => w.safeUsdc,
    spot: async () => ({ usdc: w.spotUsdc, hype: w.spotHype }),
    async pull(_m, usdc) {
      w.totalPulled += usdc;
      w.left -= usdc;
      w.pending.push(() => {
        w.safeUsdc -= usdc;
        w.spotUsdc += usdc;
      });
      return tx("pull");
    },
    async buyHype(usdc) {
      w.sent.push("buy");
      if (!w.fill) return;
      w.spotUsdc -= usdc;
      w.spotHype += (usdc * 10n ** 12n * 999n) / 1000n / BigInt(w.hypePx); // 0.1% fee, in HYPE
    },
    async hypeToEvm(wei) {
      w.sent.push("toEvm");
      w.spotHype -= wei;
      w.pending.push(() => (w.evm += wei));
    },
    evmBalance: async () => w.evm,
    async deposit(wei) {
      w.evm -= wei;
      w.pending.push(() => (w.ely += wei));
      return tx("deposit");
    },
    receipt: async (_on, h) => w.receipts.get(h) ?? "pending",
    elyBalance: async () => w.ely,
    tokensPerHype: async () => w.perHype,
    async burn(_b, wei, minOut) {
      w.ely -= wei;
      w.burnResult = { ok: true, burned: (wei * BigInt(w.perHype) * 99n) / 100n };
      w.burnedTotal += w.burnResult.burned;
      return tx(`burn:${minOut}`);
    },
    burned: async () => w.burnResult,
    async fund(pool, wei) {
      w.ely -= wei;
      w.pools.set(pool, (w.pools.get(pool) ?? 0n) + wei);
      return tx(`fund:${wei}`);
    },
  };
  const land = () => {
    for (const f of w.pending.splice(0)) f();
  };
  return { w, chain, land };
}

function make(
  chain: BuybackChain,
  t: { now: number },
  dueUsd: number | (() => number) = 30,
  file = join(mkdtempSync(join(tmpdir(), "bb-")), "b.json"),
  ref?: { pool: `0x${string}` | null; earnedWei: bigint },
) {
  const alerts: string[] = [];
  const b = buyback({ file, chain, dueUsd: async () => (typeof dueUsd === "function" ? dueUsd() : dueUsd), treasury: SAFE, now: () => t.now, alert: (s) => alerts.push(s), referrals: ref ? () => ref : undefined });
  return { b, alerts, file };
}

describe("automatic buy & burn", () => {
  it("one round end to end: pull, sell, to HyperEVM, bridge, burn; then nothing until tomorrow", async () => {
    const { w, chain, land } = world();
    const t = { now: 1_800_000_000_000 };
    const { b } = make(chain, t);
    await b.tick(); // not set up: nothing
    expect(w.sent).toEqual([]);
    await b.setContracts(MOD, BURN, TOKEN, POOL);

    await b.tick(); // round 1: pulls the $30 due
    expect(w.sent).toEqual(["pull"]);
    await b.tick(); // not arrived yet: waits
    expect(w.sent).toEqual(["pull"]);
    land();
    await b.tick(); // arrived → sell stage
    await b.tick(); // buys HYPE
    expect(w.sent.at(-1)).toBe("buy");
    await b.tick(); // filled → toEvm stage
    await b.tick(); // sends to HyperEVM
    expect(w.sent.at(-1)).toBe("toEvm");
    expect(await b.burnTick()).toBe(false); // not at the burn yet
    land();
    await b.tick(); // arrived → bridge stage
    await b.tick(); // deposits
    expect(w.sent.at(-1)).toBe("deposit");
    expect(w.evm).toBe(H(0.1)); // the gas reserve stays on HyperEVM
    land();
    await b.tick(); // arrived on Elysium → burn stage
    await b.tick(); // the burn is the lock's, never the timer's
    expect(w.sent.at(-1)).toBe("deposit");
    expect(await b.burnTick()).toBe(true);
    expect(w.sent.at(-1)).toMatch(/^burn:/);
    expect(await b.burnTick()).toBe(false); // mined: round done
    expect(w.ely).toBe(H(0.05)); // the gas reserve stays on Elysium

    const rep = await b.report();
    expect(rep.rounds[0]).toMatchObject({ id: 1, stage: "done", usdc: U(30).toString(), stuck: null });
    // 30 USDC → 1.1988 HYPE at $25 less 0.1%; minOut is 95% of the pool price.
    const hype = BigInt(rep.rounds[0]!.burnWei!);
    expect(Number(hype) / 1e18).toBeCloseTo(1.1988, 3);
    expect(w.sent.find((s) => s.startsWith("burn:"))).toBe(`burn:${BigInt(Math.floor(1000 * (Number(hype) / 1e18) * 0.95 * 1e6)) * 10n ** 12n}`);

    // Fees grow, but the next round waits for its day.
    const n = w.sent.length;
    t.now += 3_600_000;
    await b.tick();
    expect(w.sent.length).toBe(n);
  });

  it("pulls only what is due: fees less what was pulled, within the day's cap and what the Safe holds", async () => {
    const { w, chain, land } = world();
    const t = { now: 1_800_000_000_000 };
    w.left = U(20);
    const { b } = make(chain, t, 30);
    await b.setContracts(MOD, BURN, TOKEN, POOL);
    await b.tick();
    expect(w.totalPulled).toBe(U(20)); // the cap
    land();
    expect((await b.report()).dueUsdc).toBe(U(10).toString());
  });

  it("under $11 due: no round, looked at again in an hour", async () => {
    const { w, chain } = world();
    const t = { now: 1_800_000_000_000 };
    const { b } = make(chain, t, 10.5);
    await b.setContracts(MOD, BURN, TOKEN, POOL);
    await b.tick();
    expect(w.sent).toEqual([]);
    expect((await b.report()).rounds).toEqual([]);
  });

  it("a module the Safe has not enabled: an alert, no round", async () => {
    const { w, chain } = world();
    const t = { now: 1_800_000_000_000 };
    w.enabled = false;
    const { b, alerts } = make(chain, t);
    await b.setContracts(MOD, BURN, TOKEN, POOL);
    await b.tick();
    expect(w.sent).toEqual([]);
    expect(alerts[0]).toMatch(/not enabled/);
  });

  it("a step that never arrives stops the round with an alert; retry waits again and sends nothing twice", async () => {
    const { w, chain, land } = world();
    const t = { now: 1_800_000_000_000 };
    const { b, alerts } = make(chain, t);
    await b.setContracts(MOD, BURN, TOKEN, POOL);
    await b.tick();
    t.now += 16 * 60_000;
    await b.tick();
    expect(alerts.at(-1)).toMatch(/did not reach/);
    await b.tick(); // stopped: nothing more
    expect(w.sent).toEqual(["pull"]);
    b.retry();
    land();
    await b.tick();
    expect((await b.report()).rounds[0]!.stage).toBe("sell");
    expect(w.sent).toEqual(["pull"]);
  });

  it("an IOC that does not fill is tried three times, then stops", async () => {
    const { w, chain, land } = world();
    const t = { now: 1_800_000_000_000 };
    w.fill = false;
    const { b, alerts } = make(chain, t);
    await b.setContracts(MOD, BURN, TOKEN, POOL);
    await b.tick();
    land();
    for (let i = 0; i < 8; i++) await b.tick();
    expect(w.sent.filter((s) => s === "buy").length).toBe(3);
    expect(alerts.at(-1)).toMatch(/did not fill/);
  });

  it("a restart mid-round goes on from the saved step", async () => {
    const { w, chain, land } = world();
    const t = { now: 1_800_000_000_000 };
    const { b, file } = make(chain, t);
    await b.setContracts(MOD, BURN, TOKEN, POOL);
    await b.tick();
    const again = make(chain, t, 30, file).b;
    land();
    await again.tick();
    await again.tick();
    expect(w.sent).toEqual(["pull", "buy"]);
  });

  it("a burn the pool would pay too little for stops for the admin; a burn still pending is never sent twice", async () => {
    const { w, chain, land } = world();
    const t = { now: 1_800_000_000_000 };
    const { b, alerts } = make(chain, t);
    await b.setContracts(MOD, BURN, TOKEN, POOL);
    for (let i = 0; i < 12; i++) {
      await b.tick();
      land();
    }
    expect((await b.report()).rounds[0]!.stage).toBe("burn");
    // pending: one send, then waits
    const real = chain.burned;
    chain.burned = async () => null;
    await b.burnTick();
    await b.burnTick();
    expect(w.sent.filter((s) => s.startsWith("burn")).length).toBe(1);
    // it reverted on price: stopped, HYPE kept
    chain.burned = async () => ({ ok: false, burned: 0n, error: "TooLittle(1)" });
    await b.burnTick();
    expect(alerts.at(-1)).toMatch(/95%/);
    expect(await b.burnTick()).toBe(false);
    b.retry();
    chain.burned = real;
    expect(await b.burnTick()).toBe(true);
    await b.burnTick();
    expect((await b.report()).rounds[0]!.stage).toBe("done");
  });

  it("the admin's contracts are checked: the treasury's module with this wallet, the token's pool", async () => {
    const { chain } = world();
    const t = { now: 1_800_000_000_000 };
    const { b } = make(chain, t);
    await expect(b.setContracts(MOD, BURN, TOKEN, "0x00000000000000000000000000000000000000000000000000000000000000ff")).rejects.toThrow(/pool/);
    const other = { ...chain, module: async () => ({ ...(await chain.module(MOD)), keeper: SAFE }) };
    await expect(make(other, t).b.setContracts(MOD, BURN, TOKEN, POOL)).rejects.toThrow(/buyback wallet/);
    expect(await b.setContracts(MOD, BURN, TOKEN, POOL)).toMatchObject({ module: MOD, burner: BURN, enabled: true });
  });

  /** Runs a round to its end: the timer's passes, the lock's passes, and arrivals. */
  async function round(b: ReturnType<typeof make>["b"], land: () => void) {
    for (let i = 0; i < 12; i++) {
      await b.tick();
      land();
    }
    for (let i = 0; i < 6; i++) await b.burnTick();
  }

  it("the inviters' part of the fees goes to the referral pool first; only the rest is burned", async () => {
    const { w, chain, land } = world();
    const t = { now: 1_800_000_000_000 };
    const POOL_R = "0x00000000000000000000000000000000000000aa" as const;
    const { b } = make(chain, t, 30, undefined, { pool: POOL_R, earnedWei: H(0.3) });
    await b.setContracts(MOD, BURN, TOKEN, POOL);
    await round(b, land);
    const r = (await b.report()).rounds[0]!;
    expect(r.stage).toBe("done");
    expect(w.pools.get(POOL_R)).toBe(H(0.3));
    expect(BigInt(r.burnAmtWei!)).toBe(BigInt(r.burnWei!) - H(0.3));
    const fundAt = w.sent.findIndex((x) => x.startsWith("fund:"));
    expect(fundAt).toBeLessThan(w.sent.findIndex((x) => x.startsWith("burn:"))); // pool first
    expect((await b.report()).referral).toMatchObject({ fundedWei: H(0.3).toString(), heldWei: "0", owedWei: "0" });
    expect(w.ely).toBe(H(0.05)); // the gas reserve untouched
  });

  it("no referral pool yet: the inviters' part waits in the wallet (never burned) and goes in once there is one", async () => {
    const { w, chain, land } = world();
    const t = { now: 1_800_000_000_000 };
    const ref = { pool: null as `0x${string}` | null, earnedWei: H(0.3) };
    let fees = 30;
    const { b } = make(chain, t, () => fees, undefined, ref);
    await b.setContracts(MOD, BURN, TOKEN, POOL);
    await round(b, land);
    expect(w.sent.some((x) => x.startsWith("fund:"))).toBe(false);
    expect((await b.report()).referral).toMatchObject({ heldWei: H(0.3).toString(), owedWei: "0" });
    expect(w.ely).toBe(H(0.05) + H(0.3)); // held on Elysium
    // A pool is set, inviters earned more, a day passes: held + new part go in.
    const POOL_R = "0x00000000000000000000000000000000000000ab" as const;
    ref.pool = POOL_R;
    ref.earnedWei = H(0.4);
    fees = 50;
    w.left = U(50);
    t.now += 86_400_000;
    await round(b, land);
    expect(w.pools.get(POOL_R)).toBe(H(0.4));
    expect((await b.report()).referral).toMatchObject({ fundedWei: H(0.4).toString(), heldWei: "0", owedWei: "0" });
  });

  it("inviters owed more than a round brings: all of it goes to the pool, nothing burned, the rest next time", async () => {
    const { w, chain, land } = world();
    const t = { now: 1_800_000_000_000 };
    const POOL_R = "0x00000000000000000000000000000000000000ac" as const;
    const { b } = make(chain, t, 30, undefined, { pool: POOL_R, earnedWei: H(5) });
    await b.setContracts(MOD, BURN, TOKEN, POOL);
    await round(b, land);
    const rep = await b.report();
    expect(rep.rounds[0]).toMatchObject({ stage: "done", burnAmtWei: "0", burned: "0" });
    expect(w.sent.some((x) => x.startsWith("burn:"))).toBe(false);
    expect(w.pools.get(POOL_R)).toBe(BigInt(rep.rounds[0]!.burnWei!));
    expect(BigInt(rep.referral.owedWei!)).toBe(H(5) - BigInt(rep.rounds[0]!.burnWei!));
  });
});
