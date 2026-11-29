// The engine's HTTP API, for the yutori site.
//
//   GET  /health
//   GET  /positions?user=0x…           public read of one user's positions
//   GET  /stats                         public totals for the Stats page
//   POST /agent        signed           create (or return) the user's agent key address
//   POST /agent/check  signed           ask Hyperliquid whether the agent is approved
//   POST /positions    signed           open a synthetic option
//   POST /positions/close  signed       close one now
//
// Signed bodies are { user, payload, nonce, signature } (see auth.ts). Private
// keys never appear in any response.
//
// Admin (only the wallet in ENGINE_ADMIN):
//   POST /admin/login  signed           returns a 12-hour session token
//   GET  /admin/state  bearer           everything: positions, stats, chain, flags
//   POST /admin/pause | /admin/close | /admin/close-all | /admin/drip | /admin/allow   bearer
//   GET  /admin/backup                  everything on disk as one JSON (keys stay sealed)
//   GET  /admin/token                   the token setup: current contracts, engine wallet and its gas
//   POST /admin/token/check | /admin/token/set | /admin/token/price | /admin/token/clear   bearer

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyRequest, type Signed } from "./auth.js";
import { builderRate, type Exchange } from "./exchange.js";
import { equity, marginNeeded, type MarginMode, type OpenRequest, type Position } from "./position.js";
import { marketBySymbol } from "./symbols.js";
import { findPool, inspectToken, MarketPrice, marketPriceUsd, TokenChain, verifyDeployment } from "./token.js";
import type { TokenSettings } from "./store.js";
import { fuelTokens, NO_TOKEN_TIER, premiumTokens, tierFor, type Tier } from "./tokenomics.js";
import { MAX_SIZE_X } from "./position.js";
import type { Runner } from "./runner.js";
import type { Store } from "./store.js";

export interface Limits {
  /** Symbols the site may send (BTC, NVDA, GOLD…). */
  coins: Set<string>;
  minBudget: number;
  maxBudget: number;
  maxDays: number;
  maxOpenPerUser: number;
  /** Lowercase addresses allowed to use the engine; null lets anyone in. */
  allowedUsers: Set<string> | null;
  /** While this file exists, new positions are refused (open ones keep running). */
  pauseFile: string;
  /** Addresses the admin added at runtime, kept across restarts (merged into allowedUsers). */
  allowFile?: string;
  /** While this file exists the runner closes every open position. */
  closeAllFile?: string;
}

/** Load the admin's runtime allowlist file (a JSON array of addresses). */
export function readAllowFile(path: string | undefined): string[] {
  if (!path || !existsSync(path)) return [];
  try {
    const list = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(list) ? list.filter((a): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a)).map((a) => a.toLowerCase()) : [];
  } catch {
    return [];
  }
}

/** Leverage a new position gets when the request does not say. */
export const DEFAULT_LEVERAGE = 5;

const MAX_BODY = 16 * 1024;

function send(res: ServerResponse, status: number, body: unknown, origin: string) {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "content-type, authorization",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

/** What the site sees of a position: no keys, plus the live result. */
export function view(p: Position, anchors: { hash: string; tx: string | null; status: string; chainId: number | null; createdAt: number }[] = []) {
  return {
    anchors,
    id: p.id,
    symbol: p.symbol ?? p.coin,
    coin: p.coin,
    margin: p.margin ?? "cross",
    leverage: p.leverage ?? DEFAULT_LEVERAGE,
    side: p.side,
    strike: p.strike,
    units: p.units,
    vol: p.vol,
    volSource: p.volSource,
    budget: p.budget,
    openedAt: p.openedAt,
    expiry: p.expiry,
    entryMark: p.entryMark,
    lastMark: p.lastMark,
    held: p.held,
    fees: p.fees,
    funding: p.funding,
    pnl: equity(p, p.lastMark),
    hardFloor: p.hardFloor ?? false,
    fuelBurned: p.fuelBurned ?? 0,
    premiumPaid: p.premiumPaid ?? 0,
    covered: p.covered ?? 0,
    tier: p.tier,
    protocolFees: p.protocolFees ?? 0,
    status: p.status,
    closeReason: p.closeReason,
    closedAt: p.closedAt,
    log: p.log.slice(-30),
  };
}

export function startServer(opts: {
  port: number;
  /** Comma-separated site origins allowed to call the engine from a browser ("*" for any). */
  origin: string;
  store: Store;
  runner: Runner;
  exchange: Exchange;
  limits: Limits;
  token?: TokenChain | null;
  /** The one wallet that may use /admin (lowercase); null turns /admin off. */
  admin?: string | null;
  /** Where the admin page puts the token: Elysium chain, RPC, and the engine's wallet key there. */
  tokenNet?: { chainId: number; rpc: string; operatorKey: () => `0x${string}` };
}) {
  const { store, runner, exchange, limits } = opts;
  // Swappable from the admin page; every reader below sees the current one.
  let token = opts.token ?? null;
  // The token's on-chain totals, read at most every 30 s whatever the traffic; when a read
  // fails the last good figures are served, never the error.
  let totalsCache: { of: TokenChain; at: number; data: Awaited<ReturnType<TokenChain["totals"]>> } | null = null;
  let totalsLoading: Promise<Awaited<ReturnType<TokenChain["totals"]>> | null> | null = null;
  const chainTotals = () => {
    const t = token;
    if (!t) return Promise.resolve(null);
    const cached = totalsCache?.of === t ? totalsCache : null;
    if (cached && Date.now() - cached.at < 30_000) return Promise.resolve(cached.data);
    totalsLoading ??= t
      .totals()
      .then((data) => ((totalsCache = { of: t, at: Date.now(), data }), data))
      .catch((e: Error) => {
        console.warn("token totals:", e.message.split("\n")[0]);
        return cached?.data ?? null;
      })
      .finally(() => (totalsLoading = null));
    return totalsLoading;
  };

  const setToken = (t: TokenChain | null) => {
    token = t;
    runner.setToken(t);
  };
  const net = opts.tokenNet ?? null;
  let feed: MarketPrice | null = null;
  /** Point the engine at saved token settings, with a live market price when there is a pool. */
  const activate = (t: TokenSettings | null) => {
    feed?.stop();
    feed = null;
    if (!t || !net) return setToken(t ? token : null);
    const chain = new TokenChain(t, net.operatorKey(), t.priceUsd, net.rpc);
    if (t.priceSource === "market" && t.pool) {
      feed = new MarketPrice(t.pool, t.chainId, net.rpc, (usd) => {
        chain.priceUsd = usd;
      }).start();
    }
    setToken(chain);
  };
  // A token set from the admin page earlier (the env deployment, if any, wins).
  if (!token && net) activate(store.tokenSettings());
  const admin = opts.admin?.toLowerCase() ?? null;
  const sessions = new Map<string, number>();
  const SESSION_MS = 12 * 3_600_000;
  const requireAdmin = (req: IncomingMessage) => {
    const auth = req.headers.authorization ?? "";
    const t = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const until = t ? sessions.get(t) : undefined;
    if (!admin || !until || until < Date.now()) throw Object.assign(new Error("admin session required"), { status: 401 });
  };

  /** A trader's terms from their staked $YTR (everyone gets the same terms with the token off). */
  const accountOf = async (user: `0x${string}`) => {
    if (!token) return { tier: NO_TOKEN_TIER, staked: 0, stakeUsd: 0, fuel: 0, rewardsHype: 0, exit: null };
    const [staked, fuel, rewardsHype, exit] = await Promise.all([token.stakedOf(user), token.fuelOf(user), token.rewardsOf(user), token.exitOf(user)]);
    const stakeUsd = Math.max(0, staked - (exit?.tokens ?? 0)) * token.priceUsd;
    return { tier: tierFor(stakeUsd), staked, stakeUsd, fuel, rewardsHype, exit };
  };
  const origins = opts.origin.split(",").map((o) => o.trim()).filter(Boolean);

  // Short-lived caches for reads that go out to Hyperliquid or Elysium. A failed read is not kept.
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();
  const PUBLIC_READS_PER_MIN = 120;
  let readsWindowAt = 0;
  let readsInWindow = 0;
  /** `load`, unless this minute's budget of outside reads for unsigned requests is spent. */
  const budgeted =
    <T>(load: () => Promise<T>) =>
    (): Promise<T> => {
      const now = Date.now();
      if (now - readsWindowAt >= 60_000) {
        readsWindowAt = now;
        readsInWindow = 0;
      }
      readsInWindow += 1;
      if (readsInWindow > PUBLIC_READS_PER_MIN) return Promise.reject(Object.assign(new Error("busy, try again in a minute"), { status: 429 }));
      return load();
    };

  const cached = <T>(key: string, ms: number, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ms) return hit.value as Promise<T>;
    const value = load();
    cache.set(key, { at: Date.now(), value });
    value.catch(() => cache.delete(key));
    if (cache.size > 5000) for (const [k, v] of cache) if (Date.now() - v.at > 60_000) cache.delete(k);
    return value;
  };

  /** The proxy's X-Real-IP when there is one; the first X-Forwarded-For entry can be anything the client sent. */
  const clientIp = (req: IncomingMessage) =>
    String(req.headers["x-real-ip"] ?? "").trim() || String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() || req.socket.remoteAddress || "?";

  // Requests per client IP per minute; the site's own polling stays far below it.
  const RATE_PER_MIN = 240;
  const hits = new Map<string, { windowAt: number; n: number }>();
  const limited = (req: IncomingMessage) => {
    const ip = clientIp(req);
    const now = Date.now();
    const h = hits.get(ip);
    if (!h || now - h.windowAt >= 60_000) {
      hits.set(ip, { windowAt: now, n: 1 });
      if (hits.size > 20_000) for (const [k, v] of hits) if (now - v.windowAt >= 60_000) hits.delete(k);
      return false;
    }
    h.n += 1;
    return h.n > RATE_PER_MIN;
  };

  /** Wallets with an open request in flight: a second one waits its turn by being refused. */
  const opening = new Set<string>();

  // New agent records per client IP per hour. Signing with a fresh key costs nothing, and every
  // record is kept and rewritten to disk each tick, so an unbounded stream would bloat the state.
  const AGENTS_PER_IP_HOUR = 10;
  const agentHits = new Map<string, { windowAt: number; n: number }>();
  const agentLimited = (req: IncomingMessage) => {
    const ip = clientIp(req);
    const now = Date.now();
    const h = agentHits.get(ip);
    if (!h || now - h.windowAt >= 3_600_000) {
      agentHits.set(ip, { windowAt: now, n: 1 });
      return false;
    }
    h.n += 1;
    return h.n > AGENTS_PER_IP_HOUR;
  };

  const signed = async <T>(action: string, body: unknown): Promise<Signed<T>> => {
    const req = body as Signed<T>;
    const check = await verifyRequest(action, req, Date.now());
    if (!check.ok) throw Object.assign(new Error(check.reason), { status: 401 });
    if (limits.allowedUsers && !limits.allowedUsers.has(req.user.toLowerCase())) {
      throw Object.assign(new Error("this engine is private for now"), { status: 403 });
    }
    if (!store.takeNonce(req.user, req.nonce)) throw Object.assign(new Error("nonce already used"), { status: 401 });
    return req;
  };

  type OpenPayload = Partial<Omit<OpenRequest, "user" | "coin" | "tier">> & { coin?: string };

  const validateOpen = async (user: `0x${string}`, p: OpenPayload, tier: Tier): Promise<OpenRequest> => {
    const bad = (m: string) => Object.assign(new Error(m), { status: 400 });
    // The site sends a symbol; older clients sent it as `coin`.
    const symbol = p.symbol ?? p.coin;
    const market = symbol ? marketBySymbol(symbol) : undefined;
    if (!symbol || !market || !limits.coins.has(symbol)) throw bad(`market must be one of ${[...limits.coins].join(", ")}`);
    const asset = (await exchange.assets()).get(market.coin);
    if (!asset) throw bad(`${symbol} is not listed on ${exchange.network === "paper" ? "Hyperliquid" : exchange.network}`);
    const margin: MarginMode = p.margin ?? (asset.isolatedOnly ? "isolated" : "cross");
    if (margin !== "cross" && margin !== "isolated") throw bad("margin must be cross or isolated");
    if (margin === "cross" && asset.isolatedOnly) throw bad(`${symbol} only allows isolated margin`);
    const leverage = p.leverage ?? Math.min(DEFAULT_LEVERAGE, asset.maxLeverage);
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > asset.maxLeverage) {
      throw bad(`leverage must be a whole number 1–${asset.maxLeverage} on ${symbol}`);
    }
    if (p.side !== "call" && p.side !== "put") throw bad("side must be call or put");
    if (typeof p.moneyness !== "number" || p.moneyness < 0.8 || p.moneyness > 1.2) throw bad("moneyness must be 0.8–1.2");
    if (typeof p.days !== "number" || !Number.isInteger(p.days) || p.days < 1 || p.days > limits.maxDays) {
      throw bad(`days must be a whole number 1–${limits.maxDays}`);
    }
    if (!tier.allMarkets && market.group !== "crypto") {
      throw Object.assign(new Error(`stocks, indices and commodities open with a $YTR stake (tier "staker")`), { status: 403 });
    }
    const maxBudget = limits.maxBudget * tier.budgetMultiplier;
    if (typeof p.budget !== "number" || !Number.isFinite(p.budget) || !(p.budget > 0) || p.budget < limits.minBudget || p.budget > maxBudget) {
      throw bad(Number.isFinite(maxBudget) ? `budget must be $${limits.minBudget}–$${maxBudget}` : `budget must be more than $${limits.minBudget}`);
    }
    const open = store.positions((x) => x.status === "open" && x.user.toLowerCase() === user.toLowerCase());
    if (open.length >= limits.maxOpenPerUser) throw bad(`at most ${limits.maxOpenPerUser} open positions`); // Infinity: never
    // One engine position per coin per account: two would net into one perp on Hyperliquid.
    if (open.some((x) => x.coin === market.coin)) throw bad(`you already have a yutori position in ${symbol}; close it first`);
    if (p.hardFloor !== undefined && typeof p.hardFloor !== "boolean") throw bad("hardFloor must be true or false");
    if (p.hardFloor && !token) throw bad("Hard Floor needs the $YTR contracts, which this engine is not connected to");
    return {
      user,
      symbol,
      coin: market.coin,
      margin,
      leverage,
      side: p.side,
      moneyness: p.moneyness,
      days: p.days,
      budget: p.budget,
      hardFloor: p.hardFloor ?? false,
      tier: tier.name,
    };
  };

  const server = createServer(async (req, res) => {
    // CORS answers with the caller's origin when it is on the list, so one engine serves every site address.
    const asked = req.headers.origin ?? "";
    const origin = origins.includes("*") ? "*" : origins.includes(asked) ? asked : (origins[0] ?? "");
    try {
      const url = new URL(req.url ?? "/", "http://engine");
      if (req.method === "OPTIONS") return send(res, 204, {}, origin);
      if (limited(req)) return send(res, 429, { error: "too many requests, slow down" }, origin);

      if (req.method === "GET" && url.pathname === "/health") {
        const builder = exchange.builder ? { address: exchange.builder.address, rate: builderRate(exchange.builder) } : null;
        const tokenInfo = token ? { chainId: token.deployment.chainId, priceUsd: token.priceUsd, addresses: token.deployment, operator: token.operator } : null;
        const lim = { minBudget: limits.minBudget, maxBudget: Number.isFinite(limits.maxBudget) ? limits.maxBudget : null, maxDays: limits.maxDays, maxOpenPerUser: Number.isFinite(limits.maxOpenPerUser) ? limits.maxOpenPerUser : null };
        return send(res, 200, { data: { ...runner.health(), paused: existsSync(limits.pauseFile), private: limits.allowedUsers !== null, builder, token: tokenInfo, limits: lim } }, origin);
      }

      // A trader's stake, fuel and tier, for the terminal.
      if (req.method === "GET" && url.pathname === "/account") {
        const user = url.searchParams.get("user") ?? "";
        if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user address required" }, origin);
        const a = await cached(`account:${user.toLowerCase()}`, 10_000, budgeted(() => accountOf(user as `0x${string}`)));
        return send(res, 200, { data: { token: Boolean(token), tier: a.tier, staked: a.staked, stakeUsd: a.stakeUsd, fuel: a.fuel, rewardsHype: a.rewardsHype, exit: a.exit, priceUsd: token?.priceUsd ?? null } }, origin);
      }

      // The flywheel, end to end: fees the engine's orders paid us, and where the token went.
      if (req.method === "GET" && url.pathname === "/treasury") {
        const all = store.positions();
        const protocolFeesUsd = all.reduce((s, p) => s + (p.protocolFees ?? 0), 0);
        const volumeUsd = all.reduce((s, p) => s + p.units * p.entryMark, 0);
        const fuelBurned = all.reduce((s, p) => s + (p.fuelBurned ?? 0), 0);
        const chain = await chainTotals();
        return send(res, 200, { data: { network: exchange.network, positions: all.length, open: all.filter((p) => p.status === "open").length, volumeUsd, protocolFeesUsd, fuelBurnedByEngine: fuelBurned, builder: exchange.builder ? builderRate(exchange.builder) : null, chain } }, origin);
      }

      // Public numbers for the Stats page: totals only, no one's address or position.
      if (req.method === "GET" && url.pathname === "/stats") {
        const all = store.positions();
        const day = Date.now() - 86_400_000;
        const bySymbol: Record<string, number> = {};
        for (const p of all) bySymbol[p.symbol ?? p.coin] = (bySymbol[p.symbol ?? p.coin] ?? 0) + p.units * p.entryMark;
        const closed = all.filter((p) => p.status !== "open");
        return send(res, 200, {
          data: {
            network: exchange.network,
            positions: all.length,
            open: all.filter((p) => p.status === "open").length,
            traders: new Set(all.map((p) => p.user.toLowerCase())).size,
            volumeUsd: all.reduce((s, p) => s + p.units * p.entryMark, 0),
            volume24hUsd: all.filter((p) => p.openedAt >= day).reduce((s, p) => s + p.units * p.entryMark, 0),
            protocolFeesUsd: all.reduce((s, p) => s + (p.protocolFees ?? 0), 0),
            budgetsUsd: all.reduce((s, p) => s + p.budget, 0),
            closes: closed.reduce<Record<string, number>>((m, p) => ((m[p.closeReason ?? "other"] = (m[p.closeReason ?? "other"] ?? 0) + 1), m), {}),
            hardFloorShare: all.length ? all.filter((p) => p.hardFloor).length / all.length : 0,
            topMarkets: Object.entries(bySymbol)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 6)
              .map(([symbol, volumeUsd]) => ({ symbol, volumeUsd })),
            anchors: store
              .anchors()
              .slice(-12)
              .reverse()
              .map((a) => ({ hash: a.hash, tx: a.tx, status: a.status, chainId: a.chainId, createdAt: a.createdAt, positions: a.positions.length })),
          },
        }, origin);
      }

      // One position by id, for its shareable page. The id is a random UUID; the page shows
      // the trade and a shortened trader address, never the full one.
      // The id may be shortened to its first 8+ characters (the link printed on a PnL card).
      const one = /^\/positions\/([0-9a-f-]{8,36})$/.exec(url.pathname);
      if (req.method === "GET" && one) {
        const hits = store.positions((x) => x.id.startsWith(one[1]!));
        const p = hits.length === 1 ? hits[0] : undefined;
        if (!p) return send(res, 404, { error: "no such position" }, origin);
        const anchors = store
          .anchors((a) => a.positions.includes(p.id))
          .map((a) => ({ hash: a.hash, tx: a.tx, status: a.status, chainId: a.chainId, createdAt: a.createdAt }));
        const trader = `${p.user.slice(0, 6)}…${p.user.slice(-4)}`;
        return send(res, 200, { data: { ...view(p, anchors), trader, network: exchange.network } }, origin);
      }

      // Free margin the engine will check before opening, so the ticket can warn first.
      if (req.method === "GET" && url.pathname === "/margin") {
        const user = url.searchParams.get("user") ?? "";
        const m = marketBySymbol(url.searchParams.get("symbol") ?? "");
        if (!/^0x[0-9a-fA-F]{40}$/.test(user) || !m) return send(res, 400, { error: "user and symbol required" }, origin);
        if (exchange.network === "paper") return send(res, 200, { data: { free: null } }, origin);
        const free = await cached(`margin:${user.toLowerCase()}:${m.coin}`, 10_000, budgeted(() => exchange.freeMargin(user as `0x${string}`, m.coin)));
        return send(res, 200, { data: { free } }, origin);
      }

      if (req.method === "GET" && url.pathname === "/positions") {
        const user = url.searchParams.get("user") ?? "";
        if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user address required" }, origin);
        const agent = store.agent(user);
        const list = store
          .positions((p) => p.user.toLowerCase() === user.toLowerCase())
          .map((p) =>
            view(
              p,
              store
                .anchors((a) => a.positions.includes(p.id))
                .map((a) => ({ hash: a.hash, tx: a.tx, status: a.status, chainId: a.chainId, createdAt: a.createdAt })),
            ),
          );
        // Whether the wallet has approved yutori's builder fee on Hyperliquid (asked only once the agent is approved).
        const feeApproved =
          exchange.network !== "paper" && agent?.approved
            ? await cached(`fee:${user.toLowerCase()}`, 60_000, () => exchange.builderApproved(user as `0x${string}`)).catch(() => null)
            : null;
        return send(res, 200, { data: { network: exchange.network, agent: agent ? { address: agent.agent, approved: agent.approved, feeApproved } : null, positions: list } }, origin);
      }

      // The batch behind an anchor hash, exactly as hashed.
      if (req.method === "GET" && url.pathname.startsWith("/anchors/")) {
        const batch = await store.readBatch(url.pathname.slice("/anchors/".length).toLowerCase());
        if (!batch) return send(res, 404, { error: "no such anchor" }, origin);
        res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": origin });
        return res.end(batch);
      }

      // ── admin ──
      if (url.pathname.startsWith("/admin/")) {
        if (!admin) return send(res, 404, { error: "not found" }, origin);
        if (req.method === "POST" && url.pathname === "/admin/login") {
          const r = (await readBody(req)) as Signed<unknown>;
          const check = await verifyRequest("admin.login", r, Date.now());
          if (!check.ok) return send(res, 401, { error: check.reason }, origin);
          if (r.user.toLowerCase() !== admin) return send(res, 403, { error: "not the admin wallet" }, origin);
          if (!store.takeNonce(r.user, r.nonce)) return send(res, 401, { error: "nonce already used" }, origin);
          await store.save();
          const t = randomBytes(32).toString("hex");
          sessions.set(t, Date.now() + SESSION_MS);
          return send(res, 200, { data: { token: t, expiresAt: Date.now() + SESSION_MS } }, origin);
        }
        requireAdmin(req);

        if (req.method === "GET" && url.pathname === "/admin/state") {
          const all = store.positions();
          const users = new Set(all.map((p) => p.user.toLowerCase()));
          const chain = token
            ? await Promise.all([token.totals(), token.adminInfo()]).then(([totals, info]) => ({ ...totals, ...info })).catch((e: Error) => ({ error: e.message }))
            : null;
          return send(res, 200, {
            data: {
              ...runner.health(),
              paused: existsSync(limits.pauseFile),
              closingAll: !!limits.closeAllFile && existsSync(limits.closeAllFile),
              allowlist: limits.allowedUsers ? [...limits.allowedUsers] : null,
              limits: { minBudget: limits.minBudget, maxBudget: Number.isFinite(limits.maxBudget) ? limits.maxBudget : null, maxDays: limits.maxDays, maxOpenPerUser: Number.isFinite(limits.maxOpenPerUser) ? limits.maxOpenPerUser : null },
              builder: exchange.builder ? { address: exchange.builder.address, rate: builderRate(exchange.builder) } : null,
              stats: {
                positions: all.length,
                open: all.filter((p) => p.status === "open").length,
                users: users.size,
                volumeUsd: all.reduce((s, p) => s + p.units * p.entryMark, 0),
                protocolFeesUsd: all.reduce((s, p) => s + (p.protocolFees ?? 0), 0),
                pnlUsd: all.reduce((s, p) => s + equity(p, p.lastMark), 0),
                fuelBurned: all.reduce((s, p) => s + (p.fuelBurned ?? 0), 0),
                byReason: all.reduce<Record<string, number>>((m, p) => ((m[p.closeReason ?? p.status] = (m[p.closeReason ?? p.status] ?? 0) + 1), m), {}),
              },
              positions: all
                .sort((a, b) => b.openedAt - a.openedAt)
                .slice(0, 200)
                .map((p) => ({ ...view(p), user: p.user, errors: p.errors, log: p.log.slice(-8) })),
              anchors: store.anchors().slice(-20).reverse().map((a) => ({ hash: a.hash, tx: a.tx, status: a.status, chainId: a.chainId, createdAt: a.createdAt, positions: a.positions.length })),
              chain,
            },
          }, origin);
        }

        // A full backup of the engine's data, for the admin to keep off the server.
        if (req.method === "GET" && url.pathname === "/admin/backup") {
          const b = await store.backup();
          res.writeHead(200, {
            "content-type": "application/json",
            "content-disposition": `attachment; filename="yutori-engine-${exchange.network}-${new Date(b.createdAt).toISOString().slice(0, 10)}.json"`,
            "access-control-allow-origin": origin,
            "access-control-allow-headers": "content-type, authorization",
            "access-control-expose-headers": "content-disposition",
          });
          return res.end(JSON.stringify(b));
        }

        if (req.method === "GET" && url.pathname === "/admin/token") {
          if (!net) return send(res, 200, { data: { configured: false } }, origin);
          const operator = token?.operator ?? privateKeyToAccount(net.operatorKey()).address;
          const gas = await fetch(net.rpc, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [operator, "latest"] }),
          })
            .then((r) => r.json() as Promise<{ result?: string }>)
            .then((j) => (j.result ? Number(BigInt(j.result)) / 1e18 : null))
            .catch(() => null);
          return send(res, 200, { data: { configured: true, chainId: net.chainId, rpc: net.rpc, operator, gasHype: gas, current: store.tokenSettings(), active: token ? token.deployment : null, priceUsd: token?.priceUsd ?? null, market: feed ? { spot: feed.spot, lastAt: feed.lastAt, error: feed.lastError } : null } }, origin);
        }

        if (req.method !== "POST") return send(res, 404, { error: "not found" }, origin);
        const b = (await readBody(req)) as Record<string, unknown>;
        if (url.pathname === "/admin/pause") {
          if (b.paused) writeFileSync(limits.pauseFile, new Date().toISOString());
          else if (existsSync(limits.pauseFile)) unlinkSync(limits.pauseFile);
          return send(res, 200, { data: { paused: existsSync(limits.pauseFile) } }, origin);
        }
        if (url.pathname === "/admin/close") {
          const pos = store.positions((p) => p.id === b.id)[0];
          if (!pos) return send(res, 404, { error: "no such position" }, origin);
          if (pos.status === "open") await runner.close(pos);
          return send(res, 200, { data: view(pos) }, origin);
        }
        if (url.pathname === "/admin/close-all") {
          if (!limits.closeAllFile) return send(res, 400, { error: "close-all is not configured" }, origin);
          writeFileSync(limits.closeAllFile, new Date().toISOString());
          return send(res, 200, { data: { closingAll: true } }, origin);
        }
        if (url.pathname === "/admin/drip") {
          if (!token) return send(res, 400, { error: "token is off" }, origin);
          return send(res, 200, { data: await token.drip() }, origin);
        }
        // ── token setup ──
        if (url.pathname.startsWith("/admin/token")) {
          if (!net) return send(res, 400, { error: "this engine has no token chain configured" }, origin);
          const addr = (v: unknown) => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? (v as `0x${string}`) : null);
          if (url.pathname === "/admin/token/check") {
            const a = addr(b.address);
            if (!a) return send(res, 400, { error: "token address required" }, origin);
            return send(res, 200, { data: await inspectToken(a, net.chainId, net.rpc) }, origin);
          }
          if (url.pathname === "/admin/token/set") {
            const d = { chainId: net.chainId, token: addr(b.token), vault: addr(b.vault), fuel: addr(b.fuel), flywheel: addr(b.flywheel), stream: addr(b.stream) ?? undefined };
            if (!d.token || !d.vault || !d.fuel || !d.flywheel) return send(res, 400, { error: "token, vault, fuel and flywheel addresses are required" }, origin);
            const deployment = d as typeof d & { token: `0x${string}`; vault: `0x${string}`; fuel: `0x${string}`; flywheel: `0x${string}` };
            const operator = privateKeyToAccount(net.operatorKey()).address;
            const [meta, check, pool] = await Promise.all([
              inspectToken(deployment.token, net.chainId, net.rpc),
              verifyDeployment(deployment, operator, net.rpc),
              findPool(deployment.token, net.chainId, net.rpc).catch(() => null),
            ]);
            if (!meta.ok) return send(res, 400, { error: meta.problems.join("; ") }, origin);
            if (!check.ok) return send(res, 400, { error: check.problems.join("; ") }, origin);
            // The market sets the price whenever the token has a pool; a typed figure is only the fallback.
            const market = pool ? await marketPriceUsd(pool, net.chainId, net.rpc).catch(() => null) : null;
            const typed = Number(b.priceUsd);
            const price = market ?? (typed > 0 ? typed : null);
            if (price === null) return send(res, 400, { error: "this token has no HYPE pool on Elysium yet; enter a price in USD" }, origin);
            const settings: TokenSettings = {
              ...deployment,
              priceUsd: price,
              priceSource: market ? "market" : "manual",
              pool: market && pool ? pool : undefined,
              symbol: meta.symbol ?? undefined,
              setAt: Date.now(),
            };
            await store.setTokenSettings(settings);
            activate(settings);
            return send(res, 200, { data: { symbol: meta.symbol, engineOk: check.engineOk, priceSource: settings.priceSource, priceUsd: price } }, origin);
          }
          if (url.pathname === "/admin/token/price") {
            const cur = store.tokenSettings();
            if (!cur || !token) return send(res, 400, { error: "no token is set" }, origin);
            // "market": look for a pool again (e.g. the token launched after it was set).
            if (b.source === "market") {
              const pool = await findPool(cur.token, cur.chainId, net.rpc).catch(() => null);
              if (!pool) return send(res, 400, { error: "still no HYPE pool for this token on Elysium" }, origin);
              const px = await marketPriceUsd(pool, cur.chainId, net.rpc);
              const next: TokenSettings = { ...cur, priceSource: "market", pool, priceUsd: px };
              await store.setTokenSettings(next);
              activate(next);
              return send(res, 200, { data: { priceSource: "market", priceUsd: px } }, origin);
            }
            if (cur.priceSource === "market") return send(res, 400, { error: "the price comes from the market for this token" }, origin);
            const price = Number(b.priceUsd);
            if (!(price > 0)) return send(res, 400, { error: "price must be a positive number of USD" }, origin);
            const next: TokenSettings = { ...cur, priceUsd: price, priceSource: "manual" };
            await store.setTokenSettings(next);
            activate(next);
            return send(res, 200, { data: { priceSource: "manual", priceUsd: price } }, origin);
          }
          if (url.pathname === "/admin/token/clear") {
            if (runner.health().open > 0 && store.positions((p) => p.status === "open" && !!p.hardFloor).length > 0) {
              return send(res, 409, { error: "open Hard Floor positions still need the token; close them first" }, origin);
            }
            await store.setTokenSettings(null);
            activate(null);
            return send(res, 200, { data: { token: null } }, origin);
          }
          return send(res, 404, { error: "not found" }, origin);
        }
        if (url.pathname === "/admin/allow") {
          const address = String(b.address ?? "").toLowerCase();
          if (!/^0x[0-9a-f]{40}$/.test(address)) return send(res, 400, { error: "address required" }, origin);
          if (!limits.allowedUsers) return send(res, 400, { error: "the engine is open to everyone; there is no allowlist to edit" }, origin);
          if (b.allow) limits.allowedUsers.add(address);
          else limits.allowedUsers.delete(address);
          if (limits.allowFile) writeFileSync(limits.allowFile, JSON.stringify([...limits.allowedUsers], null, 2));
          return send(res, 200, { data: { allowlist: [...limits.allowedUsers] } }, origin);
        }
        return send(res, 404, { error: "not found" }, origin);
      }

      if (req.method !== "POST") return send(res, 404, { error: "not found" }, origin);
      const body = await readBody(req);

      if (url.pathname === "/agent") {
        const r = await signed<Record<string, never>>("agent", body);
        let rec = store.agent(r.user);
        if (!rec) {
          if (agentLimited(req)) return send(res, 429, { error: "too many new wallets from this connection; try again later" }, origin);
          const key = generatePrivateKey();
          rec = store.putAgent(r.user, privateKeyToAccount(key).address, key);
          await store.save();
        }
        return send(res, 200, { data: { agent: rec.agent, approved: rec.approved, network: exchange.network } }, origin);
      }

      if (url.pathname === "/agent/check") {
        const r = await signed<Record<string, never>>("agent/check", body);
        const rec = store.agent(r.user);
        if (!rec) return send(res, 404, { error: "no agent yet" }, origin);
        rec.approved = await exchange.agentApproved(r.user, rec.agent);
        await store.save();
        return send(res, 200, { data: { agent: rec.agent, approved: rec.approved } }, origin);
      }

      if (url.pathname === "/positions") {
        const r = await signed<OpenPayload>("open", body);
        if (feed && Date.now() - feed.lastAt > 30 * 60_000) {
          return send(res, 503, { error: "the $YTR price feed is stale; new positions wait until it reads the pool again" }, origin);
        }
        const who = r.user.toLowerCase();
        if (opening.has(who)) return send(res, 409, { error: "another open from this wallet is still in progress" }, origin);
        opening.add(who);
        try {
        if (existsSync(limits.pauseFile)) return send(res, 503, { error: "new positions are paused" }, origin);
        if (exchange.network !== "paper" && !store.agent(r.user)?.approved) return send(res, 403, { error: "approve the agent key first" }, origin);
        const account = await accountOf(r.user);
        const open = await validateOpen(r.user, r.payload, account.tier);
        if (exchange.network !== "paper") {
          const rec = store.agent(r.user);
          if (!rec?.approved) return send(res, 403, { error: "approve the agent key first" }, origin);
          // A position the user holds by hand in the same coin would be traded by the engine's orders.
          const own = await exchange.positionSize(r.user, open.coin);
          if (own !== null && own !== 0) {
            return send(res, 409, { error: `your account already holds ${own} ${open.symbol}; close it or use another account` }, origin);
          }
          if (!(await exchange.builderApproved(r.user))) return send(res, 403, { error: "approve the yutori fee first" }, origin);
        }
        const pos = await runner.open(
          open,
          async (sized, mark) => {
          if (sized.units * mark > MAX_SIZE_X * open.budget) {
            const x = Math.round((sized.units * mark) / open.budget);
            throw Object.assign(
              new Error(`This strike is too far for this expiry: the option would be ${x}× your budget in size, the most is ${MAX_SIZE_X}×. Pick a strike closer to the price or a longer expiry.`),
              { status: 400 },
            );
          }
          // The engine runs on $YTR: the whole tenor's fuel (and any Hard Floor premium) must be there up front.
          if (token) {
            const need = fuelTokens(sized.units * mark, open.days * 24, token.priceUsd) + (open.hardFloor ? premiumTokens(open.budget, token.priceUsd) : 0);
            if (account.fuel < need) {
              throw Object.assign(new Error(`needs ${need.toFixed(4)} $YTR fuel, you have ${account.fuel.toFixed(4)}`), { status: 402 });
            }
          }
          if (exchange.network === "paper") return;
          // Enough margin that the floor, not a liquidation, ends the trade: the whole budget plus
          // maintenance, and never less than the full option size at the chosen leverage.
          const maxLev = (await exchange.assets()).get(open.coin)?.maxLeverage ?? open.leverage;
          const need = Math.max((sized.units * mark) / open.leverage, marginNeeded(open.budget, sized.units * mark, maxLev));
          const free = await exchange.freeMargin(r.user, open.coin);
          if (free < need) {
            throw Object.assign(
              new Error(
                `Not enough USDC on your Hyperliquid trading account: this option needs ~$${need.toFixed(2)}, you have $${free.toFixed(2)} free. Deposit USDC on app.hyperliquid.xyz (Perps balance), or lower the budget or raise leverage.`,
              ),
              { status: 403 },
            );
          }
          },
          account.tier.realizedMarkup,
        );
        // Fresh numbers for this wallet on its next read.
        for (const k of [...cache.keys()]) if (k.includes(who)) cache.delete(k);
        return send(res, 200, { data: view(pos) }, origin);
        } finally {
          opening.delete(who);
        }
      }

      if (url.pathname === "/positions/close") {
        const r = await signed<{ id?: string }>("close", body);
        const pos = store.positions((p) => p.id === r.payload.id && p.user.toLowerCase() === r.user.toLowerCase())[0];
        if (!pos) return send(res, 404, { error: "no such position" }, origin);
        if (pos.status === "open") await runner.close(pos);
        return send(res, 200, { data: view(pos) }, origin);
      }

      return send(res, 404, { error: "not found" }, origin);
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500;
      return send(res, status, { error: status === 500 ? "engine error" : (e as Error).message }, origin);
    }
  });

  server.listen(opts.port);
  return server;
}
