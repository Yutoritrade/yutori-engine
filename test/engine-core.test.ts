import { randomBytes } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { anchorData, batchHash, canonical, collect } from "../src/engine/anchor.js";
import { requestText, verifyRequest } from "../src/engine/auth.js";
import { builderRate, PaperExchange, roundPrice, roundSize } from "../src/engine/exchange.js";
import { applyFill, decide, equity, newPosition, type OpenRequest } from "../src/engine/position.js";
import { seal, unseal } from "../src/engine/store.js";
import { interpolate } from "../src/engine/vol.js";

const user = "0x000000000000000000000000000000000000dEaD" as const;
const req: OpenRequest = { user, symbol: "HYPE", coin: "HYPE", margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 7, budget: 100 };
const T0 = 1_800_000_000_000;

describe("decide", () => {
  it("buys the initial delta on a fresh position", () => {
    const p = newPosition("a", req, 40, 0.8, "realized", T0);
    const d = decide(p, 40, T0);
    expect(d.kind).toBe("resize");
    if (d.kind === "resize") expect(d.target / p.units).toBeCloseTo(0.52, 1);
  });

  it("holds inside the band", () => {
    const p = newPosition("a", req, 40, 0.8, "realized", T0);
    const d = decide(p, 40, T0);
    if (d.kind !== "resize") throw new Error("expected resize");
    applyFill(p, d.target, 40, 0);
    expect(decide(p, 40.01, T0 + 5000).kind).toBe("hold");
  });

  it("closes at the floor, a little before the budget is gone", () => {
    const p = newPosition("a", req, 40, 0.8, "realized", T0);
    applyFill(p, p.units * 0.5, 40, 0);
    // equity = held * (mark − 40); find the mark where it is −98 (inside the 3% buffer)
    const mark = 40 - 98 / p.held;
    expect(equity(p, mark)).toBeCloseTo(-98, 6);
    expect(decide(p, mark, T0 + 1000)).toEqual({ kind: "close", reason: "floor" });
  });

  it("closes at expiry", () => {
    const p = newPosition("a", req, 40, 0.8, "realized", T0);
    expect(decide(p, 40, p.expiry)).toEqual({ kind: "close", reason: "expiry" });
  });

  it("books fills and fees into equity", () => {
    const p = newPosition("a", req, 40, 0.8, "realized", T0);
    applyFill(p, 10, 40, 0.18);
    applyFill(p, -10, 41, 0.18);
    expect(p.held).toBe(0);
    expect(equity(p, 41)).toBeCloseTo(10 - 0.36, 9);
  });
});

describe("Hyperliquid rounding", () => {
  it("prices: 5 significant figures, 6 − szDecimals decimals", () => {
    expect(roundPrice(65.83217, 2)).toBe("65.832");
    expect(roundPrice(61542.7, 5)).toBe("61543");
    expect(roundPrice(0.104137, 0)).toBe("0.10414");
  });
  it("sizes round toward zero", () => {
    expect(roundSize(1.239, 2)).toBe(1.23);
    expect(roundSize(-1.239, 2)).toBe(-1.23);
    expect(roundSize(0.004, 2)).toBe(0);
  });
});

describe("agent key sealing", () => {
  it("round-trips and rejects a wrong secret", () => {
    const secret = randomBytes(32);
    const key = generatePrivateKey();
    const sealed = seal(secret, key);
    expect(sealed).not.toContain(key.slice(2, 12));
    expect(unseal(secret, sealed)).toBe(key);
    expect(() => unseal(randomBytes(32), sealed)).toThrow();
  });
});

describe("signed requests", () => {
  it("accepts the user's own signature and rejects a forger", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const forger = privateKeyToAccount(generatePrivateKey());
    const payload = { coin: "HYPE", side: "call" };
    const nonce = Date.now();
    const text = requestText("open", account.address, payload, nonce);
    const good = await account.signMessage({ message: text });
    const bad = await forger.signMessage({ message: text });
    const base = { user: account.address, payload, nonce };
    expect(await verifyRequest("open", { ...base, signature: good }, nonce)).toEqual({ ok: true });
    expect((await verifyRequest("open", { ...base, signature: bad }, nonce)).ok).toBe(false);
    expect((await verifyRequest("close", { ...base, signature: good }, nonce)).ok).toBe(false);
    expect((await verifyRequest("open", { ...base, signature: good }, nonce + 10 * 60_000)).ok).toBe(false);
  });
});

describe("implied vol interpolation", () => {
  it("is flat outside and between the listed points inside", () => {
    const now = T0;
    const pts = [
      { expiry: now + 7 * 86_400_000, iv: 0.8 },
      { expiry: now + 28 * 86_400_000, iv: 0.9 },
    ];
    expect(interpolate(pts, now + 86_400_000, now)).toBe(0.8);
    expect(interpolate(pts, now + 60 * 86_400_000, now)).toBe(0.9);
    const mid = interpolate(pts, now + 14 * 86_400_000, now)!;
    expect(mid).toBeGreaterThan(0.8);
    expect(mid).toBeLessThan(0.9);
  });
});

describe("builder fee", () => {
  it("formats the rate Hyperliquid's approval wants", () => {
    const b = (f: number) => builderRate({ address: user, feeTenthsBps: f });
    expect(b(50)).toBe("0.05%");
    expect(b(100)).toBe("0.1%");
    expect(b(5)).toBe("0.005%");
  });
  it("paper fills charge the builder fee on top of the taker fee", async () => {
    const plain = await new PaperExchange().execute({ user, coin: "ETH", size: 1, mark: 1000, reduceOnly: false });
    const tagged = await new PaperExchange({ address: user, feeTenthsBps: 50 }).execute({ user, coin: "ETH", size: 1, mark: 1000, reduceOnly: false });
    expect(tagged.fee - plain.fee).toBeCloseTo(tagged.price * 0.0005, 9);
  });
});

describe("Elysium anchoring", () => {
  it("collects only what is new, and hashes the same batch the same way", () => {
    const p = newPosition("a", req, 40, 0.8, "realized", T0);
    const first = collect([p], "paper", T0 + 1)!;
    expect(first.entries).toHaveLength(1);
    expect(collect([p], "paper", T0 + 2)).toBeNull();
    p.log.push({ t: T0 + 5, kind: "resize", text: "resize to 1" });
    const second = collect([p], "paper", T0 + 6)!;
    expect(second.entries.map((e) => e.text)).toEqual(["resize to 1"]);
    expect(batchHash(second)).toBe(batchHash(JSON.parse(canonical(second))));
    expect(batchHash(second)).not.toBe(batchHash(first));
  });

  it("puts the magic prefix and the 32-byte hash in the calldata", () => {
    const h = batchHash({ v: 1, network: "paper", createdAt: 1, entries: [] });
    const data = anchorData(h);
    expect(data.startsWith("0x79757431")).toBe(true);
    expect(data).toHaveLength(2 + 8 + 64);
  });
});
