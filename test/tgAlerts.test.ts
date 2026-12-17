import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { STATUS } from "../src/engine/onchain.js";
import { CODE_TTL_MS, optionText, tgAlerts, type AlertOption } from "../src/engine/tgAlerts.js";
import { isStop, startParam, tgBot } from "../src/engine/tgbot.js";

const BOOK = "0x00000000000000000000000000000000000000b0" as const;
const ME = "0x00000000000000000000000000000000000000Aa" as `0x${string}`;
const OTHER = "0x00000000000000000000000000000000000000bb" as `0x${string}`;

function world() {
  const opts: AlertOption[] = [];
  const sent: { chat: number; text: string }[] = [];
  let station = { station: -1, hype: "", due: false };
  let t = 1_000_000;
  const file = join(mkdtempSync(join(tmpdir(), "tga-")), "a.json");
  const make = () =>
    tgAlerts({
      file,
      books: [BOOK],
      read: { count: async () => opts.length, options: async (_b, ids) => ids.map((i) => ({ ...opts[i]! })) },
      send: async (chat, text) => void sent.push({ chat, text }),
      stationOf: async () => station,
      now: () => t,
    });
  const add = (o: Partial<AlertOption> = {}) => opts.push({ id: opts.length, owner: ME, status: STATUS.Funding, isCall: true, symbol: "BTC", resultUsd: 0, ...o });
  return { opts, sent, add, make, setStation: (s: typeof station) => (station = s), tick: (ms: number) => (t += ms) };
}

describe("Telegram alerts", () => {
  it("words each move once: started, settled with its result, never started", () => {
    const o = { id: 9, owner: ME, isCall: false, symbol: "ETH", resultUsd: -3.5 } as const;
    expect(optionText({ ...o, status: STATUS.Active }, STATUS.Funding)).toBe("Option #9 · ETH put started: the engine is running it now.");
    expect(optionText({ ...o, status: STATUS.Active }, STATUS.Active)).toBeNull();
    expect(optionText({ ...o, isCall: true, shape: 3, status: STATUS.Active }, STATUS.Funding)).toBe("Option #9 · ETH straddle started: the engine is running it now.");
    expect(optionText({ ...o, status: STATUS.Closing }, STATUS.Active)).toBeNull();
    expect(optionText({ ...o, status: STATUS.Closed }, STATUS.Closing)).toContain("settled: −$3.50");
    expect(optionText({ ...o, status: STATUS.Closed, resultUsd: 4.2 }, STATUS.Closing)).toContain("+$4.20");
    expect(optionText({ ...o, status: STATUS.Void }, STATUS.Funding)).toContain("did not start");
  });

  it("tells only linked wallets, nothing from before the first read, and each move once", async () => {
    const w = world();
    w.add({ status: STATUS.Closed }); // settled before the engine looked: never told
    w.add({ status: STATUS.Active });
    const a = w.make();
    expect(await a.link(5, a.code(ME))).toBe(ME.toLowerCase());
    await a.tick();
    expect(w.sent).toEqual([]);
    w.add(); // a new option, waiting for its fuel
    w.add({ owner: OTHER }); // someone else's
    await a.tick();
    expect(w.sent).toEqual([]);
    w.opts[2]!.status = STATUS.Active;
    w.opts[3]!.status = STATUS.Active;
    await a.tick();
    await a.tick();
    expect(w.sent).toEqual([{ chat: 5, text: "Option #2 · BTC call started: the engine is running it now." }]);
    w.opts[1]!.status = STATUS.Closing;
    await a.tick();
    w.opts[1]!.status = STATUS.Closed;
    w.opts[1]!.resultUsd = 4.2;
    await a.tick();
    expect(w.sent.at(-1)!.text).toBe("Option #1 · BTC call settled: +$4.20. The money is on your option account.");
    expect(w.sent).toHaveLength(2);
  });

  it("a new option that started between two reads is still told", async () => {
    const w = world();
    const a = w.make();
    await a.link(5, a.code(ME));
    await a.tick();
    w.add({ status: STATUS.Active });
    await a.tick();
    expect(w.sent.map((s) => s.text)).toEqual(["Option #0 · BTC call started: the engine is running it now."]);
  });

  it("a code links once and only while fresh; /stop unlinks the chat", async () => {
    const w = world();
    const a = w.make();
    const c = a.code(ME);
    expect(await a.link(5, "nope")).toBeNull();
    expect(await a.link(5, c)).toBe(ME.toLowerCase());
    expect(await a.link(6, c)).toBeNull(); // used
    const old = a.code(ME);
    w.tick(CODE_TTL_MS + 1);
    expect(await a.link(6, old)).toBeNull();
    expect(a.walletsOf(5)).toEqual([ME.toLowerCase()]);
    expect(a.unlink(5)).toBe(1);
    expect(a.walletsOf(5)).toEqual([]);
    await a.tick();
    w.add({ status: STATUS.Active });
    await a.tick();
    expect(w.sent).toEqual([]);
  });

  it("a reward station is told once, after an option moved, and only one reached after linking", async () => {
    const w = world();
    w.setStation({ station: 0, hype: "0.033", due: false }); // already there when linked: not told
    const a = w.make();
    await a.link(5, a.code(ME));
    await a.tick();
    w.setStation({ station: 1, hype: "0.05", due: true });
    await a.tick();
    expect(w.sent).toEqual([]); // no option moved: not looked at
    w.add({ status: STATUS.Active });
    await a.tick();
    await a.tick();
    expect(w.sent.map((s) => s.text)).toEqual(["Option #0 · BTC call started: the engine is running it now.", "Rewards: you reached Station 2. Claim your HYPE on the Rewards page."]);
  });

  it("keeps links and what it saw across a restart", async () => {
    const w = world();
    w.add({ status: STATUS.Funding });
    const a = w.make();
    await a.link(5, a.code(ME));
    await a.tick();
    w.opts[0]!.status = STATUS.Active;
    const b = w.make(); // restarted
    await b.tick();
    expect(w.sent.map((s) => s.chat)).toEqual([5]);
  });
});

describe("the bot's alert commands", () => {
  it("reads /start <code> and /stop", () => {
    expect(startParam("/start abcDEF12_-x")).toBe("abcDEF12_-x");
    expect(startParam("/start")).toBeNull();
    expect(startParam("/start bad code")).toBeNull();
    expect(isStop("/stop")).toBe(true);
    expect(isStop("/stopped")).toBe(false);
  });

  it("links with a code, says so; a bad code gets a plain answer; /stop turns off", async () => {
    const sent: { chat_id: number; text: string }[] = [];
    const fake = (async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }) as unknown as typeof fetch;
    let linked = 0;
    const bot = tgBot({
      token: "1:x",
      appUrl: "https://yutori.trade/tg",
      fetch: fake,
      alerts: { link: async (_c, code) => (code === "goodcode1" ? ME.toLowerCase() : null), unlink: () => linked++ + 1 },
    });
    await bot.handle({ update_id: 1, message: { chat: { id: 5, type: "private" }, text: "/start goodcode1" } });
    await bot.handle({ update_id: 2, message: { chat: { id: 5, type: "private" }, text: "/start badcode12" } });
    await bot.handle({ update_id: 3, message: { chat: { id: 5, type: "private" }, text: "/stop" } });
    expect(sent[0]!.text).toContain("Alerts are on for 0x0000…00aa");
    expect(sent[1]!.text).toContain("old or was used");
    expect(sent[2]!.text).toContain("Alerts are off");
  });
});
