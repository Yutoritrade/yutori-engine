import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { onchainStats, type OnchainTotals } from "../src/engine/onchainStats.js";

const saved: OnchainTotals = { options: 128, open: 3, traders: ["0xabc"], volumeUsd: 9000, volume24hUsd: 0, budgetsUsd: 600, feesUsd: 4.5, ends: { settled: 120 }, bySymbol: { HYPE: 5000 }, recent: [], at: 1 };
// An RPC that refuses everything, as a rate-limited one does right after a restart.
const refusing = new Proxy({}, { get: () => () => Promise.reject(new Error("429 Too Many Requests")) }) as unknown as PublicClient;

describe("on-chain stats after a restart", () => {
  it("serves the totals kept on disk while the chain refuses reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stats-"));
    writeFileSync(join(dir, "onchain-stats-mainnet-totals.json"), JSON.stringify(saved));
    const s = onchainStats({ books: [{ address: "0x0000000000000000000000000000000000000001" }], client: refusing, logsClient: refusing, file: join(dir, "onchain-stats-mainnet.json"), log: () => undefined });
    const t = await s.get();
    expect(t?.options).toBe(128);
    expect(t?.open).toBe(3);
  });

  it("answers null, not an error, with nothing kept and the chain refusing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stats-"));
    const s = onchainStats({ books: [{ address: "0x0000000000000000000000000000000000000001" }], client: refusing, logsClient: refusing, file: join(dir, "onchain-stats-mainnet.json"), log: () => undefined });
    expect(await s.get()).toBeNull();
  });
});
