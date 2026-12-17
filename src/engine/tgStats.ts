// Telegram reach, for the admin only: who pressed Start in the bot, who opened the mini app, and
// how many of them connected a wallet there. A mini app open counts only with Telegram's signed
// initData (checked with the bot's token), so nobody can pad the numbers from outside. People are
// kept as salted hashes of their Telegram ids, never the ids or names.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** initData older than this is not taken (Telegram signs it when the mini app opens). */
export const INIT_MAX_AGE_S = 24 * 3_600;
/** Days kept in the daily table. */
const DAYS_KEPT = 90;

/** The Telegram user in a mini app's initData, if Telegram signed it for this bot and it is recent. */
export function verifyInitData(initData: string, botToken: string, nowS: number): { userId: number } | null {
  if (!initData || initData.length > 4_096) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  p.delete("hash");
  const check = [...p.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const want = createHmac("sha256", secret).update(check).digest();
  if (!timingSafeEqual(want, Buffer.from(hash, "hex"))) return null;
  const at = Number(p.get("auth_date"));
  if (!Number.isFinite(at) || nowS - at > INIT_MAX_AGE_S) return null;
  try {
    const id = Number((JSON.parse(p.get("user") ?? "{}") as { id?: unknown }).id);
    return Number.isSafeInteger(id) && id > 0 ? { userId: id } : null;
  } catch {
    return null;
  }
}

interface Day {
  starts: string[];
  appUsers: string[];
  opens: number;
  wallets: string[];
}
interface State {
  salt: string;
  starts: Record<string, number>; // person → first Start (ms)
  app: Record<string, { first: number; last: number; opens: number; wallet?: true }>;
  days: Record<string, Day>;
}

export function tgStats(opts: { file: string; botToken: string; now?: () => number; log?: (s: string) => void }) {
  const now = opts.now ?? Date.now;
  const state: State = existsSync(opts.file) ? JSON.parse(readFileSync(opts.file, "utf8")) : { salt: randomBytes(16).toString("hex"), starts: {}, app: {}, days: {} };
  const who = (id: number) => createHash("sha256").update(`${state.salt}:${id}`).digest("hex").slice(0, 16);
  const day = (t: number) => {
    const k = new Date(t).toISOString().slice(0, 10);
    const d = (state.days[k] ??= { starts: [], appUsers: [], opens: 0, wallets: [] });
    const keys = Object.keys(state.days).sort();
    for (const old of keys.slice(0, Math.max(0, keys.length - DAYS_KEPT))) delete state.days[old];
    return d;
  };
  const add = (list: string[], h: string) => {
    if (!list.includes(h)) list.push(h);
  };
  const save = () => {
    try {
      writeFileSync(opts.file, JSON.stringify(state));
    } catch (e) {
      opts.log?.(`stats file not written: ${(e as Error).message}`);
    }
  };

  return {
    /** Someone pressed Start (or sent /start) in the bot's private chat. */
    start(chatId: number) {
      const t = now();
      const h = who(chatId);
      state.starts[h] ??= t;
      add(day(t).starts, h);
      save();
    },

    /** The mini app reports it opened (and, later, that a wallet is connected). False: not signed by Telegram. */
    open(initData: string, wallet: boolean) {
      const t = now();
      const v = verifyInitData(initData, opts.botToken, Math.floor(t / 1000));
      if (!v) return false;
      const h = who(v.userId);
      const d = day(t);
      const a = (state.app[h] ??= { first: t, last: t, opens: 0 });
      if (wallet) {
        a.wallet = true;
        add(d.wallets, h);
      } else {
        a.opens++;
        a.last = t;
        d.opens++;
        add(d.appUsers, h);
      }
      save();
      return true;
    },

    /** Totals and the last days, newest first. */
    report() {
      const app = Object.values(state.app);
      return {
        since: Math.min(now(), ...Object.values(state.starts), ...app.map((a) => a.first)),
        botStarts: Object.keys(state.starts).length,
        appUsers: app.length,
        appOpens: app.reduce((s, a) => s + a.opens, 0),
        appWallets: app.filter((a) => a.wallet).length,
        days: Object.entries(state.days)
          .sort(([a], [b]) => (a < b ? 1 : -1))
          .slice(0, 30)
          .map(([date, d]) => ({ date, botStarts: d.starts.length, appUsers: d.appUsers.length, appOpens: d.opens, appWallets: d.wallets.length })),
      };
    },
  };
}

export type TgStats = ReturnType<typeof tgStats>;
