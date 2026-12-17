// Integrator referrals. A developer (a bot, a wallet, a community site) makes a code; a trader who
// comes with it signs once and is theirs for good (the first code wins, never their own). From
// then on a share of the book's open fee on that trader's options (FeePaid events on the books) is
// the integrator's, turned into HYPE at the price of the moment and added up. The integrator claims
// it from a referral pool: a second YutoriRewards on Elysium, same code, its own address and its
// own HYPE, so the traders' rewards pool is never touched. The engine signs the voucher (the total
// earned so far); the pool pays what that adds to what was taken before. No contract changed.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createPublicClient, parseAbiItem, type PublicClient } from "viem";

import { BOOK_ABI, MULTICALL3 } from "./onchain.js";
import { POOL_VERSION, REWARDS_ABI } from "./rewards.js";
import type { Hex } from "./rewards-voucher.js";
import { rpcHttp } from "./rpc.js";

/** The inviter's share of the open fee, until the admin sets another (bps of the fee). The rest of a
 *  referred trader's fee, and all of everyone else's, goes to buying back and burning $YTR. */
export const DEFAULT_SHARE_BPS = 5_000;
/** The most the admin can give: half the fee. */
export const MAX_SHARE_BPS = 5_000;
/** The book's open fee: 0.05% of the size (BookOps.FEE_BPS). */
const FEE_RATE = 0.0005;
/** Log ranges the RPCs accept. */
const LOG_STEP = 1_000n;
/** Blocks a book's first scan reads back (HyperEVM's small blocks: about an hour). */
const FIRST_LOOKBACK = 3_600n;
/** Below this a claim is not worth its gas. */
export const MIN_CLAIM_WEI = 10n ** 14n; // 0.0001 HYPE

const fail = (status: number, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { status, ...extra });

/** A code: 3 to 20 of a-z, 0-9 and "-", not at either end. */
export function checkCode(raw: unknown): string {
  const c = String(raw ?? "").trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{1,18})[a-z0-9]$/.test(c)) throw fail(400, "a code is 3 to 20 letters, digits or dashes");
  return c;
}

/** An option's open fee, paired with its Opened event (the same transaction): option accounts are reused. */
export interface FeeLog {
  id: number;
  owner: string;
  /** Seconds: the option's openedAt. */
  openedAt: number;
  /** USD·1e6. */
  fee: bigint;
}

/** What the module reads on HyperEVM (the books) and on Elysium (the pool); a fake in tests. */
export interface ReferralChain {
  /** The newest block the logs node surely has. */
  latest(): Promise<bigint>;
  fees(book: Hex, from: bigint, to: bigint): Promise<FeeLog[]>;
}
export interface PoolChain {
  claimed(pool: Hex, w: Hex): Promise<bigint>;
  state(pool: Hex): Promise<{ balance: bigint; hourLeft: bigint; windowEnds: number; paused: boolean; claims: number; claimedTotal: bigint; hourBps: number; current: boolean }>;
  /** owner, signer and EIP-712 version of a pool. */
  identity(pool: Hex): Promise<{ owner: string; signer: string; version: string }>;
}

interface Referred {
  feesUsd: number;
  options: number;
}
interface Integrator {
  code: string;
  at: number;
  /** HYPE earned so far, wei. */
  wei: string;
  usd: number;
  traders: Record<string, Referred>;
}
interface State {
  contract?: Hex | null;
  shareBps: number;
  codes: Record<string, string>; // code → integrator
  integrators: Record<string, Integrator>;
  bound: Record<string, { code: string; at: number }>; // trader → code, since (ms)
  scan: Record<string, string>; // book → next block to read
  vouchers: number;
  /** Per integrator, what earlier referral pools paid it (wei): a new pool pays only the rest. */
  paid: Record<string, string>;
}

export function referrals(opts: {
  file: string;
  books: Hex[];
  chain: ReferralChain;
  pool: PoolChain;
  chainId: number;
  hypeUsd: () => Promise<number>;
  sign: (pool: Hex, chainId: number, account: Hex, amount: bigint, deadline: bigint) => Promise<Hex>;
  operator: () => string | null;
  /** The traders' rewards pool: never this one too (one claimed[] slot for two totals). */
  forbid?: () => string | null;
  now?: () => number;
  log?: (s: string) => void;
}) {
  const now = opts.now ?? Date.now;
  let state: State = { contract: null, shareBps: DEFAULT_SHARE_BPS, codes: {}, integrators: {}, bound: {}, scan: {}, vouchers: 0, paid: {} };
  try {
    if (existsSync(opts.file)) state = { ...state, ...(JSON.parse(readFileSync(opts.file, "utf8")) as Partial<State>) };
  } catch (e) {
    opts.log?.(`could not read ${opts.file}: ${(e as Error).message}`);
  }
  state.paid ??= {};
  const save = () => {
    const tmp = `${opts.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, opts.file);
  };

  let running = false;
  let lastPass = { at: 0, error: null as string | null };

  let lastChain: { contract: string; at: number; v: object } | null = null;
  const lastVoucher = new Map<string, number>();
  const claimCache = new Map<string, { v: bigint; at: number }>();
  const claimedOf = async (w: string, fresh = false) => {
    const c = claimCache.get(w);
    if (c && !fresh && now() - c.at < 30_000) return c.v;
    const v = await opts.pool.claimed(state.contract!, w as Hex);
    claimCache.set(w, { v, at: now() });
    return v;
  };
  let poolCache: { at: number; s: Awaited<ReturnType<PoolChain["state"]>> } | null = null;
  const pool = async (fresh = false) => {
    if (poolCache && !fresh && now() - poolCache.at < 15_000) return poolCache.s;
    const s = await opts.pool.state(state.contract!);
    poolCache = { at: now(), s };
    return s;
  };

  /** What this pool's vouchers total for `w`: earned, less what earlier pools paid. */
  const owedHere = (w: string) => {
    const it = state.integrators[w];
    const v = (it ? BigInt(it.wei) : 0n) - BigInt(state.paid[w] ?? "0");
    return v > 0n ? v : 0n;
  };

  const credit = (owner: string, openedAt: number, feeUsd: number, hype: number) => {
    const b = state.bound[owner];
    // Only options opened once the trader was bound.
    // (Block time is whole seconds: an option in the second of the binding counts.)
    if (!b || (openedAt + 1) * 1000 <= b.at) return;
    const who = state.codes[b.code];
    const it = who ? state.integrators[who] : undefined;
    if (!it) return;
    const usd = (feeUsd * state.shareBps) / 10_000;
    it.wei = (BigInt(it.wei) + BigInt(Math.floor((usd / hype) * 1e18))).toString();
    it.usd += usd;
    const t = (it.traders[owner] ??= { feesUsd: 0, options: 0 });
    t.feesUsd += feeUsd;
    t.options++;
  };

  return {
    get contract() {
      return state.contract ?? null;
    },
    get shareBps() {
      return state.shareBps;
    },

    /** A wallet's own code: the one it asked for, or a new random one. One code per wallet, for good. */
    create(wallet: string, want?: unknown) {
      const w = wallet.toLowerCase();
      const have = state.integrators[w];
      if (have) return { code: have.code };
      const code = want === undefined || want === "" ? randomBytes(5).toString("hex") : checkCode(want);
      if (state.codes[code]) throw fail(409, "that code is taken: try another");
      state.codes[code] = w;
      state.integrators[w] = { code, at: now(), wei: "0", usd: 0, traders: {} };
      save();
      return { code };
    },

    /** A trader comes with a code. The first code wins and stays; never their own. */
    bind(trader: string, raw: unknown) {
      const w = trader.toLowerCase();
      const code = checkCode(raw);
      const have = state.bound[w];
      if (have) return { code: have.code, already: have.code !== code };
      const who = state.codes[code];
      if (!who) throw fail(404, "no such code");
      if (who === w) throw fail(400, "that is your own code");
      state.bound[w] = { code, at: now() };
      save();
      return { code, already: false };
    },

    /** One pass: new options learnt, new open fees read, the integrators' share added. */
    async tick() {
      if (running) return;
      running = true;
      try {
        if (!Object.keys(state.bound).length) {
          // Nobody referred yet: only move the scan's start up, nothing to read.
          const latest = await opts.chain.latest();
          for (const book of opts.books) state.scan[book.toLowerCase()] = (latest + 1n).toString();
          save();
          return;
        }
        const latest = await opts.chain.latest();
        const hype = await opts.hypeUsd();
        if (!(hype > 0)) throw new Error("no HYPE price");
        for (const book of opts.books) {
          const key = book.toLowerCase();
          // A first scan looks back a little: a trader bound before it still has every fee counted
          // (an option opened before its binding never counts anyway).
          let from = state.scan[key] !== undefined ? BigInt(state.scan[key]!) : latest > FIRST_LOOKBACK ? latest - FIRST_LOOKBACK : 0n;
          while (from <= latest) {
            const to = from + LOG_STEP - 1n > latest ? latest : from + LOG_STEP - 1n;
            for (const f of await opts.chain.fees(book, from, to)) credit(f.owner.toLowerCase(), f.openedAt, Number(f.fee) / 1e6, hype);
            from = to + 1n;
            // Fees and where the scan got to are kept together: none counted twice after a restart.
            state.scan[key] = from.toString();
            save();
          }
          state.scan[key] = from.toString();
        }
        save();
        lastPass = { at: now(), error: null };
      } catch (e) {
        lastPass = { at: now(), error: (e as Error).message.split("\n")[0] ?? "failed" };
        opts.log?.(`referral pass failed: ${lastPass.error}`);
      } finally {
        running = false;
      }
    },

    /** A wallet's side of it: its code and what it earned, and who referred it. */
    async status(user: string) {
      const w = user.toLowerCase();
      const it = state.integrators[w];
      const earned = it ? BigInt(it.wei) : 0n;
      const before = BigInt(state.paid[w] ?? "0");
      const owed = owedHere(w);
      const contract = state.contract ?? null;
      // Fresh for a while after a voucher: a claim just sent must not show as still due.
      const recent = now() - (lastVoucher.get(w) ?? 0) < 180_000;
      let claimedHere = 0n;
      let readFailed = false;
      if (contract && owed > 0n) claimedHere = await claimedOf(w, recent).catch(() => ((readFailed = true), 0n));
      const due = readFailed ? 0n : owed > claimedHere ? owed - claimedHere : 0n;
      const p = contract && due > 0n ? await pool(recent).catch(() => null) : null;
      // A claim pays what the pool can now: its balance and this hour's share cap it, the rest waits.
      const claimNow = p ? [due, p.balance, p.hourLeft].reduce((a, b) => (a < b ? a : b)) : 0n;
      const traders = it
        ? Object.entries(it.traders)
            .map(([t, r]) => ({ wallet: `${t.slice(0, 6)}…${t.slice(-4)}`, options: r.options, feesUsd: r.feesUsd, volumeUsd: r.feesUsd / FEE_RATE }))
            .sort((a, b) => b.feesUsd - a.feesUsd)
        : [];
      const joined = it ? Object.values(state.bound).filter((b) => b.code === it.code).length : 0;
      const enough = due >= MIN_CLAIM_WEI;
      return {
        contract,
        chainId: opts.chainId,
        shareBps: state.shareBps,
        code: it?.code ?? null,
        referredBy: state.bound[w]?.code ?? null,
        joined,
        traders,
        volumeUsd: traders.reduce((s, t) => s + t.volumeUsd, 0),
        feesUsd: traders.reduce((s, t) => s + t.feesUsd, 0),
        earnedUsd: it?.usd ?? 0,
        earnedWei: earned.toString(),
        claimedWei: (before + claimedHere).toString(),
        claimableWei: due.toString(),
        /** What a claim now pays (the pool's balance and hourly cap); the rest stays for later. */
        claimNowWei: claimNow.toString(),
        minClaimWei: MIN_CLAIM_WEI.toString(),
        /** The pool could not be read: nothing to claim shown until it can. */
        readFailed: readFailed || (!!contract && due > 0n && !p),
        poolShort: !!p && enough && p.balance < MIN_CLAIM_WEI,
        hourFull: !!p && enough && p.balance >= MIN_CLAIM_WEI && p.hourLeft < MIN_CLAIM_WEI,
        hourEnds: p && p.hourLeft < due ? p.windowEnds : null,
        paused: !!p && (p.paused || !p.current),
      };
    },

    /** The engine's signature that lets an integrator take what it earned (valid ten minutes). */
    async voucher(user: string) {
      const contract = state.contract;
      if (!contract) throw fail(404, "no referral pool yet");
      const w = user.toLowerCase();
      const it = state.integrators[w];
      if (!it) throw fail(404, "no referral code for this wallet");
      // Stamped only once a voucher is signed: nobody can keep another wallet waiting by asking for it.
      if (now() - (lastVoucher.get(w) ?? 0) < 5_000) throw fail(429, "one moment, try again");
      const owed = owedHere(w);
      const claimed = await claimedOf(w, true);
      const due = owed > claimed ? owed - claimed : 0n;
      if (due < MIN_CLAIM_WEI) throw fail(400, "nothing to claim yet");
      const p = await pool(true);
      if (p.paused || !p.current) throw fail(409, "Claims are paused for a moment.", { code: "paused" });
      const pay = [due, p.balance, p.hourLeft].reduce((a, b) => (a < b ? a : b));
      if (p.balance < MIN_CLAIM_WEI) throw fail(409, "HYPE will be added to the referral pool soon. What you earned is kept.", { code: "pool_short" });
      if (pay < MIN_CLAIM_WEI) throw fail(409, "This hour's share of the pool is paid out. Claims open again soon.", { code: "hour_full", hourEnds: p.windowEnds });
      // Vouchers add up: this one pays `pay`, a later one the rest.
      const total = claimed + pay;
      const deadline = BigInt(Math.floor(now() / 1000) + 600);
      const signature = await opts.sign(contract, opts.chainId, w as Hex, total, deadline);
      lastVoucher.set(w, now());
      if (lastVoucher.size > 50_000) lastVoucher.clear();
      state.vouchers++;
      save();
      return { contract, amountWei: total.toString(), payWei: pay.toString(), deadline: deadline.toString(), signature };
    },

    setShare(bps: unknown) {
      const v = Number(bps);
      if (!Number.isInteger(v) || v < 0 || v > MAX_SHARE_BPS) throw fail(400, `share: whole bps, 0 to ${MAX_SHARE_BPS}`);
      state.shareBps = v;
      save();
      return { shareBps: v };
    },

    /** Point the engine at a deployed referral pool: owned by the admin, signed for by the engine. */
    async setContract(address: Hex, owner: string) {
      const id = await opts.pool.identity(address).catch(() => {
        throw fail(400, "no YutoriRewards at that address on this chain");
      });
      if (id.owner.toLowerCase() !== owner.toLowerCase()) throw fail(400, `its owner is ${id.owner}, not the admin wallet`);
      if (id.version !== POOL_VERSION) throw fail(400, "an older pool: deploy the current one");
      const op = opts.operator();
      if (!op || id.signer.toLowerCase() !== op.toLowerCase()) throw fail(400, `its signer is ${id.signer}, not the engine's wallet ${op ?? "(none)"}`);
      if (opts.forbid?.()?.toLowerCase() === address.toLowerCase()) throw fail(400, "that is the traders' rewards pool: deploy a separate referral pool");
      const old = state.contract;
      if (old && old.toLowerCase() === address.toLowerCase()) return { contract: address };
      // A new pool pays only what the old one did not: what each integrator took there is kept.
      if (old) {
        const taken = await Promise.all(Object.keys(state.integrators).map(async (w) => [w, await opts.pool.claimed(old, w as Hex)] as const)).catch(() => {
          throw fail(503, "could not read the old pool's claims: try again");
        });
        for (const [w, v] of taken) if (v > 0n) state.paid[w] = (BigInt(state.paid[w] ?? "0") + v).toString();
      }
      state.contract = address;
      poolCache = null;
      claimCache.clear();
      save();
      return { contract: address };
    },

    /** Everything inviters earned so far, in HYPE wei (the buy & burn rounds pay it into the pool). */
    earnedWei(): bigint {
      return Object.values(state.integrators).reduce((t, it) => t + BigInt(it.wei), 0n);
    },

    /** Everything, for the admin page. */
    async report() {
      const contract = state.contract ?? null;
      const read = contract
        ? await pool(true)
            .then((p) => ({
              balanceWei: p.balance.toString(),
              hourLeftWei: p.hourLeft.toString(),
              windowEnds: p.windowEnds,
              hourBps: p.hourBps,
              paused: p.paused,
              outdated: !p.current,
              claims: p.claims,
              claimedWei: p.claimedTotal.toString(),
            }))
            .catch((e: Error) => ({ error: e.message.split("\n")[0]! }))
        : null;
      // A public RPC that fails now and then: the last good read stays shown, marked with when it was read.
      if (read && !("error" in read)) lastChain = { contract: contract!, at: Date.now(), v: read };
      const chain = read && "error" in read && lastChain?.contract === contract ? { ...lastChain.v, readAt: lastChain.at, stale: read.error } : read;
      const list = Object.entries(state.integrators).map(([w, it]) => ({
        wallet: w,
        code: it.code,
        joined: Object.values(state.bound).filter((b) => b.code === it.code).length,
        traders: Object.keys(it.traders).length,
        feesUsd: Object.values(it.traders).reduce((s, t) => s + t.feesUsd, 0),
        earnedUsd: it.usd,
        earnedWei: it.wei,
      }));
      return {
        contract,
        chainId: opts.chainId,
        operator: opts.operator(),
        shareBps: state.shareBps,
        chain,
        codes: list.length,
        bound: Object.keys(state.bound).length,
        earnedWei: list.reduce((s, x) => s + BigInt(x.earnedWei), 0n).toString(),
        earnedUsd: list.reduce((s, x) => s + x.earnedUsd, 0),
        vouchers: state.vouchers,
        lastPass,
        top: list.sort((a, b) => b.earnedUsd - a.earnedUsd || b.joined - a.joined).slice(0, 50),
      };
    },
  };
}

export type Referrals = ReturnType<typeof referrals>;

const FEE_PAID = parseAbiItem("event FeePaid(address indexed account, uint256 fee)");
const OPENED = parseAbiItem(
  "event Opened(uint256 indexed id, address indexed owner, address account, uint32 marketId, bool isCall, uint256 strike, uint256 units, uint256 vol, uint64 expiry, uint256 budget, uint256 need)",
);

/** The books on HyperEVM: options in multicalls, FeePaid events from a node that serves logs. */
export function hyperEvmReferralChain(rpc: string, logsRpc = rpc): ReferralChain {
  const pub = createPublicClient({ transport: rpcHttp(rpc, { timeout: 10_000, retryCount: 2 }) }) as PublicClient;
  const logs = createPublicClient({ transport: rpcHttp(logsRpc, { timeout: 10_000, retryCount: 6, retryDelay: 2_000 }) }) as PublicClient;
  return {
    // A few blocks behind the logs node's own head: a node behind would answer [] for blocks it has not seen.
    latest: async () => (await logs.getBlockNumber()) - 5n,
    async fees(book, fromBlock, toBlock) {
      const found = await logs.getLogs({ address: book, events: [OPENED, FEE_PAID], fromBlock, toBlock });
      // Each fee with the option opened in the same transaction on the same account.
      const opened = new Map<string, { id: bigint; owner: string }>();
      for (const l of found) if (l.eventName === "Opened") opened.set(`${l.transactionHash}:${l.args.account!.toLowerCase()}`, { id: l.args.id!, owner: l.args.owner! });
      const paid = found
        .filter((l) => l.eventName === "FeePaid")
        .map((l) => {
          const a = l.eventName === "FeePaid" ? l.args : null;
          const o = opened.get(`${l.transactionHash}:${a!.account!.toLowerCase()}`);
          if (!o) throw new Error(`a fee in ${l.transactionHash} with no Opened next to it`);
          return { ...o, fee: a!.fee ?? 0n };
        });
      if (!paid.length) return [];
      // Each option's openedAt (allowFailure off: a node behind throws, the pass is tried again).
      const all = await pub.multicall({
        contracts: paid.map((f) => ({ address: book, abi: BOOK_ABI, functionName: "option", args: [f.id] }) as const),
        allowFailure: false,
        multicallAddress: MULTICALL3,
      });
      return paid.map((f, i) => {
        const o = all[i]!;
        if (o.owner.toLowerCase() !== f.owner.toLowerCase()) throw new Error(`option ${f.id} read back with another owner`);
        return { id: Number(f.id), owner: f.owner, openedAt: Number(o.openedAt), fee: f.fee };
      });
    },
  };
}

/** The referral pool on Elysium (a YutoriRewards). */
export function elysiumReferralPool(rpc: string, client?: PublicClient): PoolChain {
  const c = client ?? (createPublicClient({ transport: rpcHttp(rpc, { timeout: 10_000, retryCount: 3, retryDelay: 500 }) }) as PublicClient);
  const read = <F extends "paused" | "signer" | "owner" | "hourLeft" | "windowEnds" | "hourBps" | "claimedTotal" | "claims">(address: Hex, functionName: F) =>
    c.readContract({ address, abi: REWARDS_ABI, functionName });
  return {
    claimed: (pool, w) => c.readContract({ address: pool, abi: REWARDS_ABI, functionName: "claimed", args: [w] }),
    async state(pool) {
      const [balance, hourLeft, windowEnds, paused, claims, claimedTotal, hourBps, domain] = await Promise.all([
        c.getBalance({ address: pool }),
        read(pool, "hourLeft"),
        read(pool, "windowEnds"),
        read(pool, "paused"),
        read(pool, "claims"),
        read(pool, "claimedTotal"),
        read(pool, "hourBps"),
        c.readContract({ address: pool, abi: REWARDS_ABI, functionName: "eip712Domain" }),
      ]);
      return { balance, hourLeft, windowEnds: Number(windowEnds) * 1000, paused, claims: Number(claims), claimedTotal, hourBps: Number(hourBps), current: domain[2] === POOL_VERSION };
    },
    async identity(pool) {
      const [owner, signer, domain] = await Promise.all([read(pool, "owner"), read(pool, "signer"), c.readContract({ address: pool, abi: REWARDS_ABI, functionName: "eip712Domain" })]);
      return { owner, signer, version: domain[2] };
    },
  };
}
