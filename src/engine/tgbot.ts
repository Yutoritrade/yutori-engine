// The Telegram bot's own chat: /start answers with a short welcome and a button that opens the
// terminal as a mini app; /start <code> (from the site) turns on alerts for a wallet, /stop turns
// them off. Long polling, so the engine needs no public webhook; nothing else is answered.

export interface TgUpdate {
  update_id: number;
  message?: { chat: { id: number; type: string }; text?: string };
}

/** Whether a message is /start (with or without a parameter, or the bot's name). */
export const isStart = (text: string | undefined) => /^\/start(?:@\w+)?(?:\s|$)/.test(text ?? "");
/** /start ref_CODE: an invite (the inviter's code), from https://t.me/<bot>?start=ref_CODE. */
export const startRef = (text: string | undefined) => /^\/start(?:@\w+)?\s+ref[_-]([a-z0-9](?:[a-z0-9-]{1,18})[a-z0-9])\s*$/.exec(text ?? "")?.[1] ?? null;
/** /start's parameter (a link code from the site), if any. */
export const startParam = (text: string | undefined) => /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{8,64})\s*$/.exec(text ?? "")?.[1] ?? null;
export const isStop = (text: string | undefined) => /^\/stop(?:@\w+)?\s*$/.test(text ?? "");

/** What the bot needs from the alerts: link a code to a chat, and unlink a chat. */
export interface BotAlerts {
  link(chatId: number, code: string): Promise<string | null>;
  unlink(chatId: number): number;
}

/** The reply to /start: the welcome and the button that opens the terminal; the airdrop line while it runs. */
export function startReply(chatId: number, appUrl: string, airdrop: { minBudgetUsd: number; minRunMin: number } | null, ref: string | null = null) {
  // An invite rides into the mini app as ?ref=CODE; the terminal keeps it until the wallet links.
  const url = ref ? `${appUrl}${appUrl.includes("?") ? "&" : "?"}ref=${encodeURIComponent(ref)}` : appUrl;
  const text = [
    "yutori: options on Hyperliquid, traded from your own wallet.",
    "",
    "Pick a market, a strike and a term, set your budget, and open the option from the terminal below.",
    ...(airdrop ? ["", `Rewards: trade, earn points, reach a station, claim HYPE. Every option you open counts.`] : []),
  ].join("\n");
  return {
    chat_id: chatId,
    text,
    reply_markup: { inline_keyboard: [[{ text: "Open terminal", web_app: { url } }]] },
  };
}

/** How long after a dropped connection a Telegram call is tried again (once). */
export const NETWORK_RETRY_MS = 1_000;
/** fetch's own failure (no answer at all), not a timeout we set or an answer Telegram gave. */
const isNetworkError = (e: unknown) => e instanceof TypeError && /fetch failed/i.test(e.message);
/** What undici hides behind "fetch failed": ECONNRESET, a connect timeout, a closed socket… */
export function networkCause(e: unknown): string {
  const c = (e as { cause?: { code?: string; message?: string } })?.cause;
  return c?.code ?? c?.message ?? (e as Error)?.message ?? String(e);
}

export function tgBot(opts: {
  token: string;
  appUrl: string;
  airdrop?: { minBudgetUsd: number; minRunMin: number } | null;
  alerts?: BotAlerts | null;
  /** Told of every /start in a private chat (the admin's reach numbers). */
  onStart?: (chatId: number) => void;
  log?: (s: string) => void;
  fetch?: typeof fetch;
}) {
  const post = (method: string, body: unknown) =>
    (opts.fetch ?? fetch)(`https://api.telegram.org/bot${opts.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(40_000),
    });
  // A dropped connection (the long poll's socket closed under it, a reset) is tried once more a second
  // later, so a reply or an alert sent at that moment is not lost; its real cause goes to the log.
  const call = async (method: string, body: unknown) => {
    let r: Response;
    try {
      r = await post(method, body);
    } catch (e) {
      if (!isNetworkError(e)) throw e;
      await new Promise((ok) => setTimeout(ok, NETWORK_RETRY_MS));
      try {
        r = await post(method, body);
      } catch (e2) {
        throw new Error(`telegram ${method}: ${networkCause(e2)}`);
      }
    }
    const b = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string };
    if (!b.ok) throw new Error(`telegram ${method}: ${b.description ?? r.status}`);
    return b.result;
  };

  let offset = 0;
  let stopped = false;

  async function handle(u: TgUpdate) {
    const m = u.message;
    if (!m || m.chat.type !== "private") return;
    const chat = m.chat.id;
    if (opts.alerts && isStop(m.text)) {
      const n = opts.alerts.unlink(chat);
      await send(chat, n ? "Alerts are off. Turn them on again from yutori.trade." : "No alerts were on in this chat.");
      return;
    }
    if (!isStart(m.text)) return;
    opts.onStart?.(chat);
    const ref = startRef(m.text);
    if (ref) {
      await call("sendMessage", startReply(chat, opts.appUrl, opts.airdrop ?? null, ref));
      return;
    }
    const code = startParam(m.text);
    if (code && opts.alerts) {
      const wallet = await opts.alerts.link(chat, code);
      await send(
        chat,
        wallet
          ? `Alerts are on for ${wallet.slice(0, 6)}…${wallet.slice(-4)}: you'll hear here when your options start and settle, and when you reach a reward station. Send /stop to turn them off.`
          : "This link is old or was used already. Press the Telegram alerts button on yutori.trade again.",
      );
      return;
    }
    await call("sendMessage", startReply(chat, opts.appUrl, opts.airdrop ?? null));
  }

  /** A plain message with the button that opens the terminal. */
  function send(chatId: number, text: string) {
    return call("sendMessage", { chat_id: chatId, text, reply_markup: { inline_keyboard: [[{ text: "Open yutori", web_app: { url: opts.appUrl } }]] } });
  }

  async function loop() {
    while (!stopped) {
      try {
        const updates = (await call("getUpdates", { offset, timeout: 30, allowed_updates: ["message"] })) as TgUpdate[];
        for (const u of updates) {
          offset = u.update_id + 1;
          await handle(u).catch((e: Error) => opts.log?.(`reply failed: ${e.message}`));
        }
      } catch (e) {
        opts.log?.((e as Error).message);
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
  }

  return {
    start() {
      void loop();
    },
    stop() {
      stopped = true;
    },
    handle,
    send,
  };
}
