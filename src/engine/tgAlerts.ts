// Telegram alerts for a trader's own options: started, settled (with the result), never started,
// and a reward station reached. A wallet is linked to a chat by a one-time code: the site asks for
// it with the wallet's signature, opens t.me/<bot>?start=<code>, and the bot's /start takes it.
// The books are read every pass; only linked wallets are told. Nothing here moves money.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, decodeAbiParameters, encodeAbiParameters, type PublicClient } from "viem";

import { BOOK_ABI, MULTICALL3, readShapes, sideName, STATUS } from "./onchain.js";
import { rpcHttp } from "./rpc.js";

/** A link code is good this long. */
export const CODE_TTL_MS = 10 * 60_000;
/** After one of its options moved, a wallet's station is checked for this long (the points scan lags a little). */
const STATION_WATCH_MS = 3 * 60_000;
/** Chats per wallet, wallets per chat: a cap, so the file never grows without bound. */
const MAX_LINKS = 5;

export interface AlertOption {
  id: number;
  owner: `0x${string}`;
  status: number;
  isCall: boolean;
  /** A shapes book's shape (ShapeMath id); 0 or none: a plain call or put. */
  shape?: number;
  symbol: string;
  /** USD; the option's P&L once settled. */
  resultUsd: number;
}

export interface AlertReader {
  count(book: `0x${string}`): Promise<number>;
  options(book: `0x${string}`, ids: number[]): Promise<AlertOption[]>;
}

/** A wallet's reward station now (-1: none yet) and whether it can claim it. */
export type StationOf = (wallet: string) => Promise<{ station: number; hype: string; due: boolean } | null>;

interface State {
  links: Record<string, number[]>; // wallet → chats
  codes: Record<string, { wallet: string; until: number }>;
  books: Record<string, { next: number; live: Record<string, number> }>; // book → next id, live id → status
  stations: Record<string, number>; // wallet → last station told
}

const short = (w: string) => `${w.slice(0, 6)}…${w.slice(-4)}`;
const usd = (v: number) => `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}`;

/** What a trader is told about one option's move, or null when nothing is worth a message. */
export function optionText(o: AlertOption, prev: number | undefined): string | null {
  const name = `#${o.id} · ${o.symbol} ${sideName(o.isCall, o.shape)}`;
  const wasWaiting = prev === undefined || prev === STATUS.Funding;
  if (o.status === STATUS.Active && wasWaiting) return `Option ${name} started: the engine is running it now.`;
  if (o.status === STATUS.Closed && prev !== STATUS.Closed) return `Option ${name} settled: ${usd(o.resultUsd)}. The money is on your option account.`;
  if (o.status === STATUS.Void && prev !== STATUS.Void) return `Option ${name} did not start: nothing was traded.`;
  return null;
}

export function tgAlerts(opts: {
  file: string;
  books: `0x${string}`[];
  read: AlertReader;
  send: (chatId: number, text: string) => Promise<unknown>;
  stationOf?: StationOf;
  now?: () => number;
  log?: (s: string) => void;
}) {
  const now = opts.now ?? Date.now;
  const state: State = existsSync(opts.file) ? JSON.parse(readFileSync(opts.file, "utf8")) : { links: {}, codes: {}, books: {}, stations: {} };
  const watch = new Map<string, number>(); // wallet → check its station until
  let running = false;

  const save = () => {
    try {
      writeFileSync(opts.file, JSON.stringify(state));
    } catch (e) {
      opts.log?.(`alerts file not written: ${(e as Error).message}`);
    }
  };

  const tell = (wallet: string, text: string) =>
    Promise.all(
      (state.links[wallet] ?? []).map((chat) => opts.send(chat, text).catch((e: Error) => opts.log?.(`send to a chat failed: ${e.message}`))),
    );

  async function stations(t: number) {
    if (!opts.stationOf) return;
    for (const [w, until] of watch) {
      if (t > until || !state.links[w]?.length) {
        watch.delete(w);
        continue;
      }
      const s = await opts.stationOf(w).catch(() => null);
      if (!s || s.station < 0) continue;
      const told = state.stations[w] ?? -1;
      if (s.station > told) {
        state.stations[w] = s.station;
        if (s.due) await tell(w, `Rewards: you reached Station ${s.station + 1}. Claim your HYPE on the Rewards page.`);
      }
    }
  }

  return {
    /** A one-time code that links `wallet` to the chat that sends /start with it. */
    code(wallet: string) {
      const t = now();
      for (const [c, v] of Object.entries(state.codes)) if (v.until < t) delete state.codes[c];
      const c = randomBytes(12).toString("base64url");
      state.codes[c] = { wallet: wallet.toLowerCase(), until: t + CODE_TTL_MS };
      save();
      return c;
    },

    /** /start <code>: the wallet it was made for, linked to this chat; null for an unknown or old code. */
    async link(chatId: number, c: string): Promise<string | null> {
      const v = state.codes[c];
      if (!v) return null;
      delete state.codes[c];
      if (v.until < now()) return (save(), null);
      const chats = (state.links[v.wallet] ??= []);
      if (!chats.includes(chatId)) {
        chats.push(chatId);
        if (chats.length > MAX_LINKS) chats.shift();
      }
      // Only stations reached from now on are told.
      const s = await opts.stationOf?.(v.wallet).catch(() => null);
      if (s) state.stations[v.wallet] = Math.max(state.stations[v.wallet] ?? -1, s.station);
      save();
      return v.wallet;
    },

    /** /stop: no more alerts to this chat. How many wallets it was linked to. */
    unlink(chatId: number) {
      let n = 0;
      for (const [w, chats] of Object.entries(state.links)) {
        const left = chats.filter((c) => c !== chatId);
        if (left.length !== chats.length) n++;
        if (left.length) state.links[w] = left;
        else delete state.links[w];
      }
      save();
      return n;
    },

    /** Wallets linked to a chat. */
    walletsOf(chatId: number) {
      return Object.entries(state.links)
        .filter(([, chats]) => chats.includes(chatId))
        .map(([w]) => w);
    },

    /** One pass: every book's new and live options read; linked owners told what moved. */
    async tick() {
      if (running) return;
      running = true;
      try {
        const t = now();
        for (const book of opts.books) {
          const key = book.toLowerCase();
          const count = await opts.read.count(book);
          const first = !state.books[key];
          const b = (state.books[key] ??= { next: 0, live: {} });
          const ids = [...Object.keys(b.live).map(Number), ...Array.from({ length: Math.max(0, count - b.next) }, (_, i) => b.next + i)];
          if (!ids.length) continue;
          const read = await opts.read.options(book, ids);
          for (const o of read) {
            const prev = b.live[o.id];
            const w = o.owner.toLowerCase();
            // The first read only learns where things stand: nothing from before is told.
            if (!first && state.links[w]?.length) {
              const text = optionText(o, prev);
              if (text) {
                await tell(w, text);
                watch.set(w, t + STATION_WATCH_MS);
              }
            }
            if (o.status === STATUS.Closed || o.status === STATUS.Void) delete b.live[o.id];
            else b.live[o.id] = o.status;
          }
          b.next = Math.max(b.next, count);
        }
        await stations(t);
        save();
      } catch (e) {
        opts.log?.(`alerts pass failed: ${(e as Error).message.split("\n")[0]}`);
      } finally {
        running = false;
      }
    },
  };
}

export type TgAlerts = ReturnType<typeof tgAlerts>;

const ASSET_INFO = "0x000000000000000000000000000000000000080a";

/** The books read on HyperEVM: options in one multicall, each market's name once. */
export function hyperEvmAlertReader(rpc: string, client?: PublicClient): AlertReader {
  // Patient with a paid RPC's rate limit: a refused read only delays the alerts by a pass, but it fills the log.
  const pub = client ?? (createPublicClient({ transport: rpcHttp(rpc, { timeout: 10_000, retryCount: 5, retryDelay: 1_000 }) }) as PublicClient);
  const names = new Map<number, string>();
  const symbol = async (readId: number) => {
    const known = names.get(readId);
    if (known) return known;
    try {
      const r = await pub.call({ to: ASSET_INFO, data: encodeAbiParameters([{ type: "uint32" }], [readId]) });
      const [info] = decodeAbiParameters([{ type: "tuple", components: [{ type: "string" }, { type: "uint32" }, { type: "uint8" }, { type: "uint8" }, { type: "bool" }] }], r.data!);
      const coin = String((info as unknown as readonly [string])[0]).replace(/^[a-z]+:/, "");
      names.set(readId, coin);
      return coin;
    } catch {
      return "option";
    }
  };
  return {
    async count(book) {
      return Number(await pub.readContract({ address: book, abi: BOOK_ABI, functionName: "optionCount" }));
    },
    async options(book, ids) {
      const all = await pub.multicall({
        contracts: ids.map((id) => ({ address: book, abi: BOOK_ABI, functionName: "option", args: [BigInt(id)] }) as const),
        allowFailure: false,
        multicallAddress: MULTICALL3,
      });
      const shapes = await readShapes(pub, book, ids);
      return Promise.all(
        all.map(async (o, i) => ({
          id: ids[i]!,
          owner: o.owner,
          status: o.status,
          isCall: o.isCall,
          shape: shapes[i],
          symbol: await symbol(Number(o.m.readId)),
          resultUsd: Number(o.result) / 1e6,
        })),
      );
    },
  };
}

export { short as shortWallet };
