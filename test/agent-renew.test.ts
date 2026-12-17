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

const DAY = 86_400_000;

/** Paper fills, with Hyperliquid's agent approvals kept by address: approved until a time, or gone. */
class Approvals extends PaperExchange {
  override readonly network = "testnet" as never;
  until = new Map<string, number>();
  override async agentApproved(...args: unknown[]) {
    return (this.until.get(String(args[1]).toLowerCase()) ?? 0) > Date.now();
  }
  async agentValidUntil(_u: `0x${string}`, agent: `0x${string}`) {
    return this.until.get(agent.toLowerCase());
  }
}

const store = new Store(join(tmpdir(), `yutori-renew-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
const exchange = new Approvals();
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
  return { status: res.status, body: (await res.json()) as { data?: { agent: `0x${string}`; name: string; approved: boolean; renewing?: boolean }; error?: string } };
};

describe("renewing the agent approval", () => {
  it("hands out a fresh key under the other name; the old one trades until the new one is approved", async () => {
    const first = (await call("/agent", "agent")).body.data!;
    expect(first.name).toBe("yutori");
    exchange.until.set(first.agent.toLowerCase(), Date.now() + 60 * DAY);
    await call("/agent/check", "agent/check");
    // 60 days left: nothing to renew.
    expect((await call("/agent", "agent")).body.data).toMatchObject({ agent: first.agent, approved: true });

    exchange.until.set(first.agent.toLowerCase(), Date.now() + 20 * DAY);
    const oldKey = store.agentKey(wallet.address);
    const renew = (await call("/agent", "agent")).body.data!;
    expect(renew).toMatchObject({ approved: false, renewing: true, name: "yutori2" });
    expect(renew.agent).not.toBe(first.agent);
    // Asked again before signing: the same fresh key, not another one.
    expect((await call("/agent", "agent")).body.data!.agent).toBe(renew.agent);
    // Not approved yet: the old key keeps trading.
    await call("/agent/check", "agent/check");
    expect(store.agentKey(wallet.address)).toBe(oldKey);
    expect(store.agent(wallet.address)!.approved).toBe(true);

    exchange.until.set(renew.agent.toLowerCase(), Date.now() + 90 * DAY);
    await call("/agent/check", "agent/check");
    const rec = store.agent(wallet.address)!;
    expect(rec.agent).toBe(renew.agent);
    expect(rec.name).toBe("yutori2");
    expect(rec.next).toBeUndefined();
    expect(privateKeyToAccount(store.agentKey(wallet.address)! as `0x${string}`).address).toBe(renew.agent);

    // The next renewal goes back to the first name.
    exchange.until.set(renew.agent.toLowerCase(), Date.now() + 5 * DAY);
    expect((await call("/agent", "agent")).body.data!.name).toBe("yutori");
  }, 30_000);

  it("an approval Hyperliquid no longer knows refuses new options and shows as not approved", async () => {
    exchange.until.clear();
    const opened = await call("/positions", "open", { symbol: "ETH", side: "call", moneyness: 1, days: 7, budget: 20, margin: "cross", leverage: 5 });
    expect(opened.status).toBe(403);
    expect(opened.body.error).toMatch(/has ended/);
    const view = (await (await fetch(`${base()}/positions?user=${wallet.address}`)).json()) as { data: { agent: { approved: boolean; validUntil: number } } };
    expect(view.data.agent.approved).toBe(false);
    expect(view.data.agent.validUntil).toBe(0);
  }, 30_000);
});
