import { keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import { TokenChain } from "../src/engine/token.js";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

/** A TokenChain whose chain is a script: which simulates fail, which sends throw, which receipts exist. */
function chain(opts: { outOfFuel?: string[]; sendThrowsAt?: number; nodeHasIt?: boolean; noReceipt?: number[]; reverted?: number[]; vaultEngine?: `0x${string}`; guard?: { vault: `0x${string}`; engine: `0x${string}` } } = {}) {
  const t = new TokenChain({ chainId: 99901, token: addr(1), vault: addr(2), fuel: addr(3), flywheel: addr(4) } as never, `0x${"11".repeat(32)}`, 1, "http://127.0.0.1:9");
  const log = { nonces: [] as number[], sent: [] as `0x${string}`[], targets: [] as `0x${string}`[] };
  const rawFor = (nonce: number) => `0x02${nonce.toString(16).padStart(8, "0")}` as `0x${string}`;
  const nonceOf = new Map<string, number>();
  (t as unknown as { reader: unknown }).reader = {
    getTransactionCount: async () => 7,
    // As viem does: the request is the contract call itself (address, abi, function, args), not a transaction.
    simulateContract: async ({ address, abi, functionName, args }: { address: `0x${string}`; abi: unknown; functionName: string; args: [string] }) => {
      log.targets.push(address);
      if (opts.outOfFuel?.includes(args[0])) throw new Error('The contract function "burnFuel" reverted. Error: NotEnoughFuel()');
      return { request: { address, abi, functionName, args } };
    },
    // The vault's engine is this wallet unless a guard stands in front of it.
    readContract: async ({ address, functionName }: { address: string; functionName: string }) => {
      if (address.toLowerCase() === addr(2).toLowerCase() && functionName === "engine") return opts.vaultEngine ?? addr(9);
      if (opts.guard && functionName === "vault") return opts.guard.vault;
      if (opts.guard && functionName === "engine") return opts.guard.engine;
      throw new Error("no such call");
    },
    waitForTransactionReceipt: async () => ({ status: "success" }),
    getTransaction: async () => {
      if (opts.nodeHasIt) return { hash: "0x" };
      throw new Error("Transaction could not be found");
    },
    getTransactionReceipt: async ({ hash }: { hash: string }) => {
      const n = nonceOf.get(hash)!;
      if (opts.noReceipt?.includes(n)) return null;
      return { status: opts.reverted?.includes(n) ? "reverted" : "success", logs: [] };
    },
  };
  (t as unknown as { writer: unknown }).writer = {
    account: { address: addr(9) },
    // A send without a nonce (premium, cover) gets the next one, as the node would.
    // A prepared transaction must carry the call's data: a request without it is what broke live sends.
    prepareTransactionRequest: async (r: { nonce?: number; to?: string; data?: string }) => {
      if (!r.to || !r.data || r.data.length < 10) throw new Error("Contract creation without any data provided");
      return { ...r, nonce: r.nonce ?? 100 + log.nonces.length };
    },
    signTransaction: async (r: { nonce: number }) => {
      const raw = rawFor(r.nonce);
      nonceOf.set(keccak256(raw), r.nonce);
      log.nonces.push(r.nonce);
      return raw;
    },
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: `0x${string}` }) => {
      const n = nonceOf.get(keccak256(serializedTransaction))!;
      if (n === opts.sendThrowsAt) throw new Error("request timed out");
      log.sent.push(keccak256(serializedTransaction));
    },
  };
  return { t, log };
}

const items = (users: string[]) => users.map((u, i) => ({ user: u as `0x${string}`, tokens: 1, positionId: `p${i}` }));

describe("burnFuelMany", () => {
  it("sends with consecutive nonces and returns each hash in order", async () => {
    const { t, log } = chain();
    const r = await t.burnFuelMany(items([addr(10), addr(11), addr(12)]));
    expect(log.nonces).toEqual([7, 8, 9]);
    expect(r.every((x) => x.hash && x.error === undefined)).toBe(true);
    expect(r.map((x) => x.hash)).toEqual(log.sent);
  });

  it("a trader out of fuel fails before sending and uses no nonce", async () => {
    const { t, log } = chain({ outOfFuel: [addr(11)] });
    const r = await t.burnFuelMany(items([addr(10), addr(11), addr(12)]));
    expect(log.nonces).toEqual([7, 8]);
    expect(String((r[1]!.error as Error).message)).toMatch(/NotEnoughFuel/);
    expect(r[0]!.hash).toBeDefined();
    expect(r[2]!.hash).toBeDefined();
  });

  it("a send that errors but reached the node keeps its hash (counted), and nothing after it is sent", async () => {
    const { t, log } = chain({ sendThrowsAt: 8, nodeHasIt: true });
    const r = await t.burnFuelMany(items([addr(10), addr(11), addr(12)]));
    expect(log.nonces).toEqual([7, 8]);
    expect((r[1]!.error as { sentHash?: string }).sentHash).toMatch(/^0x/);
    expect(String((r[2]!.error as Error).message)).toMatch(/not sent this tick/);
  });

  it("a send the node never got is a plain error: retried later, not counted", async () => {
    const { t } = chain({ sendThrowsAt: 8 });
    const r = await t.burnFuelMany(items([addr(10), addr(11)]));
    expect((r[1]!.error as { sentHash?: string }).sentHash).toBeUndefined();
    expect(String((r[1]!.error as Error).message)).toMatch(/not sent/);
  });

  it("premiums and covers go out the same way: one signed transaction, re-broadcast on error", async () => {
    let sends = 0;
    const { t } = chain();
    const w = (t as unknown as { writer: { sendRawTransaction: (x: unknown) => Promise<void> } }).writer;
    const orig = w.sendRawTransaction;
    w.sendRawTransaction = async (x) => {
      sends++;
      if (sends === 1) throw new Error("request timed out");
      return orig(x);
    };
    const r = await t.cover(addr(10), 5, "pos");
    expect(r.hash).toMatch(/^0x/);
    expect(sends).toBe(2); // the same bytes again, not a second cover
  });

  it("a cover goes to the vault, or through the cover guard when the Safe put one in front of it", async () => {
    const direct = chain();
    await direct.t.cover(addr(10), 5, "pos");
    expect(direct.log.targets.at(-1)).toBe(addr(2));

    const guarded = chain({ vaultEngine: addr(20), guard: { vault: addr(2), engine: addr(9) } });
    await guarded.t.cover(addr(10), 5, "pos");
    expect(guarded.log.targets.at(-1)).toBe(addr(20));

    // Some other address in the engine seat: refuse rather than send anything.
    const stranger = chain({ vaultEngine: addr(21), guard: { vault: addr(2), engine: addr(22) } });
    await expect(stranger.t.cover(addr(10), 5, "pos")).rejects.toThrow(/neither this wallet nor a cover guard/);
  });

  it("a missing receipt keeps the hash (counted, never burned twice); a revert does not", async () => {
    const { t } = chain({ noReceipt: [7], reverted: [8] });
    const r = await t.burnFuelMany(items([addr(10), addr(11), addr(12)]));
    expect((r[0]!.error as { sentHash?: string }).sentHash).toMatch(/^0x/);
    expect((r[1]!.error as { sentHash?: string }).sentHash).toBeUndefined();
    expect(String((r[1]!.error as Error).message)).toMatch(/reverted/);
    expect(r[2]!.hash).toBeDefined();
  });
});
