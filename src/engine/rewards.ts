// The traders' rewards pool (YutoriRewards on Elysium). Traders do tasks on the terminal and earn
// points; points reach stations; each station is worth some HYPE. Every task is checked by the
// engine from the options in the books (promo.ts: every option opened since the start counts), never from the trader's device. Stations add up: when a trader presses Claim the
// engine signs a voucher for the HYPE of every station they reached, all together, and the pool
// pays them at once what that adds to what they took before. A claim at each station, or several
// stations in one. Only the first
// `maxClaims` wallets can claim: the engine is the pool's only signer, so it holds a spot for every
// voucher it signs (until the voucher expires) and signs none once the spots are taken. Nobody can take HYPE
// out of the pool but traders; the contract caps what it pays in an hour.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createPublicClient, parseAbi, parseEther, type PublicClient } from "viem";

import type { Counted, Promo } from "./promo.js";
import type { Hex } from "./rewards-voucher.js";
import { rpcHttp } from "./rpc.js";

export const REWARDS_ABI = parseAbi([
  "function signer() view returns (address)",
  "function owner() view returns (address)",
  "function paused() view returns (bool)",
  "function hourBps() view returns (uint256)",
  "function hourLeft() view returns (uint256)",
  "function windowEnds() view returns (uint256)",
  "function claimedTotal() view returns (uint256)",
  "function claims() view returns (uint256)",
  "function claimed(address) view returns (uint256)",
  "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)",
]);

/** The pool version whose vouchers the engine signs (stations add up). An older pool takes no claims. */
export const POOL_VERSION = "2";

export const TASKS = {
  first: "Open your first option",
  call: "Open a Call",
  put: "Open a Put",
  floor: "Open with Hard Floor",
  early: "Close an option early",
  profit: "Close an option in profit",
  markets3: "Trade 3 markets",
  markets5: "Trade 5 markets",
} as const;
export type TaskId = keyof typeof TASKS;

export interface Program {
  /** Points for each one-off task; 0 turns it off. */
  tasks: Record<TaskId, number>;
  /** Points for every counted option, up to `max`. */
  perOption: { pts: number; max: number };
  /** One point for every `usd` of notional, up to `max`. */
  perNotional: { usd: number; max: number };
  /** Rising stations: reaching `pts` (with at least `minOptions` counted options) is worth `hype`. */
  stations: { pts: number; hype: string; minOptions: number }[];
  /** Only the first this many wallets can claim; 0: no limit. */
  maxClaims: number;
}

export const DEFAULT_PROGRAM: Program = {
  tasks: { first: 50, call: 50, put: 50, floor: 75, early: 50, profit: 75, markets3: 75, markets5: 100 },
  perOption: { pts: 10, max: 300 },
  perNotional: { usd: 20, max: 200 },
  stations: [
    { pts: 100, hype: "0.033", minOptions: 3 },
    { pts: 300, hype: "0.05", minOptions: 8 },
    { pts: 700, hype: "0.1", minOptions: 20 },
  ],
  maxClaims: 50,
};

/** The first stations (0.1 / 0.15 / 0.3 HYPE), cut to a third: a pool still on them moves to the new ones once. */
const FIRST_STATIONS = JSON.stringify([
  { pts: 100, hype: "0.1", minOptions: 3 },
  { pts: 300, hype: "0.15", minOptions: 8 },
  { pts: 700, hype: "0.3", minOptions: 20 },
]);
const PROGRAM_VERSION = 2;

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const whole = (v: unknown, max: number) => Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= max;

/** A program from the admin page, checked: whole points, stations rising, amounts above zero. */
export function checkProgram(p: unknown): Program {
  const x = p as Partial<Program>;
  if (!x || typeof x !== "object") throw fail(400, "program required");
  const tasks = {} as Record<TaskId, number>;
  for (const id of Object.keys(TASKS) as TaskId[]) {
    const v = x.tasks?.[id] ?? 0;
    if (!whole(v, 100_000)) throw fail(400, `${id}: whole points, 0 to 100000`);
    tasks[id] = Number(v);
  }
  if (!whole(x.perOption?.pts, 100_000) || !whole(x.perOption?.max, 1_000_000)) throw fail(400, "perOption: whole pts and max");
  if (!whole(x.perNotional?.usd, 1_000_000) || Number(x.perNotional?.usd) < 1 || !whole(x.perNotional?.max, 1_000_000))
    throw fail(400, "perNotional: usd ≥ 1 and a whole max");
  if (!Array.isArray(x.stations) || x.stations.length === 0 || x.stations.length > 20) throw fail(400, "stations: 1 to 20");
  let lastPts = 0;
  let lastHype = 0n;
  const stations = x.stations.map((s, i) => {
    const pts = Number(s?.pts);
    const hype = String(s?.hype ?? "");
    const minOptions = Number(s?.minOptions ?? 0);
    if (!Number.isInteger(pts) || pts <= lastPts || pts > 10_000_000) throw fail(400, `station ${i + 1}: more points than the one before`);
    if (!/^\d+(\.\d{1,18})?$/.test(hype) || parseEther(hype) <= lastHype) throw fail(400, `station ${i + 1}: more HYPE than the one before`);
    if (!whole(minOptions, 100_000)) throw fail(400, `station ${i + 1}: minOptions a whole number`);
    lastPts = pts;
    lastHype = parseEther(hype);
    return { pts, hype, minOptions };
  });
  const maxClaims = x.maxClaims ?? DEFAULT_PROGRAM.maxClaims;
  if (!whole(maxClaims, 1_000_000)) throw fail(400, "maxClaims: a whole number, 0 for no limit");
  return {
    tasks,
    maxClaims: Number(maxClaims),
    perOption: { pts: Number(x.perOption!.pts), max: Number(x.perOption!.max) },
    perNotional: { usd: Number(x.perNotional!.usd), max: Number(x.perNotional!.max) },
    stations,
  };
}

/** A wallet's points from its counted options, task by task. */
export function score(options: Counted[], p: Program) {
  const markets = new Set(options.map((o) => `${o.book}:${o.marketId}`)).size;
  const done: Record<TaskId, boolean> = {
    first: options.length >= 1,
    // A plain call and a plain put: a shape counts for the other tasks only.
    call: options.some((o) => !o.shape && o.isCall),
    put: options.some((o) => !o.shape && !o.isCall),
    floor: options.some((o) => o.floor),
    early: options.some((o) => o.closedEarly),
    profit: options.some((o) => (o.resultUsd ?? 0) > 0),
    markets3: markets >= 3,
    markets5: markets >= 5,
  };
  const notional = options.reduce((s, o) => s + o.notionalUsd, 0);
  const tasks = [
    ...(Object.keys(TASKS) as TaskId[])
      .filter((id) => p.tasks[id] > 0)
      .map((id) => ({ id: id as string, label: TASKS[id] as string, pts: p.tasks[id], got: done[id] ? p.tasks[id] : 0, upTo: false })),
    ...(p.perOption.max > 0 && p.perOption.pts > 0
      ? [{ id: "options", label: `Counted options: ${p.perOption.pts} pts each`, pts: p.perOption.max, got: Math.min(p.perOption.max, options.length * p.perOption.pts), upTo: true }]
      : []),
    ...(p.perNotional.max > 0
      ? [{ id: "notional", label: `Notional: 1 pt per $${p.perNotional.usd}`, pts: p.perNotional.max, got: Math.min(p.perNotional.max, Math.floor(notional / p.perNotional.usd)), upTo: true }]
      : []),
  ];
  return { points: tasks.reduce((s, t) => s + t.got, 0), options: options.length, markets, notionalUsd: notional, tasks };
}

/** The highest station a wallet reached (-1: none yet) and every reached station's HYPE together (wei). */
export function stationFor(points: number, options: number, p: Program): { station: number; wei: bigint } {
  let station = -1;
  p.stations.forEach((s, i) => {
    if (points >= s.pts && options >= s.minOptions) station = i;
  });
  return { station, wei: p.stations.slice(0, station + 1).reduce((s, x) => s + parseEther(x.hype), 0n) };
}


interface State {
  contract?: Hex | null;
  program: Program;
  /** Vouchers signed so far. */
  vouchers: number;
  /** Wallets holding a spot with a voucher not claimed yet: when it expires (ms). */
  held?: Record<string, number>;
  /** Which default program the saved one was last brought up to. */
  programVersion?: number;
}

const fail409 = (code: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { status: 409, code, ...extra });

export function rewards(opts: {
  file: string;
  rpc: string;
  chainId: number;
  contract?: Hex | null;
  promo: Promo;
  /** Signs a claim voucher with the engine's Elysium wallet (the pool's signer). */
  sign: (pool: Hex, chainId: number, account: Hex, amount: bigint, deadline: bigint) => Promise<Hex>;
  /** The engine's Elysium wallet, which must be the pool's signer. */
  operator: () => string | null;
  /** The referral pool: never this one too. */
  forbid?: () => string | null;
  client?: PublicClient;
  log?: (s: string) => void;
  now?: () => number;
}) {
  const now = opts.now ?? Date.now;
  const client = opts.client ?? (createPublicClient({ transport: rpcHttp(opts.rpc, { timeout: 10_000, retryCount: 3, retryDelay: 500 }) }) as PublicClient);
  let state: State = { program: DEFAULT_PROGRAM, vouchers: 0 };
  try {
    if (existsSync(opts.file)) state = { ...state, ...(JSON.parse(readFileSync(opts.file, "utf8")) as Partial<State>) };
  } catch (e) {
    opts.log?.(`could not read ${opts.file}: ${(e as Error).message}`);
  }
  // A program saved before a field existed takes its default.
  state.program = { ...DEFAULT_PROGRAM, ...state.program };
  state.held ??= {};
  if ((state.programVersion ?? 1) < PROGRAM_VERSION) {
    if (JSON.stringify(state.program.stations) === FIRST_STATIONS) state.program.stations = DEFAULT_PROGRAM.stations;
    state.programVersion = PROGRAM_VERSION;
  }
  const save = () => {
    const tmp = `${opts.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, opts.file);
  };
  // The admin page's latest pool wins over the one the engine started with.
  let contract: Hex | null = state.contract ?? opts.contract ?? null;

  const read = <F extends "paused" | "signer" | "owner" | "hourLeft" | "windowEnds" | "hourBps" | "claimedTotal" | "claims">(functionName: F) =>
    client.readContract({ address: contract!, abi: REWARDS_ABI, functionName });

  // Taken so far per wallet (it only grows): read again after a while, and always fresh before a voucher.
  let lastChain: { contract: string; at: number; v: object } | null = null;
  const claimCache = new Map<string, { v: bigint; at: number }>();
  const claimedOf = async (w: string, fresh = false) => {
    const c = claimCache.get(w);
    if (c && !fresh && now() - c.at < 30_000) return c.v;
    const v = await client.readContract({ address: contract!, abi: REWARDS_ABI, functionName: "claimed", args: [w as Hex] });
    claimCache.set(w, { v, at: now() });
    return v;
  };
  // The pool's balance and what it may still pay this hour, for every trader's page: read at most every 15 s.
  // Each pool's version, read once.
  const versions = new Map<string, string>();
  const versionOf = async (address: Hex) => {
    const known = versions.get(address);
    if (known) return known;
    const v = await client
      .readContract({ address, abi: REWARDS_ABI, functionName: "eip712Domain" })
      .then((d) => d[2])
      .catch(() => "?");
    versions.set(address, v);
    return v;
  };

  let poolCache: { at: number; balance: bigint; hourLeft: bigint; windowEnds: number; paused: boolean; claims: number; current: boolean } | null = null;
  const pool = async (fresh = false) => {
    if (poolCache && !fresh && now() - poolCache.at < 15_000) return poolCache;
    const current = (await versionOf(contract!)) === POOL_VERSION;
    const [balance, hourLeft, windowEnds, paused, claims] = await Promise.all([
      client.getBalance({ address: contract! }),
      read("hourLeft"),
      read("windowEnds"),
      read("paused"),
      read("claims"),
    ]);
    // A new claim on chain: the wallets holding a spot are read again, one of them may have claimed.
    if (poolCache && poolCache.claims !== Number(claims)) for (const w of Object.keys(state.held!)) claimCache.delete(w);
    // An older pool: claims wait for the admin to deploy the current one.
    poolCache = { at: now(), balance, hourLeft, windowEnds: Number(windowEnds) * 1000, paused: paused || !current, claims: Number(claims), current };
    return poolCache;
  };

  /** Spots taken: wallets that claimed, plus vouchers not expired whose wallet has not claimed yet (but `except`'s).
   *  Fresh before a voucher; for a page, read again whenever the pool's count of claims moves. */
  const spots = async (claims: number, except?: string, fresh = false) => {
    const held = state.held!;
    let holding = 0;
    for (const [w, until] of Object.entries(held)) {
      if (until <= now()) {
        delete held[w];
        continue;
      }
      if (w === except) continue;
      if ((await claimedOf(w, fresh)) > 0n) {
        delete held[w];
        continue;
      }
      holding++;
    }
    const max = state.program.maxClaims;
    const taken = claims + holding;
    return { max, taken, left: max > 0 ? Math.max(0, max - taken) : null };
  };

  // One voucher at a time, so two traders never take the last spot together.
  let queue: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  const lastVoucher = new Map<string, number>();

  /** Counted options per wallet, oldest first. */
  async function byWallet() {
    const report = await opts.promo.report();
    const m = new Map<string, Counted[]>();
    for (const o of report.counted) {
      const w = o.wallet.toLowerCase();
      const list = m.get(w) ?? [];
      list.push(o);
      m.set(w, list);
    }
    return m;
  }

  async function mine(w: string) {
    const list = (await opts.promo.status(w)).counted;
    const s = score(list, state.program);
    return { s, ...stationFor(s.points, s.options, state.program) };
  }

  return {
    chainId: opts.chainId,
    get contract() {
      return contract;
    },
    get program() {
      return state.program;
    },

    setProgram(p: unknown) {
      state.program = checkProgram(p);
      save();
      return state.program;
    },

    /** Point the engine at a deployed pool: owned by `owner`, signed for by the engine. */
    async setContract(address: Hex, owner: string) {
      const [own, signer] = await Promise.all([
        client.readContract({ address, abi: REWARDS_ABI, functionName: "owner" }),
        client.readContract({ address, abi: REWARDS_ABI, functionName: "signer" }),
      ]).catch(() => {
        throw fail(400, "no YutoriRewards at that address on this chain");
      });
      if (own.toLowerCase() !== owner.toLowerCase()) throw fail(400, `its owner is ${own}, not the admin wallet`);
      if ((await versionOf(address)) !== POOL_VERSION) throw fail(400, "an older rewards pool: deploy the current one");
      const op = opts.operator();
      if (!op || signer.toLowerCase() !== op.toLowerCase()) throw fail(400, `its signer is ${signer}, not the engine's wallet ${op ?? "(none)"}`);
      if (opts.forbid?.()?.toLowerCase() === address.toLowerCase()) throw fail(400, "that is the referral pool: deploy a separate rewards pool");
      contract = address;
      state.contract = address;
      poolCache = null;
      save();
      return { contract };
    },

    /** A trader's tasks, points, stations, and whether they can claim now. */
    async status(user: string) {
      const w = user.toLowerCase();
      const { s, station, wei } = await mine(w);
      const claimed = contract && wei > 0n ? await claimedOf(w) : 0n;
      // What a claim now pays: the stations reached and not taken yet.
      const due = wei > claimed ? wei - claimed : 0n;
      const p = contract && due > 0n ? await pool().catch(() => null) : null;
      const all = contract ? await pool().catch(() => null) : null;
      const sp = all ? await spots(all.claims) : null;
      const mineHeld = (state.held![w] ?? 0) > now();
      return {
        contract,
        chainId: opts.chainId,
        ...s,
        station,
        stations: state.program.stations,
        claimedWei: claimed.toString(),
        // Every reached station's HYPE together, taken or not.
        earnedWei: wei.toString(),
        claimableWei: due.toString(),
        // The pool has less HYPE than is due: it will be topped up.
        poolShort: !!p && p.balance < due,
        // The pool paid its hour's share: claims open again at `hourEnds`.
        hourFull: !!p && p.balance >= due && p.hourLeft < due,
        hourEnds: p && p.hourLeft < due ? p.windowEnds : null,
        paused: p?.paused ?? false,
        // Only the first `max` wallets can claim: how many spots are taken.
        spots: sp,
        // Every spot is taken and this wallet holds none: it cannot claim.
        full: !!sp && sp.max > 0 && claimed === 0n && !mineHeld && sp.taken >= sp.max,
      };
    },

    /** The engine's signature that lets `user` claim their station now (valid ten minutes). */
    voucher(user: string) {
      return oneAtATime(() => this.signFor(user));
    },

    async signFor(user: string) {
      if (!contract) throw fail(404, "no rewards pool yet");
      const w = user.toLowerCase();
      // Each voucher reads the chain: one per wallet every few seconds.
      const last = lastVoucher.get(w) ?? 0;
      if (now() - last < 5_000) throw fail(429, "one moment, try again");
      lastVoucher.set(w, now());
      if (lastVoucher.size > 50_000) lastVoucher.clear();
      const { station, wei } = await mine(w);
      if (station < 0 || wei === 0n) throw fail(400, "no station reached yet");
      const claimed = await claimedOf(w, true);
      if (wei <= claimed) throw fail(400, "nothing new to claim: reach the next station");
      const due = wei - claimed;
      const p = await pool(true);
      if (p.paused) throw fail409("paused", "Claims are paused for a moment.");
      // A wallet that claimed before has its spot.
      if (claimed === 0n) {
        const sp = await spots(p.claims, w, true);
        if (sp.max > 0 && sp.taken >= sp.max) throw fail409("full", `All ${sp.max} spots are taken: rewards went to the first ${sp.max} traders.`);
      }
      if (p.balance < due) throw fail409("pool_short", "HYPE will be added to the pool soon. Your station is kept: claim it once it is topped up.");
      if (p.hourLeft < due)
        throw fail409("hour_full", "This hour's share of the pool is paid out. Claims open again soon.", { hourEnds: p.windowEnds });
      const deadline = BigInt(Math.floor(now() / 1000) + 600);
      const signature = await opts.sign(contract, opts.chainId, w as Hex, wei, deadline);
      state.vouchers++;
      // Holds a new wallet's spot until the voucher expires, a little after for the transaction to land.
      if (claimed === 0n) state.held![w] = Number(deadline) * 1000 + 120_000;
      save();
      // `amountWei` is the total the claim call takes; the pool pays `payWei` of it.
      return { contract, amountWei: wei.toString(), payWei: due.toString(), deadline: deadline.toString(), signature, station };
    },

    /** Everything, for the admin page. */
    async report() {
      const got = contract
        ? await Promise.all([pool(true), read("signer"), read("hourBps"), read("claimedTotal"), read("claims")])
            .then(async ([p, signer, hourBps, claimedTotal, claims]) => ({
              spots: await spots(Number(claims)),
              balanceWei: p.balance.toString(),
              hourLeftWei: p.hourLeft.toString(),
              windowEnds: p.windowEnds,
              hourBps: Number(hourBps),
              paused: p.paused,
              // An older pool: the admin deploys the current one.
              outdated: !p.current,
              signer,
              claimedWei: claimedTotal.toString(),
              claims: Number(claims),
            }))
            .catch((e: Error) => ({ error: e.message }))
        : null;
      // A public RPC that fails now and then: the last good read stays shown, marked with when it was read.
      if (got && !("error" in got)) lastChain = { contract: contract!, at: now(), v: got };
      const chain =
        got && "error" in got && lastChain?.contract === contract ? { ...lastChain.v, readAt: lastChain.at, stale: got.error.split("\n")[0]! } : got;
      const all = [...(await byWallet()).entries()].map(([w, list]) => {
        const s = score(list, state.program);
        const st = stationFor(s.points, s.options, state.program);
        return { wallet: w, points: s.points, options: s.options, station: st.station, wei: st.wei };
      });
      return {
        contract,
        chainId: opts.chainId,
        operator: opts.operator(),
        program: state.program,
        tasks: TASKS,
        chain,
        // Every reached station's HYPE, all wallets together, taken or not.
        reachedWei: all.reduce((s, x) => s + x.wei, 0n).toString(),
        traders: all.length,
        atStation: state.program.stations.map((_, i) => all.filter((x) => x.station === i).length),
        vouchers: state.vouchers,
        top: all
          .sort((a, b) => b.points - a.points)
          .slice(0, 50)
          .map(({ wei, ...x }) => ({ ...x, stationWei: wei.toString() })),
      };
    },
  };
}

export type Rewards = ReturnType<typeof rewards>;
