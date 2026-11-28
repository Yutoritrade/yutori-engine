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

const store = new Store(join(tmpdir(), `yutori-server-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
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
    minBudget: 10,
    maxBudget: 100,
    maxDays: 30,
    maxOpenPerUser: 2,
    allowedUsers: null,
    pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`),
  },
});
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => server.close());

describe("engine API guards", () => {
  it("lets one open per wallet run at a time", async () => {
    const wallet = privateKeyToAccount(generatePrivateKey()); // throwaway test key
    const body = async (nonce: number) => {
      const payload = { symbol: "BTC", side: "call", moneyness: 1, days: 7, budget: 20, margin: "cross", leverage: 5 };
      const signature = await wallet.signMessage({ message: requestText("open", wallet.address, payload, nonce) });
      return JSON.stringify({ user: wallet.address, payload, nonce, signature });
    };
    const now = Date.now();
    const [a, b] = await Promise.all([
      fetch(`${base()}/positions`, { method: "POST", body: await body(now) }),
      fetch(`${base()}/positions`, { method: "POST", body: await body(now + 1) }),
    ]);
    const statuses = [a.status, b.status].sort();
    // One opens; the other is refused while the first is in flight (or after it, as a second BTC position).
    expect(statuses[0]).toBe(200);
    expect([400, 409]).toContain(statuses[1]);
    expect(store.positions((p) => p.user === wallet.address).length).toBe(1);
  }, 30_000);

  it("caps how many new agent wallets one connection can create", async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) {
      const w = privateKeyToAccount(generatePrivateKey()); // throwaway test keys
      const nonce = Date.now() + i;
      const signature = await w.signMessage({ message: requestText("agent", w.address, {}, nonce) });
      last = (await fetch(`${base()}/agent`, { method: "POST", headers: { "x-forwarded-for": "198.51.100.9" }, body: JSON.stringify({ user: w.address, payload: {}, nonce, signature }) })).status;
    }
    expect(last).toBe(429);
  });

  it("rate-limits a single client", async () => {
    let last = 0;
    for (let i = 0; i < 260; i++) last = (await fetch(`${base()}/health`, { headers: { "x-forwarded-for": "203.0.113.7" } })).status;
    expect(last).toBe(429);
    // Someone else is unaffected.
    expect((await fetch(`${base()}/health`, { headers: { "x-forwarded-for": "203.0.113.8" } })).status).toBe(200);
  }, 30_000);
});
