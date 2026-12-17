import { createPublicClient, parseAbi, type Transport } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { drpcKey, rpcHttp, rpcReport, rpcRoutes, rpcTrouble } from "../src/engine/rpc.js";

type Reply = { status?: number; result?: unknown; error?: { code: number; message: string; data?: unknown }; down?: boolean };
/** Nodes by host: each request is answered by its script. */
function net(script: Record<string, (method: string, n: number) => Reply>) {
  const asked: string[] = [];
  const count: Record<string, number> = {};
  vi.stubGlobal("fetch", async (input: string | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.url;
    const host = new URL(url).hostname;
    const { method, id } = JSON.parse(String(init?.body ?? (await (input as Request).text()))) as { method: string; id: number };
    asked.push(`${host} ${method}`);
    const r = script[host]!(method, (count[host] = (count[host] ?? 0) + 1));
    if (r.down) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, ...(r.error ? { error: r.error } : { result: r.result }) }), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return asked;
}
const client = (transport: Transport) => createPublicClient({ transport });
const one = { timeout: 5_000, retryCount: 0 };
let seq = 0;
/** Fresh addresses: what a node may be asked is kept for the life of the process. */
const hosts = (n: number) => Array.from({ length: n }, () => `node${++seq}.test`);
const list = (hs: string[]) => hs.map((h) => `https://${h}/secret-key`).join(",");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the engine's RPC list", () => {
  it("asks its home; one over its limit, failing or unreachable hands the request to the next, and rests", async () => {
    for (const bad of [
      { status: 429, error: { code: -32005, message: "You've exceeded the RPS limit available on the current plan" } },
      { error: { code: -32017, message: "Rate Limit Exceeded. Please get an api key" } },
      { error: { code: -32603, message: "Internal error", data: null } },
      { status: 503, error: { code: 1, message: "busy" } },
      { down: true },
    ] as Reply[]) {
      const [a, b] = hosts(2) as [string, string];
      const asked = net({ [a]: (_m, n) => (n === 1 ? bad : { result: "0x1" }), [b]: () => ({ result: "0x2" }) });
      const c = client(rpcHttp(list([a, b]), one));
      expect(await c.getBlockNumber({ cacheTime: 0 }), JSON.stringify(bad)).toBe(2n);
      expect(await c.getBlockNumber({ cacheTime: 0 })).toBe(2n); // the home still rests
      expect(asked.map((x) => x.split(" ")[0])).toEqual([a, b, b]);
      await new Promise((r) => setTimeout(r, 1_050));
      expect(await c.getBlockNumber({ cacheTime: 0 })).toBe(1n); // and is asked first again
    }
  }, 15_000);

  it("a contract's answer is final: a revert goes to no other address", async () => {
    const [a, b] = hosts(2) as [string, string];
    const asked = net({ [a]: () => ({ error: { code: 3, message: "execution reverted" } }), [b]: () => ({ result: "0x" }) });
    await expect(client(rpcHttp(list([a, b]), one)).readContract({ address: `0x${"1".repeat(40)}`, abi: parseAbi(["function x() view returns (uint256)"]), functionName: "x" })).rejects.toThrow(/reverted/);
    expect(asked).toHaveLength(1);
  });

  it("a transaction goes elsewhere only if it was surely refused; the next nonce comes only from the home", async () => {
    const [a, b, c, d] = hosts(4) as [string, string, string, string];
    const asked = net({ [a]: () => ({ down: true }), [b]: () => ({ result: "0xbb" }), [c]: () => ({ status: 429, error: { code: -32005, message: "rate limited" } }), [d]: () => ({ result: "0xdd" }) });
    await expect(client(rpcHttp(list([a, b]), one)).request({ method: "eth_sendRawTransaction", params: ["0x01"] } as never)).rejects.toThrow();
    expect(asked).toEqual([`${a} eth_sendRawTransaction`]);
    expect(await client(rpcHttp(list([c, d]), one)).request({ method: "eth_sendRawTransaction", params: ["0x01"] } as never)).toBe("0xdd");
    asked.length = 0;
    await expect(client(rpcHttp(list([c, d]), one)).getTransactionCount({ address: `0x${"1".repeat(40)}` })).rejects.toThrow();
    expect(asked.every((x) => x.startsWith(c))).toBe(true);
  });

  it("many clients share one allowance, and what is over it spills to the next", async () => {
    const pub = "rpc.hyperliquid.xyz"; // 20 at once, then 1.4 a second
    const [spare] = hosts(1) as [string];
    const asked = net({ [pub]: () => ({ result: "0x1" }), [spare]: () => ({ result: "0x2" }) });
    const l = `https://${pub}/evm,${list([spare])}`;
    await Promise.all([client(rpcHttp(l, one)), client(rpcHttp(l, one))].flatMap((c) => Array.from({ length: 15 }, () => c.request({ method: "eth_gasPrice" } as never, { dedupe: false } as never))));
    expect(asked.filter((x) => x.startsWith(pub))).toHaveLength(20);
    expect(asked.filter((x) => x.startsWith(spare))).toHaveLength(10);
  });

  it("long log ranges skip the addresses that do not serve them", async () => {
    const [big] = hosts(1) as [string];
    const asked = net({ "lb.drpc.live": () => ({ result: [] }), [big]: () => ({ result: [] }) });
    const c = client(rpcHttp(`https://lb.drpc.live/elysium/k,${list([big])}`, one));
    await c.getLogs({ fromBlock: 1n, toBlock: 100n });
    await c.getLogs({ fromBlock: 1n, toBlock: 101n });
    expect(asked.map((x) => x.split(" ")[0])).toEqual(["lb.drpc.live", big]);
  });

  it("no error or report carries an address's key", async () => {
    const [a, b] = hosts(2) as [string, string];
    net({ [a]: () => ({ status: 500, error: { code: 1, message: "x" } }), [b]: () => ({ status: 500, error: { code: 1, message: "x" } }) });
    const e = (await client(rpcHttp(list([a, b]), one)).getBlockNumber().catch((x: unknown) => x)) as Error;
    const seen = [];
    for (let x: any = e; x; x = x.cause) seen.push(x.message, x.stack, x.url, x.details, x.shortMessage, ...(x.metaMessages ?? []));
    expect(seen.join("\n")).not.toContain("secret-key");
    expect(seen.join("\n")).toContain(b);
    const report = rpcReport()!;
    expect(report).toContain(`${a} 0, 1 failed`);
    expect(report).not.toContain("secret-key");
    expect(rpcReport()).toBeNull();
  });

  it("gas limits are the transaction's trouble, not the address's", () => {
    expect(rpcTrouble({ message: "transaction exceeds block gas limit" })).toBeNull();
    expect(rpcTrouble({ message: "Request exceeds defined limit." })).toBe("limited");
  });
});

describe("who asks whom", () => {
  const env = { ONCHAIN_RPC: "https://x.core.chainstack.com/k/evm", ONCHAIN_VERIFY_RPC: "https://rpc.hyperliquid.xyz/evm", DRPC_KEY: "abc" };
  const hostsOf = (l: string) => l.split(",").map((u) => new URL(u).hostname);

  it("trading and counting have different homes, each the other's spare", () => {
    const r = rpcRoutes(env, 999, 99901);
    expect(hostsOf(r.evm)).toEqual(["x.core.chainstack.com", "lb.drpc.live", "rpc.hyperliquid.xyz"]);
    expect(hostsOf(r.evmBackground)).toEqual(["rpc.hyperliquid.xyz", "lb.drpc.live", "x.core.chainstack.com"]);
    expect(hostsOf(r.ely)).toEqual(["lb.drpc.live", "rpc.elysium.kinetiq.xyz"]);
    expect(hostsOf(r.elyBackground)).toEqual(["rpc.elysium.kinetiq.xyz", "lb.drpc.live"]);
  });

  it("without a key everything still has an address", () => {
    const r = rpcRoutes({}, 999, 99901);
    for (const l of Object.values(r)) expect(hostsOf(l)).toHaveLength(1);
  });

  it("Hard Floor's first reader never shares a provider with the one that checks it", () => {
    expect(hostsOf(rpcRoutes(env, 999, 99901).evmApartFromVerify)).toEqual(["x.core.chainstack.com", "lb.drpc.live"]);
    expect(hostsOf(rpcRoutes({ ...env, ONCHAIN_VERIFY_RPC: "https://hyperliquid.drpc.org" }, 999, 99901).evmApartFromVerify)).toEqual(["x.core.chainstack.com", "rpc.hyperliquid.xyz"]);
  });

  it("DRPC_KEY is taken alone or inside dRPC's own address, and nothing else passes for it", () => {
    for (const given of ["Ab_c-1", " Ab_c-1 ", '"Ab_c-1"', "https://lb.drpc.live/elysium/Ab_c-1", "https://lb.drpc.live/elysium/Ab_c-1/", "wss://lb.drpc.live/hyperliquid/Ab_c-1", "https://lb.drpc.org/ogrpc?network=elysium&dkey=Ab_c-1"])
      expect(drpcKey(given), given).toBe("Ab_c-1");
    expect(drpcKey(undefined)).toBeUndefined();
    expect(drpcKey(" ")).toBeUndefined();
    for (const given of ["https://evil.example/elysium/abc", "https://lb.drpc.live/elysium", "a b"]) expect(() => drpcKey(given), given).toThrow(/no dRPC key/);
  });
});
