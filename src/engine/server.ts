// The engine's HTTP API, for the yutori site.
//
//   GET  /health
//   GET  /positions?user=0x…           public read of one user's positions
//   GET  /stats                         public totals for the Stats page
//   GET  /onchain/cover-queue           public: the guard queue ids the engine queued itself
//   GET  /onchain/grant-quote?…         public: the fuel grant (wei) to sign for an option draft
//   POST /onchain/grant                 { auth, signature, hardFloor?: { book, account, seed }, usdcFuel?: { usdcIn, minYtr, inner } }: keep a trader's signed fuel grant (and ask Hard Floor with it, and buy its fuel with USDC first)
//   GET  /onchain/grants?user=0x…       public: their kept grants and allowance on the tank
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
//   token/set, token/clear and backup also need a fresh admin signature (X-Yutori-Sig), not just the session
//   GET  /admin/token                   the token setup: current contracts, engine wallet and its gas
//   POST /admin/token/check | /admin/token/set | /admin/token/price | /admin/token/clear   bearer

import type { OnchainTotals } from "./onchainStats.js";
import { recentAlerts } from "./alert.js";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { verifyRequest, type Signed } from "./auth.js";
import type { OnchainHardFloor } from "./onchain.js";
import { ownQueueIds } from "./coverQueue.js";
import { builderRate, type Exchange } from "./exchange.js";
import { equity, marginNeeded, type MarginMode, type OpenRequest, type Position } from "./position.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { quarterlies } from "./quarterly.js";
import { APPROVAL_CLOSE_BEFORE_MS } from "./runner.js";
import { marketBySymbol } from "./symbols.js";
import { findPool, inspectToken, MarketPrice, marketPriceUsd, parseLegacyFuel, TokenChain, verifyDeployment } from "./token.js";
import type { TokenSettings } from "./store.js";
import { fuelTokens, NO_TOKEN_TIER, premiumTokens, tierFor, type Tier } from "./tokenomics.js";
import { checkGrant, conversionSalt, GRANT_HEADROOM, grantTokens, grantWei, HARD_FLOOR_NEEDS_REQUEST, hardFloorSalt, MAX_GRANT_DAYS, parseConversion, parseGrant, parseHardFloorAsk, type GrantStore, type SignedGrant, type StoredGrant } from "./grants.js";
import { termFuel } from "./onchainFuel.js";
import { MAX_SIZE_X } from "./position.js";
import type { Runner } from "./runner.js";
import type { Store } from "./store.js";
import type { Promo } from "./promo.js";
import type { Rewards } from "./rewards.js";
import type { Referrals } from "./referrals.js";
import type { Buyback } from "./buyback.js";

/** A new option needs this much approval left beyond the point where unrenewed options close. */
const AGENT_OPEN_SPARE_MS = 86_400_000;
/** An approval this close to its end is renewed when the wallet asks for its agent. */
/** Every address (0x and 40 hex) cut to 0x1234…abcd; transaction hashes (64 hex) stay whole. */
export const shortenAddresses = (text: string) => text.replace(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g, (a) => `${a.slice(0, 6)}…${a.slice(-4)}`);

export const RENEW_BEFORE_MS = 30 * 86_400_000;
/**
 * A renewal uses the other of two names: approving under a name deregisters the key already
 * approved under it, and the key that is trading now must keep working until the new one lands.
 */
const otherName = (name?: string) => ((name ?? "yutori") === "yutori" ? "yutori2" : "yutori");

export interface Limits {
  /** Symbols the site may send (BTC, NVDA, GOLD…). */
  coins: Set<string>;
  minBudget: number;
  maxBudget: number;
  maxDays: number;
  /** Quarterly options are offered up to this many days out (0: none). */
  maxQuarterDays?: number;
  maxOpenPerUser: number;
  /** Lowercase addresses allowed to use the engine; null lets anyone in. */
  allowedUsers: Set<string> | null;
  /** While this file exists, new positions are refused (open ones keep running). */
  pauseFile: string;
  /** The off-chain mode is closed: no new agent keys, no new off-chain positions (open ones run to the end). */
  offchainClosed?: boolean;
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
    "access-control-allow-headers": "content-type, authorization, x-yutori-sig",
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
    // The signed fuel grant is used up: the site asks the trader to sign another.
    grantShort: p.grantShort ?? false,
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
  /** Hard Floor for options on the on-chain core. */
  onchain?: OnchainHardFloor | null;
  /** Totals of the on-chain options, read from the books, for /stats. */
  onchainStats?: { get(): Promise<OnchainTotals | null> } | null;
  /** Fuel for on-chain options: each option found, its owner and its fuel. */
  onchainFuel?: { list(user?: string): unknown[] } | null;
  /** The cover guard's queue: the guard it reads and the engine's own covers waiting there. */
  coverQueue?: { readonly guard: string | null; list(): { id: string }[] } | null;
  /** Traders' signed fuel grants, kept until the engine sends them to the fuel tank. */
  grants?: GrantStore | null;
  /** The keeper of the on-chain core, for /health. */
  keeper?: {
    summary(): unknown;
    stats: unknown;
    askConfirm?(book: `0x${string}`, account: `0x${string}`, now: number): boolean;
    relay?(box: `0x${string}`, fn: "claim" | "withdraw", args: readonly unknown[]): boolean;
  } | null;
  /** Gift boxes (YutoriGift.sol): whether an address is one, and whether a call on it would go through now (its revert's message if not). */
  gifts?: { isGift(box: `0x${string}`): Promise<boolean>; check(box: `0x${string}`, fn: "claim" | "withdraw", args: readonly unknown[]): Promise<string | null> } | null;
  /** The one wallet that may use /admin (lowercase); null turns /admin off. */
  admin?: string | null;
  /** The trade-and-get-the-airdrop campaign; null: off. */
  promo?: Promo | null;
  /** The traders' rewards pool on Elysium; null: off. */
  rewards?: Rewards | null;
  /** Integrator referrals and their pool on Elysium; null: off. */
  referrals?: Referrals | null;
  /** Automatic buy & burn of $YTR with the open fees (BUYBACK_KEY). */
  buyback?: Buyback | null;
  /** Telegram alerts: a one-time link code for a wallet, and the bot to open with it; null: off. */
  tgAlerts?: { code(wallet: string): string; bot: string } | null;
  /** Telegram reach for the admin: mini app opens (signed by Telegram) and bot starts; null: off. */
  tgStats?: { open(initData: string, wallet: boolean): boolean; report(): unknown } | null;
  /** Where the admin page puts the token: Elysium chain, RPC, and the engine's wallet key there. */
  /** `rpc` may hold keys and several addresses: only `publicRpc` is ever shown. */
  tokenNet?: { chainId: number; rpc: string; publicRpc: string; operatorKey: () => `0x${string}` };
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
    // The last numbers at once while a refresh runs: a slow Elysium RPC never blanks the page.
    return cached ? Promise.resolve(cached.data) : totalsLoading;
  };

  /** YutoriUsdcFuel (env USDC_FUEL): traders' fuel bought with USDC. */
  const usdcFuel = /^0x[0-9a-fA-F]{40}$/.test(process.env.USDC_FUEL ?? "") ? (process.env.USDC_FUEL as `0x${string}`) : undefined;
  const setToken = (t: TokenChain | null) => {
    if (t) t.usdcFuel = usdcFuel;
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
  /**
   * The admin actions that could do harm with a stolen session (point the engine at other contracts,
   * unhook the token, take the whole store) also need the admin wallet's signature over that very
   * request, made just now: the X-Yutori-Sig header carries { nonce, signature } for the action
   * "admin" + path and the request's body.
   */
  const SIGNED_ADMIN = new Set(["/admin/token/set", "/admin/token/clear", "/admin/backup"]);
  const requireAdminSig = async (req: IncomingMessage, path: string, payload: unknown) => {
    let sig: { nonce?: unknown; signature?: unknown } = {};
    try {
      sig = JSON.parse(Buffer.from(String(req.headers["x-yutori-sig"] ?? ""), "base64").toString("utf8"));
    } catch {
      // no header, or not one of ours
    }
    const r = { user: admin as `0x${string}`, payload, nonce: Number(sig.nonce), signature: String(sig.signature ?? "") as `0x${string}` };
    const check = admin ? await verifyRequest("admin" + path, r, Date.now()) : { ok: false as const, reason: "no admin" };
    if (!check.ok || !store.takeNonce(r.user, r.nonce)) throw Object.assign(new Error("sign this action with the admin wallet"), { status: 401 });
    await store.save();
  };
  // Failed admin sign-ins per client IP: ten, and that IP waits fifteen minutes.
  const adminFails = new Map<string, { n: number; at: number }>();
  const ADMIN_FAILS = 10;
  const ADMIN_LOCK_MS = 15 * 60_000;
  const adminLocked = (ip: string) => {
    const f = adminFails.get(ip);
    if (f && Date.now() - f.at > ADMIN_LOCK_MS) adminFails.delete(ip);
    return (adminFails.get(ip)?.n ?? 0) >= ADMIN_FAILS;
  };
  const adminFailed = (ip: string) => {
    const f = adminFails.get(ip);
    adminFails.set(ip, { n: (f?.n ?? 0) + 1, at: Date.now() });
    if (adminFails.size > 5_000) adminFails.clear();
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

  /**
   * The client's address as our own proxy saw it: the LAST X-Forwarded-For entry, the one the proxy
   * in front of the engine appended. Every entry before it, and X-Real-IP, may come from the client
   * itself, so a client could pick a new one per request and slip every per-IP limit.
   */
  const clientIp = (req: IncomingMessage) =>
    String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim() || req.socket.remoteAddress || "?";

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

  // Grants kept per client IP per hour: the site posts one per option opened.
  const GRANTS_PER_IP_HOUR = 60;
  const grantHits = new Map<string, { windowAt: number; n: number }>();
  const grantLimited = (req: IncomingMessage) => {
    const ip = clientIp(req);
    const now = Date.now();
    const h = grantHits.get(ip);
    if (!h || now - h.windowAt >= 3_600_000) {
      grantHits.set(ip, { windowAt: now, n: 1 });
      if (grantHits.size > 20_000) for (const [k, v] of grantHits) if (now - v.windowAt >= 3_600_000) grantHits.delete(k);
      return false;
    }
    h.n += 1;
    return h.n > GRANTS_PER_IP_HOUR;
  };

  /** A grant checked against the active tank: shape, deadline, bounds, and its user's signature. */
  const checkedGrant = async (body: unknown, user?: string): Promise<SignedGrant & { digest: `0x${string}`; unverified: boolean }> => {
    const t = token;
    if (!t) throw Object.assign(new Error("the $YTR token is off: no grants are taken"), { status: 400 });
    const g = parseGrant(body);
    if (user && g.auth.user.toLowerCase() !== user.toLowerCase()) throw Object.assign(new Error("the grant is for another wallet"), { status: 400 });
    if (limits.allowedUsers && !limits.allowedUsers.has(g.auth.user.toLowerCase())) throw Object.assign(new Error("this engine is private for now"), { status: 403 });
    // A smart wallet is let through to the chain, which checks it: the code read is a public one.
    const isContract = (a: `0x${string}`) => cached(`code:${a.toLowerCase()}`, 600_000, budgeted(() => t.isContract(a)));
    const c = await checkGrant(g, t.deployment.fuel, Date.now(), isContract);
    return { ...g, ...c };
  };
  const grantView = (g: StoredGrant) => ({ digest: g.digest, user: g.auth.user, premium: g.auth.premium, reserve: g.auth.reserve, burn: g.auth.burn, deadline: g.auth.deadline, verified: !g.unverified, addedAt: g.addedAt, sentAt: g.sentAt ?? null, conversion: g.conversion ?? null });
  const wei = (tokens: number) => grantWei(tokens).toString();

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
    // A quarterly option names its fixed expiry; any other runs a whole number of days from now.
    let days = p.days;
    if (p.expiry !== undefined) {
      const listed = quarterlies(Date.now(), limits.maxQuarterDays ?? 0);
      if (typeof p.expiry !== "number" || !listed.includes(p.expiry)) {
        throw bad(listed.length ? `expiry must be one of the quarterlies: ${listed.map((t) => new Date(t).toISOString()).join(", ")}` : "no quarterly options are offered now");
      }
      days = (p.expiry - Date.now()) / 86_400_000;
    } else if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > limits.maxDays) {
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
      days: days!,
      ...(p.expiry !== undefined ? { expiry: p.expiry } : {}),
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

      // Uptime monitors often check with HEAD: up, without building the whole report.
      if (req.method === "HEAD" && url.pathname === "/health") return send(res, 200, { data: { ok: true } }, origin);
      if (req.method === "GET" && url.pathname === "/health") {
        const builder = exchange.builder ? { address: exchange.builder.address, rate: builderRate(exchange.builder) } : null;
        const tokenInfo = token ? { chainId: token.deployment.chainId, priceUsd: token.priceUsd, addresses: { ...token.deployment, legacyFuel: token.deployment.legacyFuel ?? [], usdcFuel: token.usdcFuel ?? null }, operator: token.operator } : null;
        const lim = { minBudget: limits.minBudget, maxBudget: Number.isFinite(limits.maxBudget) ? limits.maxBudget : null, maxDays: limits.maxDays, maxOpenPerUser: Number.isFinite(limits.maxOpenPerUser) ? limits.maxOpenPerUser : null, quarterlies: quarterlies(Date.now(), limits.maxQuarterDays ?? 0) };
        return send(res, 200, { data: { ...runner.health(), paused: existsSync(limits.pauseFile), offchainClosed: limits.offchainClosed === true, hardFloorHeld: opts.onchain?.held === true, private: limits.allowedUsers !== null, builder, token: tokenInfo, limits: lim, keeper: opts.keeper ? { books: opts.keeper.summary(), ...(opts.keeper.stats as object) } : null } }, origin);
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
        // Off-chain builder fees and the on-chain book's open fees; the volume of both modes.
        const oc = opts.onchainStats ? await opts.onchainStats.get() : null;
        const protocolFeesUsd = all.reduce((s, p) => s + (p.protocolFees ?? 0), 0) + (oc?.feesUsd ?? 0);
        const volumeUsd = all.reduce((s, p) => s + p.units * p.entryMark, 0) + (oc?.volumeUsd ?? 0);
        const fuelBurned = all.reduce((s, p) => s + (p.fuelBurned ?? 0), 0);
        const [chain, buyback] = await Promise.all([chainTotals(), opts.buyback ? opts.buyback.totals().catch(() => null) : null]);
        return send(res, 200, { data: { network: exchange.network, positions: all.length, open: all.filter((p) => p.status === "open").length, volumeUsd, protocolFeesUsd, fuelBurnedByEngine: fuelBurned, builder: exchange.builder ? builderRate(exchange.builder) : null, chain, buyback } }, origin);
      }

      // Public numbers for the Stats page: totals only, no one's address or position.
      if (req.method === "GET" && url.pathname === "/stats") {
        const all = store.positions();
        const day = Date.now() - 86_400_000;
        const bySymbol: Record<string, number> = {};
        for (const p of all) bySymbol[p.symbol ?? p.coin] = (bySymbol[p.symbol ?? p.coin] ?? 0) + p.units * p.entryMark;
        const closed = all.filter((p) => p.status !== "open");
        // The on-chain options, from the books: added to the off-chain ones (the mode traders used before).
        const oc = opts.onchainStats ? await opts.onchainStats.get() : null;
        if (oc) for (const [sym, v] of Object.entries(oc.bySymbol)) bySymbol[sym] = (bySymbol[sym] ?? 0) + v;
        const closes = closed.reduce<Record<string, number>>((m, p) => ((m[p.closeReason ?? "other"] = (m[p.closeReason ?? "other"] ?? 0) + 1), m), {});
        if (oc) for (const [k, v] of Object.entries(oc.ends)) closes[k] = (closes[k] ?? 0) + v;
        // Hard Floor on chain: an option the pool charged a premium for.
        const ocCovered = opts.onchain ? opts.onchain.list().filter((e) => e.state === "charged" || e.state === "owed" || e.state === "done").length : 0;
        const positions = all.length + (oc?.options ?? 0);
        const builderFees = all.reduce((s, p) => s + (p.protocolFees ?? 0), 0);
        return send(res, 200, {
          data: {
            network: exchange.network,
            positions,
            open: all.filter((p) => p.status === "open").length + (oc?.open ?? 0),
            traders: new Set([...all.map((p) => p.user.toLowerCase()), ...(oc?.traders ?? [])]).size,
            volumeUsd: all.reduce((s, p) => s + p.units * p.entryMark, 0) + (oc?.volumeUsd ?? 0),
            volume24hUsd: all.filter((p) => p.openedAt >= day).reduce((s, p) => s + p.units * p.entryMark, 0) + (oc?.volume24hUsd ?? 0),
            protocolFeesUsd: builderFees + (oc?.feesUsd ?? 0),
            builderFeesUsd: builderFees,
            openFeesUsd: oc?.feesUsd ?? 0,
            onchainOptions: oc?.options ?? 0,
            // No trader's wallet in public: cut short (the option account is a contract, shown whole).
            onchainRecent: (oc?.recent ?? []).map((r) => ({ ...r, trader: shortenAddresses(r.trader) })),
            budgetsUsd: all.reduce((s, p) => s + p.budget, 0) + (oc?.budgetsUsd ?? 0),
            closes,
            hardFloorShare: positions ? (all.filter((p) => p.hardFloor).length + ocCovered) / positions : 0,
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

      // A trader's on-chain options as the engine sees them (book, id, fuel state), so a site need not scan the book.
      if (req.method === "GET" && url.pathname === "/onchain/options") {
        const user = url.searchParams.get("user") ?? "";
        if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user is required" }, origin);
        if (!opts.onchainFuel) return send(res, 404, { error: "the on-chain core is not served here" }, origin);
        return send(res, 200, { data: opts.onchainFuel.list(user) }, origin);
      }

      // Every guard queue id the engine queued itself (on- and off-chain options, paid ones of the
      // last week too): the site's Safe page flags any other id in the guard's queue.
      if (req.method === "GET" && url.pathname === "/onchain/cover-queue") {
        const guard = opts.coverQueue?.guard ?? null;
        const known = [...(opts.onchain?.queuedCovers() ?? []), ...runner.queuedCovers()];
        const ids = ownQueueIds(guard, (opts.coverQueue?.list() ?? []).map((w) => w.id), known, Date.now());
        return send(res, 200, { data: { guard, ids } }, origin);
      }

      if (req.method === "GET" && url.pathname === "/onchain/hard-floor") {
        const user = url.searchParams.get("user") ?? "";
        if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user is required" }, origin);
        if (!opts.onchain) return send(res, 404, { error: "the on-chain core is not served here" }, origin);
        return send(res, 200, { data: opts.onchain.list(user) }, origin);
      }

      // The fuel grant to sign for an option draft, from the engine's own formulas plus headroom:
      //   on-chain:  ?kind=onchain&units=<wad>&strike=<wad>&expiry=<unix s>&budget=<usd>&hardFloor=1
      //   off-chain: ?user=0x…&symbol=BTC&side=call&moneyness=1&days=7|expiry=<ms>&budget=<usd>&hardFloor=1[&margin=&leverage=]
      if (req.method === "GET" && url.pathname === "/onchain/grant-quote") {
        const t = token;
        if (!t) return send(res, 400, { error: "the $YTR token is off: nothing to sign" }, origin);
        const q = url.searchParams;
        const price = t.priceUsd;
        const hardFloor = q.get("hardFloor") === "1" || q.get("hardFloor") === "true";
        const budget = Number(q.get("budget"));
        if (!(budget > 0) || !Number.isFinite(budget)) return send(res, 400, { error: "budget (USD) is required" }, origin);
        const nowS = Math.floor(Date.now() / 1000);
        const premium = hardFloor ? premiumTokens(budget, price) : 0;
        let reserve = 0;
        let burn = 0;
        let until: number;
        if (q.get("kind") === "onchain") {
          const units = q.get("units") ?? "";
          const strike = q.get("strike") ?? "";
          const expiry = Number(q.get("expiry"));
          if (!/^\d{1,40}$/.test(units) || !/^\d{1,40}$/.test(strike) || !Number.isSafeInteger(expiry) || expiry <= nowS) {
            return send(res, 400, { error: "units and strike (WAD) and a future expiry (unix seconds) are required" }, origin);
          }
          // What OnchainFuel sets aside as the option funds: the whole term from now.
          reserve = termFuel(BigInt(units), BigInt(strike), expiry - nowS, price);
          until = expiry;
        } else {
          const user = q.get("user") ?? "";
          if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user address required" }, origin);
          const num = (k: string) => (q.get(k) === null ? undefined : Number(q.get(k)));
          const draft = { symbol: q.get("symbol") ?? undefined, side: q.get("side") as "call" | "put", moneyness: num("moneyness"), days: num("days"), expiry: num("expiry"), budget, hardFloor, margin: (q.get("margin") ?? undefined) as MarginMode | undefined, leverage: num("leverage") };
          const sized = await cached(`grant-quote:${url.search}`, 10_000, budgeted(async () => {
            const account = await accountOf(user as `0x${string}`);
            const open = await validateOpen(user as `0x${string}`, draft, account.tier);
            return runner.quote(open, account.tier.realizedMarkup);
          }));
          // What the runner burns over the term, on the option's full notional at the open.
          burn = fuelTokens(sized.units * sized.mark, sized.days * 24, price);
          until = nowS + Math.ceil(sized.days * 86_400);
        }
        // Long enough to be sent whenever it is first needed, never past what /onchain/grant takes.
        const deadline = Math.min(until + 86_400, nowS + MAX_GRANT_DAYS * 86_400 - 3_600);
        return send(res, 200, {
          data: {
            premium: wei(premium * GRANT_HEADROOM),
            reserve: wei(reserve * GRANT_HEADROOM),
            burn: wei(burn * GRANT_HEADROOM),
            deadline: String(deadline),
            need: { premium, reserve, burn },
            headroom: GRANT_HEADROOM,
            priceUsd: price,
            fuel: t.deployment.fuel,
          },
        }, origin);
      }

      // A trader's kept grants (not yet sent) and what the tank allows the engine now.
      if (req.method === "GET" && url.pathname === "/onchain/grants") {
        const user = url.searchParams.get("user") ?? "";
        if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user is required" }, origin);
        if (!opts.grants) return send(res, 404, { error: "grants are not kept here" }, origin);
        const t = token;
        const allowance = t ? await cached(`allowance:${user.toLowerCase()}`, 10_000, budgeted(() => t.allowanceOf(user as `0x${string}`))).catch(() => null) : null;
        return send(res, 200, { data: { grants: opts.grants.list(user).map(grantView), allowance } }, origin);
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
        // When the agent's approval on Hyperliquid ends: the ticket offers no expiry past it.
        // 0: Hyperliquid no longer knows the key, so its approval has ended.
        const validUntil =
          exchange.network !== "paper" && agent?.approved && exchange.agentValidUntil
            ? await cached(`until:${user.toLowerCase()}`, 600_000, () => exchange.agentValidUntil!(user as `0x${string}`, agent.agent).then((u) => (u === undefined ? 0 : u))).catch(
                () => null,
              )
            : null;
        const live = Boolean(agent?.approved) && !(validUntil !== null && validUntil <= Date.now());
        const feeApproved =
          exchange.network !== "paper" && agent?.approved
            ? await cached(`fee:${user.toLowerCase()}`, 60_000, () => exchange.builderApproved(user as `0x${string}`)).catch(() => null)
            : null;
        return send(res, 200, { data: { network: exchange.network, agent: agent ? { address: agent.agent, approved: live, feeApproved, validUntil: validUntil ?? null, renewing: Boolean(agent.next) } : null, positions: list } }, origin);
      }

      // The batch behind an anchor hash. In public, every wallet address in it is cut short (0x1234…abcd),
      // so no trader's wallet is shown; the batch exactly as hashed is for the admin only.
      if (req.method === "GET" && (url.pathname.startsWith("/anchors/") || url.pathname.startsWith("/admin/anchors/"))) {
        const exact = url.pathname.startsWith("/admin/");
        if (exact) requireAdmin(req);
        const batch = await store.readBatch(url.pathname.slice(url.pathname.lastIndexOf("/") + 1).toLowerCase());
        if (!batch) return send(res, 404, { error: "no such anchor" }, origin);
        res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": origin });
        return res.end(exact ? batch : shortenAddresses(batch));
      }

      // The airdrop campaign: its rules and a wallet's options that count so far.
      if (req.method === "GET" && url.pathname === "/promo/status") {
        const user = url.searchParams.get("user") ?? "";
        if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user is required" }, origin);
        if (!opts.promo) return send(res, 404, { error: "no promo running" }, origin);
        return send(res, 200, { data: await opts.promo.status(user) }, origin);
      }

      // The rewards pool: a trader's tasks, points and stations, and whether they can claim now.
      if (req.method === "GET" && url.pathname === "/rewards/status") {
        const user = url.searchParams.get("user") ?? "";
        if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user is required" }, origin);
        if (!opts.rewards) return send(res, 404, { error: "no rewards pool" }, origin);
        return send(res, 200, { data: await opts.rewards.status(user) }, origin);
      }
      // The engine's voucher for a claim: only the wallet it names can use it, so no sign-in.
      if (req.method === "POST" && url.pathname === "/rewards/voucher") {
        const b = (await readBody(req)) as { user?: unknown };
        const user = String(b.user ?? "");
        if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user is required" }, origin);
        if (!opts.rewards) return send(res, 404, { error: "no rewards pool" }, origin);
        return send(res, 200, { data: await opts.rewards.voucher(user) }, origin);
      }

      // Integrator referrals: a wallet makes its code (signed), a trader binds to one (signed, once),
      // anyone reads a wallet's side; the voucher, like the rewards one, only works for the wallet it names.
      if (url.pathname.startsWith("/ref/")) {
        const ref = opts.referrals;
        if (!ref) return send(res, 404, { error: "no referrals" }, origin);
        if (req.method === "GET" && url.pathname === "/ref/status") {
          const user = url.searchParams.get("user") ?? "";
          if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user is required" }, origin);
          return send(res, 200, { data: await ref.status(user) }, origin);
        }
        if (req.method === "POST" && url.pathname === "/ref/create") {
          const r = await signed<{ code?: unknown }>("ref.create", await readBody(req));
          await store.save(); // the nonce is kept
          return send(res, 200, { data: ref.create(r.user, r.payload?.code) }, origin);
        }
        if (req.method === "POST" && url.pathname === "/ref/bind") {
          const r = await signed<{ code?: unknown }>("ref.bind", await readBody(req));
          await store.save();
          return send(res, 200, { data: ref.bind(r.user, r.payload?.code) }, origin);
        }
        if (req.method === "POST" && url.pathname === "/ref/voucher") {
          const b = (await readBody(req)) as { user?: unknown };
          const user = String(b.user ?? "");
          if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return send(res, 400, { error: "user is required" }, origin);
          return send(res, 200, { data: await ref.voucher(user) }, origin);
        }
        return send(res, 404, { error: "not found" }, origin);
      }

      // Telegram alerts: the wallet signs, the engine hands back a one-time code and the bot's link
      // with it; the bot's /start takes the code and links that chat to this wallet.
      if (req.method === "POST" && url.pathname === "/tg/link") {
        if (!opts.tgAlerts) return send(res, 404, { error: "no Telegram alerts" }, origin);
        const r = await signed<unknown>("tg.link", await readBody(req));
        await store.save(); // the nonce is kept
        const code = opts.tgAlerts.code(r.user);
        return send(res, 200, { data: { url: `https://t.me/${opts.tgAlerts.bot}?start=${code}` } }, origin);
      }

      // The mini app says it opened (or that a wallet is connected), with Telegram's signed initData.
      if (req.method === "POST" && url.pathname === "/tg/open") {
        if (!opts.tgStats) return send(res, 404, { error: "not counted" }, origin);
        const b = (await readBody(req)) as { initData?: unknown; wallet?: unknown };
        const ok = opts.tgStats.open(String(b.initData ?? "").slice(0, 4_096), b.wallet === true);
        return send(res, ok ? 200 : 400, ok ? { data: { ok: true } } : { error: "not signed by Telegram" }, origin);
      }

      // ── admin ──
      if (url.pathname.startsWith("/admin/")) {
        if (!admin) return send(res, 404, { error: "not found" }, origin);
        const ip = clientIp(req);
        if (adminLocked(ip)) return send(res, 429, { error: "too many failed admin sign-ins: try again in 15 minutes" }, origin);
        if (req.method === "POST" && url.pathname === "/admin/login") {
          const r = (await readBody(req)) as Signed<unknown>;
          const check = await verifyRequest("admin.login", r, Date.now());
          if (!check.ok) return adminFailed(ip), send(res, 401, { error: check.reason }, origin);
          if (r.user.toLowerCase() !== admin) return adminFailed(ip), send(res, 403, { error: "not the admin wallet" }, origin);
          if (!store.takeNonce(r.user, r.nonce)) return send(res, 401, { error: "nonce already used" }, origin);
          await store.save();
          const t = randomBytes(32).toString("hex");
          sessions.set(t, Date.now() + SESSION_MS);
          console.log(`[admin] signed in from ${ip}`);
          return send(res, 200, { data: { token: t, expiresAt: Date.now() + SESSION_MS } }, origin);
        }
        try {
          requireAdmin(req);
        } catch (e) {
          adminFailed(ip);
          throw e;
        }
        if (req.method !== "GET") console.log(`[admin] ${req.method} ${url.pathname} from ${ip}`);

        if (req.method === "GET" && url.pathname === "/admin/tg-stats") {
          return send(res, 200, { data: opts.tgStats?.report() ?? null }, origin);
        }
        if (req.method === "GET" && url.pathname === "/admin/alerts") {
          return send(res, 200, { data: recentAlerts() }, origin);
        }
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
              limits: { minBudget: limits.minBudget, maxBudget: Number.isFinite(limits.maxBudget) ? limits.maxBudget : null, maxDays: limits.maxDays, maxOpenPerUser: Number.isFinite(limits.maxOpenPerUser) ? limits.maxOpenPerUser : null, quarterlies: quarterlies(Date.now(), limits.maxQuarterDays ?? 0) },
              builder: exchange.builder ? { address: exchange.builder.address, rate: builderRate(exchange.builder) } : null,
              // Each trader's Hyperliquid action allowance (used of cap) and what the engine sent, by kind.
              rateLimits: runner.rateLimits(),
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
          await requireAdminSig(req, url.pathname, {});
          console.log(`[admin] backup taken from ${ip}`);
          const b = await store.backup();
          res.writeHead(200, {
            "content-type": "application/json",
            "content-disposition": `attachment; filename="yutori-engine-${exchange.network}-${new Date(b.createdAt).toISOString().slice(0, 10)}.json"`,
            "access-control-allow-origin": origin,
            "access-control-allow-headers": "content-type, authorization, x-yutori-sig",
            "access-control-expose-headers": "content-disposition",
          });
          return res.end(JSON.stringify(b));
        }

        if (req.method === "GET" && url.pathname === "/admin/token") {
          if (!net) return send(res, 200, { data: { configured: false } }, origin);
          const operator = token?.operator ?? privateKeyToAccount(net.operatorKey()).address;
          const gas = await fetch(net.publicRpc, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [operator, "latest"] }),
          })
            .then((r) => r.json() as Promise<{ result?: string }>)
            .then((j) => (j.result ? Number(BigInt(j.result)) / 1e18 : null))
            .catch(() => null);
          return send(res, 200, { data: { configured: true, chainId: net.chainId, rpc: net.publicRpc, operator, gasHype: gas, current: store.tokenSettings(), active: token ? token.deployment : null, priceUsd: token?.priceUsd ?? null, market: feed ? { spot: feed.spot, lastAt: feed.lastAt, error: feed.lastError } : null } }, origin);
        }

        // The referral pool: GET the state; POST /contract {address}; POST /share {bps}.
        if (url.pathname.startsWith("/admin/referrals")) {
          if (!opts.referrals) return send(res, 404, { error: "no referrals" }, origin);
          if (req.method === "GET" && url.pathname === "/admin/referrals") {
            // Every open fee is for buying back and burning $YTR, less what inviters earned from it.
            const [rep, oc] = await Promise.all([opts.referrals.report(), opts.onchainStats?.get().catch(() => null) ?? null]);
            const feesUsd = oc?.feesUsd ?? null;
            return send(res, 200, { data: { ...rep, feesUsd, burnUsd: feesUsd === null ? null : Math.max(0, feesUsd - rep.earnedUsd) } }, origin);
          }
          if (req.method === "POST" && url.pathname === "/admin/referrals/contract") {
            const b = (await readBody(req)) as { address?: unknown };
            const address = String(b.address ?? "");
            if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return send(res, 400, { error: "address required" }, origin);
            return send(res, 200, { data: await opts.referrals.setContract(address as `0x${string}`, admin) }, origin);
          }
          if (req.method === "POST" && url.pathname === "/admin/referrals/share") {
            const b = (await readBody(req)) as { bps?: unknown };
            return send(res, 200, { data: opts.referrals.setShare(b.bps) }, origin);
          }
          return send(res, 404, { error: "not found" }, origin);
        }

        // Buy & burn: GET the state and the rounds; POST /contracts {module, burner} sets what the admin
        // deployed (checked against the treasury, the buyback wallet and the token's pool); /pause
        // {paused}; /run starts a round on the next pass; /retry lets a stopped round go on.
        if (url.pathname.startsWith("/admin/buyback")) {
          const bb = opts.buyback;
          if (!bb) return send(res, 404, { error: "buy & burn is off: the engine has no BUYBACK_KEY" }, origin);
          if (req.method === "GET" && url.pathname === "/admin/buyback") {
            const t = store.tokenSettings();
            return send(res, 200, { data: { ...(await bb.report()), token: t?.token ?? null, pool: t?.pool ?? null } }, origin);
          }
          if (req.method !== "POST") return send(res, 404, { error: "not found" }, origin);
          const b = (await readBody(req)) as Record<string, unknown>;
          if (url.pathname === "/admin/buyback/contracts") {
            const module = String(b.module ?? "");
            const burner = String(b.burner ?? "");
            if (!/^0x[0-9a-fA-F]{40}$/.test(module) || !/^0x[0-9a-fA-F]{40}$/.test(burner)) return send(res, 400, { error: "module and burner addresses required" }, origin);
            const t = store.tokenSettings();
            if (!t?.pool) return send(res, 409, { error: "the token has no market pool set" }, origin);
            return send(res, 200, { data: await bb.setContracts(module as `0x${string}`, burner as `0x${string}`, t.token, t.pool.id) }, origin);
          }
          if (url.pathname === "/admin/buyback/pause") return send(res, 200, { data: bb.setPaused(!!b.paused) }, origin);
          if (url.pathname === "/admin/buyback/run") return send(res, 200, { data: bb.runNow() }, origin);
          if (url.pathname === "/admin/buyback/retry") return send(res, 200, { data: bb.retry() }, origin);
          return send(res, 404, { error: "not found" }, origin);
        }

        // The rewards pool: GET the state; POST /contract {address} sets the pool the admin deployed;
        // POST /program sets the tasks, points and stations.
        if (url.pathname.startsWith("/admin/rewards")) {
          if (!opts.rewards) return send(res, 404, { error: "no rewards pool" }, origin);
          if (req.method === "GET" && url.pathname === "/admin/rewards") return send(res, 200, { data: await opts.rewards.report() }, origin);
          if (req.method === "POST" && url.pathname === "/admin/rewards/contract") {
            const b = (await readBody(req)) as { address?: unknown };
            const address = String(b.address ?? "");
            if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return send(res, 400, { error: "address required" }, origin);
            return send(res, 200, { data: await opts.rewards.setContract(address as `0x${string}`, admin) }, origin);
          }
          if (req.method === "POST" && url.pathname === "/admin/rewards/program") return send(res, 200, { data: opts.rewards.setProgram(await readBody(req)) }, origin);
          return send(res, 404, { error: "not found" }, origin);
        }

        if (req.method !== "POST") return send(res, 404, { error: "not found" }, origin);
        const b = (await readBody(req)) as Record<string, unknown>;
        if (SIGNED_ADMIN.has(url.pathname)) await requireAdminSig(req, url.pathname, b);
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
          // In the engine's lock, like every Elysium send, and never waiting long there for its receipt.
          return send(res, 200, { data: await runner.exclusiveCall(() => token!.drip(20_000)) }, origin);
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
            // guard and legacyFuel (a switch: the vault kept, a new fuel tank and guard) are optional; left
            // out, the saved ones stay while the vault is the same, so re-saving the form keeps them.
            const cur = store.tokenSettings();
            const sameVault = !!cur && typeof b.vault === "string" && cur.vault.toLowerCase() === b.vault.toLowerCase();
            if (b.guard !== undefined && b.guard !== null && b.guard !== "" && !addr(b.guard)) return send(res, 400, { error: "guard is not an address" }, origin);
            const legacyFuel = b.legacyFuel === undefined ? (sameVault ? (cur?.legacyFuel ?? []) : []) : parseLegacyFuel(b.legacyFuel);
            if (!legacyFuel) return send(res, 400, { error: "legacyFuel must be one or more addresses" }, origin);
            const guard = b.guard === undefined ? (sameVault ? cur?.guard : undefined) : (addr(b.guard) ?? undefined);
            const d = { chainId: net.chainId, token: addr(b.token), vault: addr(b.vault), fuel: addr(b.fuel), flywheel: addr(b.flywheel), stream: addr(b.stream) ?? undefined, guard, legacyFuel };
            if (!d.token || !d.vault || !d.fuel || !d.flywheel) return send(res, 400, { error: "token, vault, fuel and flywheel addresses are required" }, origin);
            if (legacyFuel.some((a) => a.toLowerCase() === d.fuel!.toLowerCase())) return send(res, 400, { error: "legacyFuel lists the fuel tank in use" }, origin);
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
            return send(res, 200, { data: { symbol: meta.symbol, engineOk: check.engineOk, notes: check.notes, priceSource: settings.priceSource, priceUsd: price } }, origin);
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
        if (url.pathname === "/admin/promo") {
          if (!opts.promo) return send(res, 404, { error: "no promo running" }, origin);
          return send(res, 200, { data: await opts.promo.report() }, origin);
        }
        return send(res, 404, { error: "not found" }, origin);
      }

      if (req.method !== "POST") return send(res, 404, { error: "not found" }, origin);
      const body = await readBody(req);


      // A trader's signed fuel grant, kept until the engine needs it. Not a signed request: the
      // grant is its own signature, and the chain checks it again.
      // With `hardFloor` the grant also asks for Hard Floor on the account's next option, as
      // /onchain/hard-floor does: one signature instead of two. The grant's salt commits to the ask
      // (hardFloorSalt) and its digest is the ask's idempotency key, so the same body asks once.
      // After a withdrawal the site asks the keeper to confirm it once it has left (anyone may call
      // confirmWithdrawal on the book), so the trader signs once. Unsigned: the keeper sends only for
      // an account whose withdrawal is real and recent (read from the book), a few a pass at most.
      if (url.pathname === "/onchain/confirm-withdrawal") {
        const b = body as { book?: unknown; account?: unknown } | null;
        const isAddr = (v: unknown): v is `0x${string}` => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
        if (!isAddr(b?.book) || !isAddr(b?.account)) return send(res, 400, { error: "book and account must be addresses" }, origin);
        if (!opts.keeper?.askConfirm) return send(res, 404, { error: "no keeper here" }, origin);
        const ok = opts.keeper.askConfirm(b.book, b.account, Math.floor(Date.now() / 1000));
        return send(res, ok ? 202 : 409, ok ? { data: { watching: true } } : { error: "not a book kept here, or too many at once" }, origin);
      }

      // A gift's claim, or its withdrawal to the holder, sent by the keeper: a friend new to HyperEVM
      // has no gas. Unsigned by the caller: the claim carries the link key's signature for its
      // receiver, and a withdrawal only ever pays the holder. Checked by simulation first.
      if (url.pathname === "/onchain/gift/claim" || url.pathname === "/onchain/gift/withdraw") {
        if (!opts.keeper?.relay || !opts.gifts) return send(res, 404, { error: "gifts are not served here" }, origin);
        if (grantLimited(req)) return send(res, 429, { error: "too many requests from this connection; try again later" }, origin);
        const b = body as { box?: unknown; to?: unknown; signature?: unknown; dex?: unknown; amount?: unknown } | null;
        const isAddr = (v: unknown): v is `0x${string}` => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
        if (!isAddr(b?.box)) return send(res, 400, { error: "box must be an address" }, origin);
        let fn: "claim" | "withdraw";
        let args: readonly unknown[];
        if (url.pathname.endsWith("/claim")) {
          if (!isAddr(b?.to) || typeof b?.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(b.signature)) return send(res, 400, { error: "to and a 65-byte signature are needed" }, origin);
          fn = "claim";
          args = [b.to, b.signature];
        } else {
          const dex = Number(b?.dex);
          if (!Number.isInteger(dex) || dex < 0 || dex > 0xffffffff || typeof b?.amount !== "string" || !/^\d{1,15}$/.test(b.amount)) return send(res, 400, { error: "dex and amount (USD·1e6) are needed" }, origin);
          // Under $1 is not worth the keeper's gas.
          if (BigInt(b.amount) < 1_000_000n) return send(res, 400, { error: "at least $1" }, origin);
          fn = "withdraw";
          args = [dex, BigInt(b.amount)];
        }
        if (!(await opts.gifts.isGift(b.box))) return send(res, 400, { error: "not a gift" }, origin);
        const why = await opts.gifts.check(b.box, fn, args);
        if (why) return send(res, 409, { error: why }, origin);
        const ok = opts.keeper.relay(b.box, fn, args);
        return send(res, ok ? 202 : 429, ok ? { data: { sending: true } } : { error: "busy, or sent moments ago: try again in a few minutes" }, origin);
      }

      if (url.pathname === "/onchain/grant") {
        if (!opts.grants) return send(res, 404, { error: "grants are not kept here" }, origin);
        if (grantLimited(req)) return send(res, 429, { error: "too many grants from this connection; try again later" }, origin);
        const rawAsk = (body as { hardFloor?: unknown } | null)?.hardFloor;
        const ask = rawAsk === undefined || rawAsk === null ? null : parseHardFloorAsk(rawAsk);
        if (ask && !opts.onchain) return send(res, 404, { error: "the on-chain core is not served here" }, origin);
        if (ask && opts.onchain?.held) return send(res, 503, { error: "Hard Floor is paused for on-chain options until the next book version" }, origin);
        const rawConv = (body as { usdcFuel?: unknown } | null)?.usdcFuel;
        const conversion = rawConv === undefined || rawConv === null ? undefined : parseConversion(rawConv);
        const g0 = await checkedGrant(body);
        if (conversion) {
          if (!token?.usdcFuel) return send(res, 404, { error: "fuel is not bought with USDC here" }, origin);
          if (g0.auth.salt.toLowerCase() !== conversionSalt(token.usdcFuel, conversion).toLowerCase()) {
            return send(res, 400, { error: "the grant was not signed for this USDC conversion" }, origin);
          }
        }
        const g = { ...g0, conversion };
        // With a conversion the salt commits to it, and the Hard Floor ask sits one level in.
        const askSalt = conversion ? conversion.inner : g.auth.salt;
        if (!ask) {
          const s = opts.grants.add(g, token!.deployment.fuel, Date.now());
          return send(res, 200, { data: grantView(s) }, origin);
        }
        // A smart wallet's grant is checked only by the chain: its Hard Floor goes by a signed request.
        if (g.unverified) return send(res, 400, { error: HARD_FLOOR_NEEDS_REQUEST }, origin);
        if (askSalt.toLowerCase() !== hardFloorSalt(ask.book, ask.account, ask.seed).toLowerCase()) {
          return send(res, 400, { error: "the grant was not signed for this Hard Floor ask" }, origin);
        }
        // Taken and on disk before anything else, so a restart can never take the same ask twice.
        if (!store.takeOnce(`grant:${g.digest}`, Number(g.auth.deadline) * 1000)) return send(res, 409, { error: "this grant has already asked for its Hard Floor" }, origin);
        await store.save();
        const s = opts.grants.add(g, token!.deployment.fuel, Date.now());
        // In the engine's lock, so an ask is never added under a tick that is working on the same option.
        const hf = opts.onchain!;
        const e = await runner.exclusiveCall(() => hf.request(g.auth.user, ask.book, { account: ask.account }, Date.now()));
        return send(res, 200, { data: { ...grantView(s), hardFloor: e } }, origin);
      }

      if (limits.offchainClosed && (url.pathname === "/agent" || url.pathname === "/positions")) {
        return send(res, 410, { error: "off-chain trading is closed: options now open on-chain, from your own wallet" }, origin);
      }

      if (url.pathname === "/agent") {
        const r = await signed<Record<string, never>>("agent", body);
        let rec = store.agent(r.user);
        if (!rec) {
          if (agentLimited(req)) return send(res, 429, { error: "too many new wallets from this connection; try again later" }, origin);
          const key = generatePrivateKey();
          rec = store.putAgent(r.user, privateKeyToAccount(key).address, key);
          await store.save();
        }
        // An approval that has ended or ends within 30 days is renewed with a fresh key (never the old address again).
        if (rec.approved && exchange.agentValidUntil) {
          const until = await exchange.agentValidUntil(r.user, rec.agent);
          if (until === undefined || (until !== null && until - Date.now() < RENEW_BEFORE_MS)) {
            if (!rec.next) {
              const key = generatePrivateKey();
              store.prepareRenewal(r.user, privateKeyToAccount(key).address, key, otherName(rec.name));
              await store.save();
            }
            const next = rec.next!;
            return send(res, 200, { data: { agent: next.agent, name: next.name, approved: false, renewing: true, network: exchange.network } }, origin);
          }
        }
        return send(res, 200, { data: { agent: rec.agent, name: rec.name ?? "yutori", approved: rec.approved, network: exchange.network } }, origin);
      }

      if (url.pathname === "/agent/check") {
        const r = await signed<Record<string, never>>("agent/check", body);
        const rec = store.agent(r.user);
        if (!rec) return send(res, 404, { error: "no agent yet" }, origin);
        if (rec.next && (await exchange.agentApproved(r.user, rec.next.agent))) {
          store.promoteRenewal(r.user);
          cache.delete(`until:${r.user.toLowerCase()}`);
        } else rec.approved = await exchange.agentApproved(r.user, rec.agent);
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
        // With the token on, the engine spends only what the trader signed for: a grant comes with the open.
        let grant: (SignedGrant & { digest: `0x${string}` }) | undefined;
        if (token) {
          const raw = (r.payload as { grant?: unknown }).grant;
          if (!raw) return send(res, 400, { error: "sign the fuel grant" }, origin);
          try {
            const g = await checkedGrant(raw, r.user);
            grant = { auth: g.auth, signature: g.signature, digest: g.digest };
          } catch (e) {
            const st = (e as { status?: number }).status;
            if (st && st !== 400) throw e;
            return send(res, 400, { error: `sign the fuel grant: ${(e as Error).message}` }, origin);
          }
          open.grant = grant;
        }
        if (exchange.network !== "paper") {
          const rec = store.agent(r.user);
          if (!rec?.approved) return send(res, 403, { error: "approve the agent key first" }, origin);
          // A position the user holds by hand in the same coin would be traded by the engine's orders.
          const own = await exchange.positionSize(r.user, open.coin);
          if (own !== null && own !== 0) {
            return send(res, 409, { error: `your account already holds ${own} ${open.symbol}; close it or use another account` }, origin);
          }
          // The agent key trades the option. It may run past the approval if the trader renews it on the way
          // (else the runner closes it before the approval ends), but not open on one about to end.
          const until = exchange.agentValidUntil ? await exchange.agentValidUntil(r.user, rec.agent) : null;
          if (until === undefined || (until !== null && until <= Date.now())) {
            return send(res, 403, { error: "your trading approval on Hyperliquid has ended; renew it in the terminal" }, origin);
          }
          if (until !== null && until - Date.now() < APPROVAL_CLOSE_BEFORE_MS + AGENT_OPEN_SPARE_MS) {
            return send(res, 403, { error: `your trading approval on Hyperliquid ends ${new Date(until).toISOString().slice(0, 10)}; renew it in the terminal first` }, origin);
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
            // The grant must cover the premium and at least the first day's fuel (the site signs the term's).
            const premium = open.hardFloor ? premiumTokens(open.budget, token.priceUsd) : 0;
            const firstDay = Math.min(fuelTokens(sized.units * mark, 24, token.priceUsd), fuelTokens(sized.units * mark, open.days * 24, token.priceUsd));
            if (!grant || grantTokens(grant, "premium") + 1e-9 < premium || grantTokens(grant, "burn") + 1e-9 < firstDay) {
              throw Object.assign(new Error("sign the fuel grant"), { status: 400 });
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

      // A Hard Floor ask withdrawn by its owner before anything was charged (the open failed or was cancelled).
      if (url.pathname === "/onchain/hard-floor/cancel") {
        if (!opts.onchain) return send(res, 404, { error: "the on-chain core is not served here" }, origin);
        const r = await signed<{ book?: string; id?: string; account?: string }>("onchain.hardFloor.cancel", body);
        // The nonce is kept before anything else, so a restart can never take the same request twice.
        await store.save();
        const { book, id, account } = r.payload ?? {};
        if (!book || !/^0x[0-9a-fA-F]{40}$/.test(book)) return send(res, 400, { error: "book is required" }, origin);
        const byId = typeof id === "string" && /^\d{1,20}$/.test(id);
        const byAccount = typeof account === "string" && /^0x[0-9a-fA-F]{40}$/.test(account);
        if (byId === byAccount) return send(res, 400, { error: "give the option's id, or the account" }, origin);
        // In the engine's lock: never between a tick's read of the ask and its premium.
        const hf = opts.onchain;
        const e = await runner.exclusiveCall(async () => hf.cancel(r.user, book as `0x${string}`, byId ? { id: BigInt(id!) } : { account: account as `0x${string}` }, Date.now()));
        return send(res, 200, { data: e }, origin);
      }

      // Hard Floor on an option of the on-chain core: asked for by its owner while it is being funded.
      if (url.pathname === "/onchain/hard-floor") {
        if (!opts.onchain) return send(res, 404, { error: "the on-chain core is not served here" }, origin);
        if (opts.onchain.held) return send(res, 503, { error: "Hard Floor is paused for on-chain options until the next book version" }, origin);
        const r = await signed<{ book?: string; id?: string; account?: string }>("onchain.hardFloor", body);
        await store.save();
        const { book, id, account } = r.payload ?? {};
        if (!book || !/^0x[0-9a-fA-F]{40}$/.test(book)) return send(res, 400, { error: "book is required" }, origin);
        const byId = typeof id === "string" && /^\d{1,20}$/.test(id);
        const byAccount = typeof account === "string" && /^0x[0-9a-fA-F]{40}$/.test(account);
        if (byId === byAccount) return send(res, 400, { error: "give the option's id, or the account whose next option it is" }, origin);
        // In the engine's lock, so an ask is never added under a tick that is working on the same option.
        const hf = opts.onchain;
        const e = await runner.exclusiveCall(() => hf.request(r.user, book as `0x${string}`, byId ? { id: BigInt(id!) } : { account: account as `0x${string}` }, Date.now()));
        return send(res, 200, { data: e }, origin);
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
      // A refusal may carry a code the page acts on (the rewards pool: pool_short, hour_full…).
      const { code, hourEnds } = e as { code?: unknown; hourEnds?: unknown };
      const extra = status !== 500 && typeof code === "string" ? { code, ...(typeof hourEnds === "number" ? { hourEnds } : {}) } : {};
      return send(res, status, { error: status === 500 ? "engine error" : (e as Error).message, ...extra }, origin);
    }
  });

  server.listen(opts.port);
  // The on-chain totals start reading at once, so the first visitor to the Stats page finds them.
  void opts.onchainStats?.get();
  return server;
}
