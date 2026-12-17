import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeAlert, type AlertLevel } from "../src/engine/alert.js";
import type { Exchange } from "../src/engine/exchange.js";
import { newPosition } from "../src/engine/position.js";
import { noteSent } from "../src/engine/sent.js";
import { Sentinel } from "../src/engine/sentinel.js";
import { Store } from "../src/engine/store.js";

const A = "0x00000000000000000000000000000000000000a1" as const;
const B = "0x00000000000000000000000000000000000000b2" as const;
const C = "0x00000000000000000000000000000000000000c4" as const;
const OP = "0x00000000000000000000000000000000000000c3" as const;

type Fake = { n: number; liquidation?: boolean; fresh?: boolean };
function setup(foreign: Record<string, number | Fake>) {
  const store = new Store(join(tmpdir(), `yutori-sent-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
  for (const user of [A, B, C]) {
    store.addPosition(newPosition(`p-${user}`, { user, symbol: "ETH", coin: "ETH", margin: "isolated", leverage: 5, side: "call", moneyness: 1, days: 7, budget: 100 }, 2000, 0.6, "realized", Date.now()));
  }
  const exchange = {
    network: "mainnet",
    async foreignFills(user: string) {
      const f = foreign[user.toLowerCase()] ?? 0;
      const spec: Fake = typeof f === "number" ? { n: f } : f;
      // Old enough to judge unless marked fresh.
      const time = Date.now() - (spec.fresh ? 1_000 : 60_000);
      return Array.from({ length: spec.n }, (_, i) => ({ coin: "BTC", oid: i, sz: "0.1", px: "60000", time, liquidation: Boolean(spec.liquidation) }));
    },
  } as unknown as Exchange;
  const alerts: { level: AlertLevel; text: string }[] = [];
  const pauseFile = join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`);
  const alert = async (level: AlertLevel, text: string) => void alerts.push({ level, text });
  return { store, exchange, alerts, pauseFile, alert };
}

describe("sentinel", () => {
  it("reports one account trading outside the engine, without pausing", async () => {
    const s = setup({ [A]: 1 });
    await new Sentinel({ ...s }).checkFills();
    expect(s.alerts).toHaveLength(1);
    expect(s.alerts[0]!.level).toBe("warn");
    expect(s.alerts[0]!.text).toContain(A);
    expect(existsSync(s.pauseFile)).toBe(false);
  });

  it("does not pause for two accounts: two traders trading by hand is not a leak", async () => {
    const s = setup({ [A]: 1, [B]: 2 });
    await new Sentinel({ ...s }).checkFills();
    expect(s.alerts.filter((a) => a.level === "warn")).toHaveLength(2);
    expect(existsSync(s.pauseFile)).toBe(false);
  });

  it("pauses new positions when three accounts trade outside the engine", async () => {
    const s = setup({ [A]: 1, [B]: 2, [C]: 1 });
    await new Sentinel({ ...s }).checkFills();
    expect(s.alerts.some((a) => a.level === "critical")).toBe(true);
    expect(existsSync(s.pauseFile)).toBe(true);
    rmSync(s.pauseFile);
  });

  it("liquidations are reported but never count towards a pause", async () => {
    const liq = { n: 1, liquidation: true };
    const s = setup({ [A]: liq, [B]: liq, [C]: liq });
    await new Sentinel({ ...s }).checkFills();
    expect(s.alerts.every((a) => a.level === "warn" && a.text.includes("liquidated"))).toBe(true);
    expect(existsSync(s.pauseFile)).toBe(false);
  });

  it("leaves a fill that is seconds old to the next check, and warns about an account once an hour", async () => {
    const fresh = setup({ [A]: { n: 1, fresh: true } });
    await new Sentinel({ ...fresh }).checkFills();
    expect(fresh.alerts).toHaveLength(0);
    const s = setup({ [A]: 1 });
    const sentinel = new Sentinel({ ...s });
    await sentinel.checkFills();
    await sentinel.checkFills();
    expect(s.alerts).toHaveLength(1);
  });

  it("stays quiet when every fill is the engine's own", async () => {
    const s = setup({});
    await new Sentinel({ ...s }).checkFills();
    expect(s.alerts).toHaveLength(0);
  });

  it("flags a transaction from the engine wallet that the engine did not sign, once", async () => {
    const s = setup({});
    const t0 = Date.now() - 600_000;
    const mine = `0x${"11".repeat(32)}`;
    const theirs = `0x${"22".repeat(32)}`;
    noteSent(mine);
    const fetchFake = (async () =>
      new Response(
        JSON.stringify({
          result: [
            { hash: mine, from: OP, timeStamp: String(Math.floor(Date.now() / 1000)) },
            { hash: theirs, from: OP, timeStamp: String(Math.floor(Date.now() / 1000)) },
            { hash: `0x${"33".repeat(32)}`, from: OP, timeStamp: String(Math.floor((t0 - 3_600_000) / 1000)) }, // before start
          ],
        }),
      )) as unknown as typeof fetch;
    const sentinel = new Sentinel({ ...s, operator: () => OP, explorerApi: "https://explorer.test/api", fetch: fetchFake, now: () => t0 });
    (sentinel as unknown as { o: { now: () => number } }).o.now = () => Date.now();
    await sentinel.checkOperator();
    await sentinel.checkOperator();
    const critical = s.alerts.filter((a) => a.level === "critical");
    expect(critical).toHaveLength(1);
    expect(critical[0]!.text).toContain(theirs);
    expect(critical[0]!.text).not.toContain(mine);
    expect(existsSync(s.pauseFile)).toBe(true);
    rmSync(s.pauseFile);
  });
});

describe("alerts", () => {
  it("logs always, sends to Telegram when set, and drops a repeat within 10 minutes", async () => {
    const lines: string[] = [];
    const sent: string[] = [];
    const send = (async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body).text as string);
      return new Response("{}");
    }) as unknown as typeof fetch;
    const alert = makeAlert({ ENGINE_ALERT_TG_TOKEN: "t", ENGINE_ALERT_TG_CHAT: "1" }, (l) => lines.push(l), send);
    await alert("warn", "same");
    await alert("warn", "same");
    await alert("critical", "other");
    expect(lines).toHaveLength(2);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("other");
  });

  it("sends alerts to a webhook as well, in a form Discord and Slack both take", async () => {
    const calls: { url: string; body: { content: string; text: string; level: string } }[] = [];
    const send = (async (url: string, init: { body: string }) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 204 } as Response;
    }) as unknown as typeof fetch;
    const alert = makeAlert({ ENGINE_ALERT_WEBHOOK: "https://hooks.example/x" }, () => {}, send);
    await alert("critical", "SECURITY: a cover the engine did not send");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://hooks.example/x");
    expect(calls[0]!.body.content).toContain("SECURITY");
    expect(calls[0]!.body.text).toContain("SECURITY");
    expect(calls[0]!.body.level).toBe("critical");
  });
});
