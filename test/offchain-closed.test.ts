// ENGINE_OFFCHAIN=off: the off-chain mode is closed. No new agent key is handed out, no off-chain
// position opens, and the keys held are dropped but for wallets still running a position.
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { requestText } from "../src/engine/auth.js";
import { PaperExchange } from "../src/engine/exchange.js";
import { Runner } from "../src/engine/runner.js";
import { startServer } from "../src/engine/server.js";
import { Store } from "../src/engine/store.js";
import { MARKETS } from "../src/engine/symbols.js";

const store = new Store(join(tmpdir(), `yutori-offchain-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
const exchange = new PaperExchange();
const runner = new Runner(exchange, store, { tickMs: 60_000, log: () => {} });
const server = startServer({
  port: 0,
  origin: "*",
  store,
  runner,
  exchange,
  limits: {
    coins: new Set(MARKETS.map((m) => m.symbol)),
    minBudget: 0,
    maxBudget: Infinity,
    maxDays: 30,
    maxOpenPerUser: Infinity,
    allowedUsers: null,
    pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`),
    offchainClosed: true,
  },
});
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => server.close());

const wallet = privateKeyToAccount(generatePrivateKey()); // throwaway test key
let nonce = Date.now();
const call = async (path: string, action: string, payload: Record<string, unknown> = {}) => {
  const n = nonce++;
  const signature = await wallet.signMessage({ message: requestText(action, wallet.address, payload, n) });
  const res = await fetch(`${base()}${path}`, { method: "POST", body: JSON.stringify({ user: wallet.address, payload, nonce: n, signature }) });
  return { status: res.status, body: (await res.json()) as { error?: string } };
};

describe("the off-chain mode closed", () => {
  it("hands out no agent key and opens no off-chain position", async () => {
    const agent = await call("/agent", "agent");
    expect(agent.status).toBe(410);
    expect(agent.body.error).toMatch(/on-chain/);
    expect(store.agent(wallet.address)).toBeUndefined();
    const open = await call("/positions", "open", { coin: "BTC", side: "call", budget: 20, days: 7 });
    expect(open.status).toBe(410);
    const health = (await (await fetch(`${base()}/health`)).json()) as { data: { offchainClosed: boolean } };
    expect(health.data.offchainClosed).toBe(true);
  });

  it("drops every key but those of wallets still running a position", () => {
    const a = privateKeyToAccount(generatePrivateKey()).address;
    const b = privateKeyToAccount(generatePrivateKey()).address;
    store.putAgent(a, privateKeyToAccount(generatePrivateKey()).address, generatePrivateKey());
    store.putAgent(b, privateKeyToAccount(generatePrivateKey()).address, generatePrivateKey());
    expect(store.dropAgents(new Set([b.toLowerCase()]))).toBe(1);
    expect(store.agent(a)).toBeUndefined();
    expect(store.agentKey(a)).toBeNull();
    expect(store.agent(b)).toBeDefined();
    expect(store.agentCount()).toBe(1);
  });
});
