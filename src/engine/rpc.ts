// Every RPC the engine talks to, shared by all its parts. A part is given a list of addresses
// ("a,b,c"): the first is its home, the rest take over while the home is at its limit, slow or down.
// Each address has one allowance for the whole engine, however many clients use it, so no provider is
// asked for more than it serves. Parts are spread by their home (see `rpcRoutes`), not request by
// request: one part's reads then come from one node, which has seen what that part just sent.

import { createTransport, http, type Transport } from "viem";

interface Limits {
  /** Requests a second over time, and at once. */
  rate: number;
  burst: number;
  /** Blocks one eth_getLogs may span. */
  logRange?: number;
}
/** What each provider serves, with room to spare (measured or published, December 2026). */
const LIMITS: [RegExp, Limits][] = [
  [/(^|\.)chainstack\.com$/, { rate: 18, burst: 18 }], // 25 a second
  [/(^|\.)drpc\.(org|live)$/, { rate: 15, burst: 20, logRange: 100 }], // 25 a second, 100 blocks of logs on the free plan
  [/^rpc\.hyperliquid\.xyz$/, { rate: 1.4, burst: 20 }], // 100 a minute
  [/(^|\.)elysium\.kinetiq\.xyz$/, { rate: 2, burst: 15 }], // shared by everyone, its limit is not published
];
const DEFAULT: Limits = { rate: 20, burst: 20 };
/** A refused address rests this long, twice as long each time in a row. */
const REST_MS = 1_000;
const REST_MAX_MS = 60_000;
/** How long a request waits for its turn before it goes out anyway. */
const WAIT_MAX_MS = 2_000;

export const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "rpc";
  }
};

/** One address: its allowance, whether it rests, and what it served. */
class Node {
  readonly host: string;
  readonly limits: Limits;
  private tokens: number;
  private at = Date.now();
  restUntil = 0;
  private refusals = 0;
  stats = { ok: 0, limited: 0, failed: 0, ms: 0 };

  constructor(readonly url: string) {
    this.host = hostOf(url);
    this.limits = LIMITS.find(([re]) => re.test(this.host))?.[1] ?? DEFAULT;
    this.tokens = this.limits.burst;
  }

  /** Until it may be asked (ms, 0: now). */
  wait(now: number): number {
    this.tokens = Math.min(this.limits.burst, this.tokens + (Math.max(0, now - this.at) / 1000) * this.limits.rate);
    this.at = now;
    return Math.max(this.restUntil - now, this.tokens >= 1 ? 0 : ((1 - this.tokens) / this.limits.rate) * 1000, 0);
  }
  take() {
    this.tokens -= 1;
  }
  served(ms: number) {
    this.refusals = 0;
    this.stats.ok++;
    this.stats.ms += ms;
  }
  rest(now: number, limited: boolean) {
    this.stats[limited ? "limited" : "failed"]++;
    // Requests refused together count once.
    if (now < this.restUntil) return;
    this.restUntil = now + Math.min(REST_MS * 2 ** this.refusals++, REST_MAX_MS);
  }
}

const nodes = new Map<string, Node>();
const nodeOf = (url: string) => nodes.get(url) ?? (nodes.set(url, new Node(url)), nodes.get(url)!);

type Chained = { code?: unknown; status?: unknown; name?: unknown; message?: unknown; details?: unknown; data?: unknown; cause?: unknown };
/** What an error says of the address: over its limit, not serving, or (an answer) nothing. */
export function rpcTrouble(e: unknown): "limited" | "failed" | null {
  let failed = false;
  for (let x = e as Chained | undefined; x && typeof x === "object"; x = x.cause as typeof x) {
    const text = `${String(x.message ?? "")} ${String(x.details ?? "")}`;
    if (x.code === 3 || /execution reverted/i.test(text) || (typeof x.data === "string" && x.data !== "0x")) return null;
    if (x.status === 429 || x.code === 429 || x.code === -32005 || x.code === -32017 || x.code === -32090 || /rate.?limit|too many requests|exceed(s|ed)(?![^.]*\bgas\b)[^.]*(limit|quota)|compute units/i.test(text)) return "limited";
    if (x.code === -32603 || x.code === -32601 || x.status === 401 || x.status === 403 || (typeof x.status === "number" && x.status >= 500) || x.name === "TimeoutError" || (x.name === "HttpRequestError" && x.status === undefined)) failed = true;
  }
  return failed ? "failed" : null;
}

/** An error without the address (and any key in it): only its host is left. */
function scrub(e: unknown, urls: string[]) {
  const clean = (s: string) => urls.reduce((t, u) => t.split(u).join(hostOf(u)), s);
  for (let x = e as Record<string, unknown> | undefined, n = 0; x && typeof x === "object" && n < 8; x = x.cause as typeof x, n++) {
    for (const k of ["message", "shortMessage", "details", "stack", "url"]) {
      if (typeof x[k] !== "string") continue;
      try {
        x[k] = clean(x[k] as string);
      } catch {
        /* read-only: nothing of ours */
      }
    }
    if (Array.isArray(x.metaMessages)) x.metaMessages = x.metaMessages.map((m) => (typeof m === "string" ? clean(m) : m));
  }
  return e;
}

/** Blocks an eth_getLogs spans, if it says. */
const spanOf = (params: unknown): number => {
  const f = (params as { fromBlock?: string; toBlock?: string }[] | undefined)?.[0];
  return /^0x/.test(f?.fromBlock ?? "") && /^0x/.test(f?.toBlock ?? "") ? Number(BigInt(f!.toBlock!) - BigInt(f!.fromBlock!)) + 1 : Infinity;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** viem's `http` over a list of addresses ("a,b"), home first. One address works as before, within its allowance. */
export function rpcHttp(list: string | undefined, opts: { timeout?: number; retryCount?: number; retryDelay?: number } = {}): Transport {
  const urls = [...new Set((list ?? "").split(",").map((u) => u.trim()).filter(Boolean))];
  if (!urls.length) return http(list, opts);
  const timeout = opts.timeout ?? 10_000;
  // A second address gets its try within the time a caller gave for one.
  const each = urls.length > 1 ? Math.max(2_000, timeout * 0.6) : timeout;
  return (config) => {
    const all = urls.map((url) => ({ node: nodeOf(url), request: http(url, { retryCount: 0, timeout: each })({ ...config, retryCount: 0 }).request }));
    return createTransport({
      key: "rpc",
      name: "RPC list",
      type: "rpc",
      retryCount: config.retryCount ?? opts.retryCount ?? 3,
      retryDelay: opts.retryDelay ?? 150,
      timeout,
      async request({ method, params }: { method: string; params?: unknown }): Promise<any> {
        // Logs go only where their range is served (when nowhere is, the home says so itself).
        const span = method === "eth_getLogs" ? spanOf(params) : 0;
        const fit = all.filter((x) => span <= (x.node.limits.logRange ?? Infinity));
        const able = fit.length ? fit : all.slice(0, 1);
        // The next nonce is asked only of the home: another node may not know of a transaction just sent.
        const left = method === "eth_getTransactionCount" ? able.slice(0, 1) : [...able];
        let last: unknown;
        while (left.length) {
          const now = Date.now();
          const waits = left.map((x) => x.node.wait(now));
          // The first that is free now, else the one free soonest.
          const i = waits.includes(0) ? waits.indexOf(0) : waits.indexOf(Math.min(...waits));
          if (waits[i]! > 0) {
            // A second choice that rests is not waited for once the first has answered with an error.
            if (last !== undefined && waits[i]! > WAIT_MAX_MS) break;
            await sleep(Math.min(waits[i]!, WAIT_MAX_MS));
          }
          const [pick] = left.splice(i, 1);
          const { node, request } = pick!;
          node.wait(Date.now());
          node.take();
          const t = Date.now();
          try {
            const r = await request({ method, params } as never);
            node.served(Date.now() - t);
            return r;
          } catch (e) {
            last = scrub(e, urls);
            const trouble = rpcTrouble(e);
            // An answer, if not the one hoped for (a revert, a bad parameter): the same anywhere.
            if (!trouble) {
              node.served(Date.now() - t);
              throw last;
            }
            node.rest(Date.now(), trouble === "limited");
            // A transaction that may have gone out is not sent elsewhere: the caller looks for it first.
            if (method === "eth_sendRawTransaction" && trouble !== "limited" && (last as Chained).code !== -32601) throw last;
          }
        }
        throw last;
      },
    });
  };
}

const join = (...urls: (string | undefined)[]) => [...new Set(urls.flatMap((u) => (u ?? "").split(",")).map((u) => u.trim()).filter(Boolean))].join(",");
const PUBLIC_EVM: Record<number, string> = { 999: "https://rpc.hyperliquid.xyz/evm", 998: "https://rpc.hyperliquid-testnet.xyz/evm" };
const PUBLIC_ELY: Record<number, string> = { 99901: "https://rpc.elysium.kinetiq.xyz", 99801: "https://testnet-rpc.elysium.kinetiq.xyz" };

/** The key from DRPC_KEY: given alone, or inside an address copied from dRPC's dashboard. */
export function drpcKey(given: string | undefined): string | undefined {
  const text = given?.trim().replace(/^["']|["']$/g, "");
  if (!text) return undefined;
  let key = text;
  if (/^(https?|wss?):\/\//.test(text)) {
    const u = URL.canParse(text) ? new URL(text) : null;
    if (u && /(^|\.)drpc\.(org|live)$/.test(u.hostname)) key = u.searchParams.get("dkey") ?? u.pathname.split("/").filter(Boolean)[1] ?? "";
  }
  if (!/^[\w-]+$/.test(key)) throw new Error("DRPC_KEY holds no dRPC key");
  return key;
}

/**
 * Who goes where. What trades (the keeper, Hard Floor, fuel) has the paid address as its home; what
 * only counts (stats, rewards, referrals, alerts) has another, so a long scan never eats the keeper's
 * allowance. Each is the other's spare. DRPC_KEY (one key, every network) adds dRPC to both.
 */
export function rpcRoutes(env: { ONCHAIN_RPC?: string; YUTORI_RPC?: string; ELYSIUM_RPC?: string; ONCHAIN_VERIFY_RPC?: string; DRPC_KEY?: string }, evmId: number, elyId: number) {
  const key = drpcKey(env.DRPC_KEY);
  const drpcEvm = key && evmId === 999 ? `https://lb.drpc.live/hyperliquid/${key}` : undefined;
  const drpcEly = key && elyId === 99901 ? `https://lb.drpc.live/elysium/${key}` : undefined;
  const evm = join(env.ONCHAIN_RPC, drpcEvm, PUBLIC_EVM[evmId]);
  // The provider, not the address: drpc.org and drpc.live are one.
  const site = (u: string) => hostOf(u).split(".").at(-2) ?? hostOf(u);
  const second = new Set(join(env.ONCHAIN_VERIFY_RPC).split(",").filter(Boolean).map(site));
  return {
    evm,
    // About 40 requests a minute, well inside the public address's 100: dRPC's monthly allowance is kept for Elysium.
    evmBackground: join(PUBLIC_EVM[evmId], drpcEvm, env.ONCHAIN_RPC),
    /** Long log ranges: the public address, then whoever serves them. */
    evmLogs: join(PUBLIC_EVM[evmId], env.ONCHAIN_RPC, drpcEvm),
    /** Hard Floor pays only when two providers agree: its first reader never falls back on the second one's. */
    evmApartFromVerify: evm.split(",").filter((u) => !second.has(site(u))).join(",") || evm.split(",")[0]!,
    ely: join(env.YUTORI_RPC, drpcEly, PUBLIC_ELY[elyId]),
    elyBackground: join(PUBLIC_ELY[elyId], drpcEly, env.YUTORI_RPC),
    elyBook: join(env.ELYSIUM_RPC, drpcEly, PUBLIC_ELY[elyId]),
  };
}

/** Requests by address since the last call, one line each (hosts only); null when there were none. */
export function rpcReport(): string | null {
  const by = [...nodes.values()].filter((n) => n.stats.ok + n.stats.limited + n.stats.failed > 0);
  if (!by.length) return null;
  const line = by
    .map((n) => `${n.host} ${n.stats.ok}${n.stats.ok ? ` (${Math.round(n.stats.ms / n.stats.ok)} ms)` : ""}${n.stats.limited ? `, ${n.stats.limited} over the limit` : ""}${n.stats.failed ? `, ${n.stats.failed} failed` : ""}`)
    .join("; ");
  for (const n of by) n.stats = { ok: 0, limited: 0, failed: 0, ms: 0 };
  return line;
}
