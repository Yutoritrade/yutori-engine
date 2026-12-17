import { describe, expect, it } from "vitest";

import { isStart, networkCause, startRef, startReply, tgBot } from "../src/engine/tgbot.js";

describe("Telegram bot", () => {
  it("knows /start", () => {
    expect(isStart("/start")).toBe(true);
    expect(isStart("/start anything")).toBe(true);
    expect(isStart("/start@Yutoritradebot")).toBe(true);
    expect(isStart("/started")).toBe(false);
    expect(isStart("hello")).toBe(false);
  });

  it("opens the mini app, and tells the rewards rules while the campaign runs", () => {
    const on = startReply(7, "https://yutori.trade/tg", { minBudgetUsd: 20, minRunMin: 5 });
    expect(on.reply_markup.inline_keyboard[0]![0]!.web_app.url).toBe("https://yutori.trade/tg");
    expect(on.text).toContain("Every option you open counts.");
    expect(startReply(7, "https://yutori.trade/tg", null).text).not.toContain("Rewards");
  });

  it("answers /start in a private chat only", async () => {
    const sent: { method: string; body: unknown }[] = [];
    const fake = (async (url: string, init: { body: string }) => {
      sent.push({ method: url.split("/").pop()!, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }) as unknown as typeof fetch;
    const bot = tgBot({ token: "1:x", appUrl: "https://yutori.trade/tg", fetch: fake });
    await bot.handle({ update_id: 1, message: { chat: { id: 5, type: "private" }, text: "/start" } });
    await bot.handle({ update_id: 2, message: { chat: { id: 6, type: "group" }, text: "/start" } });
    await bot.handle({ update_id: 3, message: { chat: { id: 5, type: "private" }, text: "hi" } });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "sendMessage", body: { chat_id: 5 } });
  });

  it("a dropped connection is tried once more, so the reply is not lost; twice dropped, the real cause is told", async () => {
    const dropped = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    let fails = 1;
    const sent: string[] = [];
    const fake = (async (url: string) => {
      if (fails-- > 0) throw dropped();
      sent.push(url.split("/").pop()!);
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }) as unknown as typeof fetch;
    const bot = tgBot({ token: "1:x", appUrl: "https://yutori.trade/tg", fetch: fake });
    await bot.handle({ update_id: 1, message: { chat: { id: 5, type: "private" }, text: "/start" } });
    expect(sent).toEqual(["sendMessage"]);

    fails = 2;
    await expect(bot.handle({ update_id: 2, message: { chat: { id: 5, type: "private" }, text: "/start" } })).rejects.toThrow("telegram sendMessage: ECONNRESET");
    expect(networkCause(new TypeError("fetch failed"))).toBe("fetch failed");
  });

  it("an answer from Telegram itself is not tried again", async () => {
    let calls = 0;
    const fake = (async () => (calls++, new Response(JSON.stringify({ ok: false, description: "Forbidden: bot was blocked by the user" })))) as unknown as typeof fetch;
    const bot = tgBot({ token: "1:x", appUrl: "https://yutori.trade/tg", fetch: fake });
    await expect(bot.handle({ update_id: 1, message: { chat: { id: 5, type: "private" }, text: "/start" } })).rejects.toThrow("blocked");
    expect(calls).toBe(1);
  });

  it("an invite link (?start=ref_CODE) opens the mini app with the code", async () => {
    expect(startRef("/start ref_mybot")).toBe("mybot");
    expect(startRef("/start@Yutoritradebot ref-alpha-1")).toBe("alpha-1");
    expect(startRef("/start mybot")).toBeNull();
    expect(startRef("/start ref_a")).toBeNull();
    expect(startRef("/start ref_BAD!")).toBeNull();
    const sent: { body: { reply_markup: { inline_keyboard: { web_app: { url: string } }[][] } } }[] = [];
    const fake = (async (_url: string, init: { body: string }) => {
      sent.push({ body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }) as unknown as typeof fetch;
    const links: string[] = [];
    const bot = tgBot({ token: "1:x", appUrl: "https://yutori.trade/tg", fetch: fake, alerts: { link: async (_c, code) => (links.push(code), null), unlink: () => 0 } });
    await bot.handle({ update_id: 1, message: { chat: { id: 5, type: "private" }, text: "/start ref_mybot" } });
    expect(sent[0]!.body.reply_markup.inline_keyboard[0]![0]!.web_app.url).toBe("https://yutori.trade/tg?ref=mybot");
    expect(links).toEqual([]); // not taken for an alerts code
  });
});
