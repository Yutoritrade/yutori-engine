import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { requestText } from "../src/engine/auth.js";
import { PaperExchange } from "../src/engine/exchange.js";
import { quarterlies } from "../src/engine/quarterly.js";
import { Runner } from "../src/engine/runner.js";
import { startServer } from "../src/engine/server.js";
import { Store } from "../src/engine/store.js";
import { MARKETS } from "../src/engine/symbols.js";

const DAY = 86_400_000;

/** Paper fills, but checked like a live account whose agent approval ends in 20 days. */
class ApprovalEnds extends PaperExchange {
  override readonly network = "testnet" as never;
  until: number | null = Date.now() + 20 * DAY;
  async agentValidUntil() {
    return this.until;
  }
}

const store = new Store(join(tmpdir(), `yutori-agentexp-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
const exchange = new ApprovalEnds();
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
    maxQuarterDays: 120,
    maxOpenPerUser: Infinity,
    allowedUsers: null,
    pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`),
  },
});
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => server.close());

const wallet = privateKeyToAccount(generatePrivateKey()); // throwaway test key
let nonce = Date.now();
const call = async (path: string, action: string, payload: Record<string, unknown>) => {
  const n = nonce++;
  const signature = await wallet.signMessage({ message: requestText(action, wallet.address, payload, n) });
  const res = await fetch(`${base()}${path}`, { method: "POST", body: JSON.stringify({ user: wallet.address, payload, nonce: n, signature }) });
  return { status: res.status, body: (await res.json()) as { error?: string } };
};
const option = (symbol: string, extra: Record<string, unknown>) => ({ symbol, side: "call", moneyness: 1, budget: 20, margin: "cross", leverage: 5, days: 7, ...extra });

describe("options and the agent approval that trades them", () => {
  it("opens options that run past the approval (renewed on the way), but not on one about to end", async () => {
    await call("/agent", "agent", {});
    await call("/agent/check", "agent/check", {});
    // 20 days of approval left: a 25-day option and a quarterly months out both open.
    expect((await call("/positions", "open", option("BTC", { days: 25 }))).status).toBe(200);
    const q = quarterlies(Date.now(), 120).at(-1)!;
    expect((await call("/positions", "open", option("SOL", { expiry: q }))).status).toBe(200);
    const view = (await (await fetch(`${base()}/positions?user=${wallet.address}`)).json()) as { data: { agent: { validUntil: number } } };
    expect(view.data.agent.validUntil).toBe(exchange.until);
    // 3.5 days left: inside the 3-day close window plus a day, so renew first.
    exchange.until = Date.now() + 3.5 * DAY;
    const late = await call("/positions", "open", option("ETH", { days: 1 }));
    expect(late.status).toBe(403);
    expect(late.body.error).toMatch(/renew it in the terminal first/);
  }, 30_000);
});
