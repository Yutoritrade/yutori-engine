import { encodeAbiParameters, encodeEventTopics, keccak256, parseAbi } from "viem";
import { describe, expect, it } from "vitest";
import { refFor, TokenChain } from "../src/engine/token.js";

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
  // The short, retry-free reads made inside the lock go to the same script.
  (t as unknown as { quick: unknown }).quick = (t as unknown as { reader: unknown }).reader;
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
    const { t } = chain({ vaultEngine: addr(20), guard: { vault: addr(2), engine: addr(9) } });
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

  it("a cover goes only through the cover guard (it pays only traders whose premium bought one)", async () => {
    const direct = chain();
    await expect(direct.t.cover(addr(10), 5, "pos")).rejects.toThrow(/put the cover guard in front/);
    expect(direct.log.targets).toEqual([]);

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

describe("the guard's queue and transactions in flight", () => {
  const GUARD = addr(20);
  const EVENTS = parseAbi([
    "event CoverQueued(uint256 indexed id, address indexed to, uint256 amount, bytes32 indexed ref, uint256 readyAt)",
    "event CoverPaid(uint256 indexed id, address indexed to, uint256 paid, bytes32 indexed ref)",
  ]);
  const queuedLog = (id: bigint, amount: bigint, readyAt: bigint) => ({
    address: GUARD,
    topics: encodeEventTopics({ abi: EVENTS, eventName: "CoverQueued", args: { id, to: addr(10), ref: refFor("pos") } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [amount, readyAt]),
    transactionHash: "0xaa" as `0x${string}`,
  });

  it("a cover behind a queueing guard comes back queued (id, amount, when it can be paid), not paid", async () => {
    const { t } = chain({ vaultEngine: GUARD, guard: { vault: addr(2), engine: addr(9) } });
    const q = (t as unknown as { quick: { getTransactionReceipt: unknown } }).quick;
    q.getTransactionReceipt = async () => ({ status: "success", logs: [queuedLog(3n, 5n * 10n ** 18n, 1_900_000_000n)] });
    const r = await t.cover(addr(10), 5, "pos");
    expect(r.paid).toBeUndefined();
    expect(r.queued).toEqual([{ id: "3", amount: 5, readyAt: 1_900_000_000_000 }]);
  });

  it("execute reports what the guard paid out", async () => {
    const { t } = chain({ vaultEngine: GUARD, guard: { vault: addr(2), engine: addr(9) } });
    const q = (t as unknown as { quick: { getTransactionReceipt: unknown } }).quick;
    q.getTransactionReceipt = async () => ({
      status: "success",
      logs: [{ address: GUARD, topics: encodeEventTopics({ abi: EVENTS, eventName: "CoverPaid", args: { id: 3n, to: addr(10), ref: refFor("pos") } }), data: encodeAbiParameters([{ type: "uint256" }], [2n * 10n ** 18n]), transactionHash: "0xbb" }],
    });
    const r = await t.executeCover("3");
    expect(r.paid).toBe(2);
    expect(r.dropped).toBe(false);
  });

  it("not found is dropped only once its nonce went to another transaction; a free nonce may still mine", async () => {
    const { t } = chain(); // the node's latest nonce is 7
    const q = (t as unknown as { quick: { getTransactionReceipt: unknown } }).quick;
    q.getTransactionReceipt = async () => {
      throw new Error("Transaction receipt could not be found");
    };
    expect(await t.txState("0x01", 7)).toBe("unknown"); // nonce 7 not used yet
    expect(await t.txState("0x01", 5)).toBe("dropped"); // nonce 5 used, and not by it
    expect(await t.txState("0x01")).toBe("dropped"); // no nonce kept: callers wait their 5 minutes
  });

  it("a cover that mined unseen is read from its receipt: the guard it went to, what it queued, its block", async () => {
    const { t } = chain();
    const q = (t as unknown as { quick: { getTransactionReceipt: unknown } }).quick;
    q.getTransactionReceipt = async () => ({ status: "success", to: GUARD, blockNumber: 42n, logs: [queuedLog(3n, 5n * 10n ** 18n, 1_900_000_000n)] });
    const r = await t.coverResult("0x01");
    expect(r).toMatchObject({ guard: GUARD, block: 42n, queued: [{ id: "3", amount: 5, readyAt: 1_900_000_000_000 }] });
  });

  it("after a cover, what the guard counts is read at a block that has it, never from a node behind it", async () => {
    const { t } = chain();
    const q = (t as unknown as { quick: Record<string, unknown> }).quick;
    const at: (bigint | undefined)[] = [];
    q.getBlockNumber = async () => 10n;
    q.readContract = async ({ functionName, blockNumber }: { functionName: string; blockNumber?: bigint }) => {
      if (functionName === "policyOf") return [addr(10), 5n * 10n ** 18n];
      if (functionName === "engine") return GUARD;
      at.push(blockNumber);
      return 2n * 10n ** 18n;
    };
    await expect(t.coverState("pos", 11n)).rejects.toThrow(/before the cover's block/);
    expect(await t.coverState("pos", 9n)).toMatchObject({ max: 5, covered: 2, guard: GUARD });
    expect(at).toEqual([10n]);
  });
});

describe("sends inside the lock", () => {
  it("are simulated, prepared and sent through the short client, and never start past their deadline", async () => {
    const { t, log } = chain();
    const r = t as unknown as { reader: Record<string, (x: unknown) => unknown>; quick: unknown; writer: Record<string, (x: unknown) => unknown> };
    const used: string[] = [];
    const reader = r.reader;
    r.quick = {
      ...reader,
      simulateContract: async (x: unknown) => (used.push("simulate"), reader.simulateContract!(x)),
      prepareTransactionRequest: async (x: unknown) => (used.push("prepare"), r.writer.prepareTransactionRequest!(x)),
      sendRawTransaction: async (x: unknown) => (used.push("send"), r.writer.sendRawTransaction!(x)),
    };
    r.reader = {
      ...reader,
      simulateContract: async () => {
        throw new Error("the slow client was used");
      },
    };
    await t.releaseFuel("pos", 5_000);
    expect(used).toEqual(["simulate", "prepare", "send"]);
    expect(log.sent).toHaveLength(1);
    // Its pass ran out (here: before it began): nothing goes out, and it is a plain error, safe to retry.
    const err = (await t.releaseFuel("pos", -1).then(
      () => ({ message: "sent" }),
      (e: unknown) => e,
    )) as { message: string; sentHash?: string };
    expect(err).toMatchObject({ message: expect.stringMatching(/out of time/) });
    expect(err.sentHash).toBeUndefined();
    expect(log.sent).toHaveLength(1);
  });
});
