// Traders' signed fuel grants (YutoriFuel.Authorization). The engine can spend a trader's fuel only
// up to what the trader signed for: premiums, a term's reserve, burns. The site has the wallet sign
// a grant when it opens an option; the engine keeps it here and sends it to the fuel tank (anyone
// may) right before it needs the allowance, inside the trading lock like every Elysium step.
//
// Plain state plus one narrow interface (GrantToken): tested without a chain in test/grants.test.ts.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { encodeAbiParameters, encodePacked, formatEther, hashTypedData, keccak256, parseEther, toHex, verifyTypedData, type Hex, type LocalAccount } from "viem";

/** YutoriFuel.Authorization as the wallet signs it (contracts/test/helpers/grant.ts). */
export const AUTH_TYPES = {
  Authorization: [
    { name: "user", type: "address" },
    { name: "premium", type: "uint256" },
    { name: "reserve", type: "uint256" },
    { name: "burn", type: "uint256" },
    { name: "deadline", type: "uint64" },
    { name: "salt", type: "bytes32" },
  ],
} as const;

/** No chain id: a wallet on any network can sign it; the fuel tank's own address binds it. */
export const fuelDomain = (fuel: `0x${string}`) => ({ name: "yutori fuel", version: "1", verifyingContract: fuel }) as const;

export interface Authorization {
  user: `0x${string}`;
  premium: bigint;
  reserve: bigint;
  burn: bigint;
  /** Unix seconds. */
  deadline: bigint;
  salt: Hex;
}

/** A grant as the site sends it and as it is kept: amounts in wei and the deadline as decimal strings. */
export interface GrantJson {
  user: `0x${string}`;
  premium: string;
  reserve: string;
  burn: string;
  deadline: string;
  salt: Hex;
}

export interface SignedGrant {
  auth: GrantJson;
  signature: Hex;
}

export interface StoredGrant extends SignedGrant {
  digest: Hex;
  fuel: `0x${string}`;
  addedAt: number;
  /** A smart wallet's grant: not checked here, the chain checks it (ERC-1271). */
  unverified?: boolean;
  /** Sent without its receipt seen (ms): sent again later, which is safe (a used one reverts `Used`). */
  sentAt?: number;
  /** Fuel to buy with the trader's USDC (YutoriUsdcFuel) before the grant is used; gone once done. */
  conversion?: UsdcConversion;
}

/**
 * A grant that also buys fuel with the trader's USDC on Elysium (YutoriUsdcFuel.convert): its salt
 * is conversionSalt(usdcFuel, usdcIn, minYtr, inner), so the amounts are signed with the grant.
 */
export interface UsdcConversion {
  /** USDC to spend, 6 decimals, as a decimal string. */
  usdcIn: string;
  /** Fewest $YTR (wei) to accept, as a decimal string. */
  minYtr: string;
  /** What the salt would have been otherwise: random, or hardFloorSalt(…). */
  inner: Hex;
}

/** YutoriUsdcFuel.conversionSalt. */
export const conversionSalt = (usdcFuel: `0x${string}`, c: UsdcConversion): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes32" }],
      ["yutori usdc fuel", usdcFuel, BigInt(c.usdcIn), BigInt(c.minYtr), c.inner],
    ),
  );

/** At most this much USDC per conversion (6 decimals): $10,000. */
export const MAX_CONVERSION_USDC = 10_000_000_000n;

/** The shape of a `usdcFuel` field. Throws a 400. */
export function parseConversion(v: unknown): UsdcConversion {
  const c = v as Record<string, unknown> | null;
  if (!c || typeof c !== "object") throw bad("usdcFuel must be { usdcIn, minYtr, inner }");
  for (const k of ["usdcIn", "minYtr"] as const) if (!isUint(c[k]) || BigInt(c[k] as string) === 0n) throw bad(`usdcFuel.${k} must be a whole number above zero, as a decimal string`);
  if (BigInt(c.usdcIn as string) > MAX_CONVERSION_USDC) throw bad("usdcFuel.usdcIn is more than $10,000");
  if (typeof c.inner !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(c.inner)) throw bad("usdcFuel.inner must be 32 bytes of hex");
  return { usdcIn: String(c.usdcIn), minYtr: String(c.minYtr), inner: c.inner as Hex };
}

export type GrantKind = "premium" | "reserve" | "burn";
export interface Allowance {
  premium: number;
  reserve: number;
  burn: number;
}

/** The part of TokenChain grants need. */
export interface GrantToken {
  readonly deployment?: { fuel: `0x${string}` };
  allowanceOf(user: `0x${string}`): Promise<Allowance>;
  /** Idempotent: a grant already used counts as done. `waitMs` as for every send in the lock. */
  authorize(auth: Authorization, signature: Hex, waitMs?: number): Promise<string>;
  /** Buy fuel with the trader's USDC on a grant that asks for it. Idempotent like `authorize`. */
  convertUsdc?(auth: Authorization, signature: Hex, c: UsdcConversion, waitMs?: number): Promise<string>;
}

/** The USDC fuel contract refused a conversion for good: the price fell under the trader's minimum, or their USDC is not there. */
export const isConversionRefused = (e: unknown) => {
  const m = String((e as Error)?.message ?? e);
  return CONVERSION_REFUSED.some((r) => r.test(m));
};

/** The longest a grant may wait to be sent: the longest option (366 days) plus some. */
export const MAX_GRANT_DAYS = 400;
/** No single grant moves more than this many tokens of any kind. */
export const MAX_GRANT_TOKENS = 1e9;
/** Unused grants kept per trader. */
export const MAX_GRANTS_PER_USER = 20;
/** The site signs the engine's own figures plus this much, so a small price move still fits. */
export const GRANT_HEADROOM = 1.1;

const sel = (sig: string) => keccak256(toHex(sig)).slice(0, 10);
const matcher = (name: string) => {
  const re = new RegExp(`\\b${name}\\b|${sel(`${name}()`)}`);
  return (e: unknown) => re.test(String((e as Error)?.message ?? e));
};
/** The fuel tank refused a spend past what the trader signed for (not the same as out of fuel). */
export const isNotAllowed = matcher("NotAllowed");
export const isGrantUsed = matcher("Used");
export const isGrantExpired = matcher("Expired");
export const isBadGrantSignature = matcher("BadSignature");
const CONVERSION_REFUSED = [/\bShort\b/, new RegExp(sel("Short(uint256,uint256)")), /\bNotEnough\b/, new RegExp(sel("NotEnough()")), /\bBadSalt\b/, new RegExp(sel("BadSalt()"))];

export const toAuth = (j: GrantJson): Authorization => ({ user: j.user, premium: BigInt(j.premium), reserve: BigInt(j.reserve), burn: BigInt(j.burn), deadline: BigInt(j.deadline), salt: j.salt });

/** The digest the fuel tank keeps per grant (authorizationDigest): one grant counts once. */
export const grantDigest = (fuel: `0x${string}`, j: GrantJson): Hex => hashTypedData({ domain: fuelDomain(fuel), types: AUTH_TYPES, primaryType: "Authorization", message: toAuth(j) });

/**
 * A Hard Floor ask riding on a grant (POST /onchain/grant with `hardFloor`): the cover for the next
 * option on `account` in `book`. The grant commits to it in its salt (hardFloorSalt), so the ask is
 * signed with the grant: a grant read off the chain cannot be posted again with an ask added.
 */
export interface HardFloorAsk {
  book: `0x${string}`;
  account: `0x${string}`;
  /** 32 random bytes; the grant's salt is hardFloorSalt(book, account, seed). */
  seed: Hex;
}

/** The salt of a grant that asks for Hard Floor on `account`'s next option in `book`. */
export const hardFloorSalt = (book: `0x${string}`, account: `0x${string}`, seed: Hex): Hex =>
  keccak256(encodePacked(["string", "address", "address", "bytes32"], ["yutori hard floor", book, account, seed]));

/** POST /onchain/grant's answer to a Hard Floor ask on a smart wallet's grant (the site then asks by a signed request). */
export const HARD_FLOOR_NEEDS_REQUEST = "a smart wallet's grant is checked only on chain: ask for Hard Floor with a signed request";

/** The shape of a `hardFloor` field. Throws a 400. */
export function parseHardFloorAsk(v: unknown): HardFloorAsk {
  const a = v as Record<string, unknown> | null;
  if (!a || typeof a !== "object") throw bad("hardFloor must be { book, account, seed }");
  if (!isAddr(a.book)) throw bad("hardFloor.book must be an address");
  if (!isAddr(a.account)) throw bad("hardFloor.account must be an address");
  if (typeof a.seed !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(a.seed)) throw bad("hardFloor.seed must be 32 bytes of hex");
  return { book: a.book, account: a.account, seed: a.seed as Hex };
}

const tokensOf = (wei: string) => Number(formatEther(BigInt(wei)));
/** Tokens to wei for a grant, rounded up: a grant never falls short by a rounding. */
export const grantWei = (tokens: number): bigint => (tokens > 0 ? parseEther((Math.ceil(tokens * 1e9) / 1e9).toFixed(9)) : 0n);

/** Sign a grant as the site has a wallet sign it (scripts and tests; the site does the same in the browser). */
export async function signGrant(
  account: Pick<LocalAccount, "address" | "signTypedData">,
  fuel: `0x${string}`,
  /** Tokens, or wei as a bigint (as /onchain/grant-quote gives them). */
  amounts: { premium?: number | bigint; reserve?: number | bigint; burn?: number | bigint },
  deadline: number,
  /** Random unless given: hardFloorSalt(…) for a grant that asks for Hard Floor. */
  salt: Hex = toHex(randomBytes(32)),
): Promise<SignedGrant> {
  const w = (x?: number | bigint) => (typeof x === "bigint" ? x : grantWei(x ?? 0)).toString();
  const auth: GrantJson = {
    user: account.address,
    premium: w(amounts.premium),
    reserve: w(amounts.reserve),
    burn: w(amounts.burn),
    deadline: String(Math.floor(deadline)),
    salt,
  };
  const signature = await account.signTypedData({ domain: fuelDomain(fuel), types: AUTH_TYPES, primaryType: "Authorization", message: toAuth(auth) });
  return { auth, signature };
}
export const grantTokens = (g: SignedGrant, kind: GrantKind) => tokensOf(g.auth[kind]);

const bad = (m: string) => Object.assign(new Error(m), { status: 400 });
const isAddr = (v: unknown): v is `0x${string}` => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const isUint = (v: unknown) => (typeof v === "string" && /^\d{1,78}$/.test(v)) || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);

/** The shape of `{ auth, signature }`, with numbers taken as decimal strings. Throws a 400. */
export function parseGrant(body: unknown): SignedGrant {
  const b = body as { auth?: Record<string, unknown>; signature?: unknown } | null;
  const a = b?.auth;
  if (!a || typeof a !== "object") throw bad("auth is required");
  if (!isAddr(a.user)) throw bad("auth.user must be an address");
  for (const k of ["premium", "reserve", "burn", "deadline"] as const) if (!isUint(a[k])) throw bad(`auth.${k} must be a whole number as a decimal string`);
  if (typeof a.salt !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(a.salt)) throw bad("auth.salt must be 32 bytes of hex");
  // 65 bytes for a wallet key; a smart wallet's may be longer, never unbounded.
  if (typeof b!.signature !== "string" || !/^0x([0-9a-fA-F]{2}){1,2048}$/.test(b!.signature)) throw bad("signature must be hex");
  return {
    auth: { user: a.user, premium: String(a.premium), reserve: String(a.reserve), burn: String(a.burn), deadline: String(a.deadline), salt: a.salt as Hex },
    signature: b!.signature as Hex,
  };
}

/**
 * Whether a grant may be kept: not past its deadline, within sane bounds, and signed by its user
 * for this fuel tank. A wallet with code (a smart wallet) is not checked here: the chain checks it.
 */
export async function checkGrant(g: SignedGrant, fuel: `0x${string}`, nowMs: number, isContract?: (a: `0x${string}`) => Promise<boolean>): Promise<{ digest: Hex; unverified: boolean }> {
  const now = nowMs / 1000;
  const deadline = Number(g.auth.deadline);
  if (deadline <= now + 60) throw bad("the grant is past its deadline");
  if (deadline > now + MAX_GRANT_DAYS * 86_400) throw bad(`the grant's deadline is more than ${MAX_GRANT_DAYS} days out`);
  const amounts = (["premium", "reserve", "burn"] as const).map((k) => grantTokens(g, k));
  if (amounts.every((x) => x === 0)) throw bad("the grant allows nothing");
  if (amounts.some((x) => x > MAX_GRANT_TOKENS)) throw bad(`a grant moves at most ${MAX_GRANT_TOKENS} $YTR of each kind`);
  const digest = grantDigest(fuel, g.auth);
  const ok = await verifyTypedData({ address: g.auth.user, domain: fuelDomain(fuel), types: AUTH_TYPES, primaryType: "Authorization", message: toAuth(g.auth), signature: g.signature }).catch(() => false);
  if (ok) return { digest, unverified: false };
  if (isContract && (await isContract(g.auth.user))) return { digest, unverified: true };
  throw Object.assign(new Error("the signature is not the grant's user's"), { status: 400 });
}

/** Grants kept per trader until they are sent and used, or expire. */
export class GrantStore {
  private grants: Record<string, StoredGrant> = {};

  constructor(
    private readonly file?: string,
    private readonly alert?: (text: string) => void,
  ) {
    if (file && existsSync(file)) {
      try {
        this.grants = (JSON.parse(readFileSync(file, "utf8")) as { grants?: Record<string, StoredGrant> }).grants ?? {};
      } catch (e) {
        // Kept aside, never lost: the site asks the trader to sign again.
        renameSync(file, `${file}.broken-${Date.now()}`);
        alert?.(`grants file unreadable, kept aside and started over: ${(e as Error).message}`);
      }
    }
  }

  private save() {
    if (!this.file) return;
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ grants: this.grants }));
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** Used and expired grants leave. */
  prune(nowMs: number): boolean {
    let changed = false;
    for (const [k, g] of Object.entries(this.grants)) {
      if (Number(g.auth.deadline) * 1000 <= nowMs) {
        delete this.grants[k];
        changed = true;
      }
    }
    return changed;
  }

  /** Keep a checked grant (the same one twice is kept once). */
  add(g: SignedGrant & { digest: Hex; unverified?: boolean; conversion?: UsdcConversion }, fuel: `0x${string}`, nowMs: number): StoredGrant {
    const key = g.digest.toLowerCase();
    const known = this.grants[key];
    if (known) return known;
    this.prune(nowMs);
    const mine = this.list(g.auth.user).length;
    if (mine >= MAX_GRANTS_PER_USER) throw Object.assign(new Error(`at most ${MAX_GRANTS_PER_USER} unused grants per wallet`), { status: 429 });
    const s: StoredGrant = { auth: g.auth, signature: g.signature, digest: g.digest, fuel, addedAt: nowMs, ...(g.unverified ? { unverified: true } : {}), ...(g.conversion ? { conversion: g.conversion } : {}) };
    this.grants[key] = s;
    this.save();
    return s;
  }

  list(user?: string): StoredGrant[] {
    return Object.values(this.grants)
      .filter((g) => !user || g.auth.user.toLowerCase() === user.toLowerCase())
      .sort((a, b) => a.addedAt - b.addedAt);
  }

  /** Unused, unexpired grants of `user` for `fuel` that allow some of `kind`, oldest first. */
  usable(user: string, kind: GrantKind, nowMs: number, fuel?: string): StoredGrant[] {
    return this.list(user).filter((g) => Number(g.auth.deadline) * 1000 > nowMs && BigInt(g.auth[kind]) > 0n && (!fuel || g.fuel.toLowerCase() === fuel.toLowerCase()));
  }

  /** Sent and used (or found used), or refused for good: it leaves. */
  done(digest: string) {
    if (delete this.grants[digest.toLowerCase()]) this.save();
  }

  /** Grants of `user` whose USDC is still to be turned into fuel, oldest first. */
  toConvert(user: string, nowMs: number): StoredGrant[] {
    return this.list(user).filter((g) => g.conversion && Number(g.auth.deadline) * 1000 > nowMs);
  }

  /** The chain refused the conversion for good: it is dropped (the grant stays) and said so. */
  refused(digest: string, reason: string) {
    const g = this.grants[digest.toLowerCase()];
    if (!g?.conversion) return;
    this.alert?.(`USDC fuel for ${g.auth.user}: $${(Number(g.conversion.usdcIn) / 1e6).toFixed(2)} not converted (${reason.slice(0, 160)}); its option waits for fuel`);
    delete g.conversion;
    this.save();
  }

  /** The conversion went through (or never will): the grant stays, without it. */
  converted(digest: string) {
    const g = this.grants[digest.toLowerCase()];
    if (!g?.conversion) return;
    delete g.conversion;
    this.save();
  }

  sent(digest: string, nowMs: number) {
    const g = this.grants[digest.toLowerCase()];
    if (!g) return;
    g.sentAt = nowMs;
    this.save();
  }
}

/** The time and sends one locked pass has left (onchain.ts ChainBudget). */
interface Budget {
  until: number;
  sends: number;
}

export type AllowanceResult =
  | { state: "ok"; have: number }
  /** No grant left to send that would make it enough. */
  | { state: "none"; have: number }
  /** A grant went out without its receipt seen: read again next pass. */
  | { state: "sent"; have: number }
  /** Out of time or sends this pass. */
  | { state: "budget"; have: number };

/**
 * Make the trader's `kind` allowance at least `need` tokens, sending their kept grants (oldest first)
 * until it is. Each send counts against the pass's budget. A grant the tank already used counts as
 * sent; one past its deadline or wrongly signed is dropped.
 */
export async function ensureAllowance(
  token: GrantToken,
  sources: { store?: GrantStore | null; own?: (SignedGrant & { digest?: Hex })[] },
  user: `0x${string}`,
  kind: GrantKind,
  need: number,
  nowMs: number,
  budget?: Budget,
  onDone?: (g: SignedGrant) => void,
  /** A conversion the chain refused for good (price under the trader's minimum, USDC gone). */
  onRefused?: (g: StoredGrant, e: unknown) => void,
): Promise<AllowanceResult> {
  const fuel = token.deployment?.fuel;
  // First the trader's USDC becomes fuel, for every grant that asks: the fuel must be in the tank
  // before the engine sets any aside, whether or not this grant's allowance is needed yet.
  if (token.convertUsdc && sources.store) {
    for (const g of sources.store.toConvert(user, nowMs)) {
      if (budget && (budget.sends <= 0 || Date.now() >= budget.until)) return { state: "budget", have: (await token.allowanceOf(user))[kind] };
      if (budget) budget.sends--;
      try {
        await token.convertUsdc(toAuth(g.auth), g.signature, g.conversion!, budget ? Math.max(1_000, budget.until - Date.now()) : undefined);
      } catch (e) {
        if ((e as { sentHash?: string })?.sentHash) return { state: "sent", have: (await token.allowanceOf(user))[kind] };
        const reverted = isConversionRefused(e) || isGrantExpired(e) || isBadGrantSignature(e) || /\breverted\b/i.test(String((e as Error)?.message ?? e));
        if (!reverted) throw e;
        onRefused?.(g, e);
        sources.store.refused(g.digest, String((e as Error)?.message ?? e).split("\n")[0]!);
        continue;
      }
      sources.store.converted(g.digest);
    }
  }
  const tried = new Set<string>();
  for (;;) {
    const have = (await token.allowanceOf(user))[kind];
    // A hair under is enough: the tank compares wei, and the send says so if it is not.
    if (have + 1e-9 >= need) return { state: "ok", have };
    const own = (sources.own ?? []).filter((g) => BigInt(g.auth[kind]) > 0n && Number(g.auth.deadline) * 1000 > nowMs);
    const kept = sources.store?.usable(user, kind, nowMs, fuel) ?? [];
    const next = [...own, ...kept].find((g) => !tried.has(g.signature.toLowerCase()));
    if (!next) return { state: "none", have };
    if (budget && (budget.sends <= 0 || Date.now() >= budget.until)) return { state: "budget", have };
    tried.add(next.signature.toLowerCase());
    if (budget) budget.sends--;
    const digest = "digest" in next && next.digest ? next.digest : null;
    try {
      await token.authorize(toAuth(next.auth), next.signature, budget ? Math.max(1_000, budget.until - Date.now()) : undefined);
    } catch (e) {
      if ((e as { sentHash?: string })?.sentHash) {
        if (digest) sources.store?.sent(digest, nowMs);
        return { state: "sent", have };
      }
      if (!isGrantExpired(e) && !isBadGrantSignature(e)) throw e;
      // Never usable: dropped, and the next one is tried.
    }
    if (digest) sources.store?.done(digest);
    onDone?.(next);
  }
}
