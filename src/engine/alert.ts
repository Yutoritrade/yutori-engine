// Alerts: always to the log, to a webhook when ENGINE_ALERT_WEBHOOK is set (a Discord or Slack
// incoming webhook, or anything that takes a JSON POST), and to a Telegram chat when
// ENGINE_ALERT_TG_TOKEN (a bot token) and ENGINE_ALERT_TG_CHAT (the chat id) are set. The same text
// is sent at most once per 10 minutes. Every alert is also kept: the last 500 in memory for the
// admin page (`recentAlerts`, GET /admin/alerts) and, when a file is given, appended to it, so one
// raised while nobody was looking is still there to read.

import { appendFileSync } from "node:fs";

export type AlertLevel = "info" | "warn" | "critical";
export type Alert = (level: AlertLevel, text: string) => Promise<void>;

const kept: { t: number; level: AlertLevel; text: string }[] = [];

/** The latest alerts, newest first. */
export function recentAlerts(limit = 200) {
  return kept.slice(-limit).reverse();
}

export function makeAlert(env: NodeJS.ProcessEnv, log: (line: string) => void = console.log, send: typeof fetch = fetch, file?: string): Alert {
  const token = env.ENGINE_ALERT_TG_TOKEN;
  const chat = env.ENGINE_ALERT_TG_CHAT;
  const hook = env.ENGINE_ALERT_WEBHOOK;
  const lastSent = new Map<string, number>();
  return async (level, text) => {
    const now = Date.now();
    if (now - (lastSent.get(text) ?? 0) < 600_000) return;
    lastSent.set(text, now);
    if (lastSent.size > 500) for (const [k, t] of lastSent) if (now - t > 600_000) lastSent.delete(k);
    log(`[alert ${level}] ${text}`);
    kept.push({ t: now, level, text });
    if (kept.length > 500) kept.splice(0, kept.length - 500);
    if (file) {
      try {
        appendFileSync(file, `${new Date(now).toISOString()} ${level} ${text}\n`);
      } catch {
        /* the alert still went to the log and the admin page */
      }
    }
    const mark = level === "critical" ? "🚨" : level === "warn" ? "⚠️" : "ℹ️";
    if (hook) {
      // `content` is Discord's field, `text` Slack's; anything else gets both plus the level.
      const body = `${mark} yutori engine: ${text}`;
      await send(hook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: body.slice(0, 1_900), text: body, level }),
        signal: AbortSignal.timeout(10_000),
      })
        .then((r) => {
          if (!r.ok) log(`[alert] webhook answered ${r.status}`);
        })
        .catch((e: unknown) => log(`[alert] webhook failed: ${(e as Error).message}`));
    }
    if (!token || !chat) return;
    await send(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: `${mark} yutori engine: ${text}`, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    })
      .then(async (r) => {
        // A refused message (bad chat id, bot blocked) answers 4xx, not a network error: say so.
        if (!r.ok) log(`[alert] telegram answered ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
      })
      .catch((e: unknown) => log(`[alert] telegram failed: ${(e as Error).message}`));
  };
}
