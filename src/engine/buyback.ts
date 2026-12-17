/**
 * Automatic buy & burn of $YTR with the books' open fees.
 *
 * The books pay their open fee in USDC to the treasury Safe's HyperCore spot account. All of it is
 * taken; once on Elysium, what inviters earned from those fees (and was not paid in yet) goes to the
 * referral pool, and the rest buys $YTR back and burns it. Until a referral pool is set, the
 * inviters' part waits in the buyback wallet and goes in with the next round after it is set.
 * Once a day the engine, with its own buyback wallet (BUYBACK_KEY), runs one round:
 *
 *   pull    the Safe's module (YutoriBuybackModule, capped per day) sends the USDC due to the
 *           buyback wallet's spot account on HyperCore;
 *   sell    the USDC buys HYPE on Hyperliquid spot (IOC);
 *   toEvm   the HYPE moves from HyperCore to the wallet on HyperEVM (its system address);
 *   bridge  the HYPE goes over Elysium's bridge (Inbox.depositEth) to the same wallet on Elysium;
 *   burn    the inviters' part goes to the referral pool; YutoriBuyBurn buys $YTR with the rest
 *           in the v4 pool and burns all of it, in one transaction.
 *
 * Each step's sending and its arrival are kept apart and saved, so a restart picks up where the
 * round was and never sends twice. A step that does not arrive in time stops the round with an
 * alert; the admin page retries it (waits again, sends nothing) once the cause is known.
 * The Elysium step (burn) runs only from the trading lock's on-chain pass (`burnTick`).
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { toHex, type Hex } from "viem";

export type Stage = "pull" | "sell" | "toEvm" | "bridge" | "burn" | "done";

export interface Round {
  id: number;
  stage: Stage;
  startedAt: number;
  updatedAt: number;
  /** USDC pulled from the Safe, micro (6 decimals). */
  usdc: string;
  /** The current step was sent (its arrival is awaited) since this time. */
  sentAt: number | null;
  /** Balance before the current step, to see what it brought. */
  before: string | null;
  sellTries: number;
  pullTx?: Hex;
  hypeWei?: string; // bought on HyperCore
  evmWei?: string; // arrived on HyperEVM, bridged
  depositTx?: Hex;
  burnWei?: string; // arrived on Elysium
  /** The split of what arrived, set once: to the referral pool (with any part held before), and to burn. */
  fundWei?: string;
  fundPool?: `0x${string}` | null;
  fundTx?: Hex;
  funded?: boolean;
  burnAmtWei?: string;
  burnTx?: Hex;
  burned?: string; // $YTR burned, wei
  stuck: string | null;
}

interface State {
  module: `0x${string}` | null;
  burner: `0x${string}` | null;
  /** USDC (micro) pulled by modules used before the current one. */
  pulledBefore: string;
  paused: boolean;
  nextAt: number;
  rounds: Round[];
  /** HYPE (wei) sent to referral pools so far, and held in the wallet for one not set yet. */
  refFundedWei: string;
  refHeldWei: string;
}

export interface ModuleInfo {
  safe: `0x${string}`;
  keeper: `0x${string}`;
  recipient: `0x${string}`;
  enabled: boolean;
  left: bigint;
  totalPulled: bigint;
  dailyCap: bigint;
}

/** The chains, as the buyback wallet sees them. Amounts: USDC micro, HYPE and $YTR in wei. */
export interface BuybackChain {
  address: `0x${string}`;
  module(addr: `0x${string}`): Promise<ModuleInfo>;
  burner(addr: `0x${string}`): Promise<{ token: `0x${string}`; poolId: Hex; rounds: bigint; totalBurned: bigint }>;
  /** Spot USDC the Safe holds on HyperCore. */
  safeUsdc(safe: `0x${string}`): Promise<bigint>;
  /** The wallet's spot balances on HyperCore (what is free to use). */
  spot(): Promise<{ usdc: bigint; hype: bigint }>;
  /** Sends and returns the hash at once; `receipt` tells how it went. */
  pull(module: `0x${string}`, usdc: bigint, ref: Hex): Promise<Hex>;
  /** Spends `usdc` on HYPE at the market, IOC. */
  buyHype(usdc: bigint): Promise<void>;
  hypeToEvm(wei: bigint): Promise<void>;
  evmBalance(): Promise<bigint>;
  deposit(wei: bigint): Promise<Hex>;
  receipt(on: "evm" | "ely", tx: Hex): Promise<"pending" | "ok" | "reverted">;
  elyBalance(): Promise<bigint>;
  tokensPerHype(): Promise<number>;
  /** Sends the buy & burn; `burned` reads what it burned once mined (null while pending). */
  burn(burner: `0x${string}`, wei: bigint, minOut: bigint, usdc: bigint, ref: Hex): Promise<Hex>;
  burned(tx: Hex): Promise<{ ok: boolean; burned: bigint; error?: string } | null>;
  /** Sends HYPE to the referral pool on Elysium; the hash at once. */
  fund(pool: `0x${string}`, wei: bigint): Promise<Hex>;
}

const DAY = 86_400_000;
/** Hyperliquid refuses spot orders under $10; a little over leaves room for the price. */
export const MIN_ROUND_USDC = 11_000_000n;
/** HyperCore charges $1 to send to an account it has not seen: kept in the Safe. */
const SAFE_MARGIN = 1_000_000n;
const ARRIVE_MS: Partial<Record<Stage, number>> = { pull: 15 * 60_000, toEvm: 15 * 60_000, bridge: 6 * 3_600_000 };
/** Least $YTR accepted, as a share of the pool price (its fee and hook take about 1%). */
const MIN_OUT = 0.95;
/** HYPE kept for gas on HyperEVM and Elysium: below it, an alert. */
export const GAS_LOW_WEI = 5n * 10n ** 15n;

export function buyback(opts: {
  file: string;
  chain: BuybackChain;
  /** All open fees, in USD, all time; null when it cannot be read now. */
  dueUsd: () => Promise<number | null>;
  /** The referral pool (null: none yet) and everything inviters earned, in HYPE wei. */
  referrals?: () => { pool: `0x${string}` | null; earnedWei: bigint } | null;
  treasury: `0x${string}`;
  every?: number;
  now?: () => number;
  alert?: (text: string) => void;
  log?: (s: string) => void;
}) {
  const now = opts.now ?? Date.now;
  const every = opts.every ?? DAY;
  const log = opts.log ?? (() => {});
  const alert = opts.alert ?? log;
  const c = opts.chain;
  let state: State = { module: null, burner: null, pulledBefore: "0", paused: false, nextAt: 0, rounds: [], refFundedWei: "0", refHeldWei: "0" };
  if (existsSync(opts.file)) state = { ...state, ...(JSON.parse(readFileSync(opts.file, "utf8")) as Partial<State>) };
  const save = () => {
    const tmp = `${opts.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, opts.file);
  };
  const active = () => state.rounds.find((r) => r.stage !== "done") ?? null;
  const ref = (r: Round): Hex => toHex(r.id, { size: 32 });
  const set = (r: Round, patch: Partial<Round>) => {
    Object.assign(r, patch, { updatedAt: now() });
    save();
  };
  const stop = (r: Round, why: string) => {
    set(r, { stuck: why });
    alert(`buyback round ${r.id} stopped at ${r.stage}: ${why}`);
  };
  let busy = false;

  /** USDC (micro) due now: all fees, less everything pulled before. */
  async function due(): Promise<{ usdc: bigint; info: ModuleInfo } | null> {
    if (!state.module) return null;
    const [usd, info] = await Promise.all([opts.dueUsd(), c.module(state.module)]);
    if (usd === null) return null;
    const owed = BigInt(Math.floor(usd * 1e6)) - BigInt(state.pulledBefore) - info.totalPulled;
    return { usdc: owed > 0n ? owed : 0n, info };
  }

  async function start(t: number): Promise<Round | null> {
    const d = await due();
    if (!d) return null;
    if (!d.info.enabled) {
      state.nextAt = t + 3_600_000;
      save();
      alert("buyback: the module is not enabled in the treasury Safe");
      return null;
    }
    const inSafe = await c.safeUsdc(d.info.safe);
    let usdc = d.usdc;
    if (usdc > d.info.left) usdc = d.info.left;
    if (usdc > inSafe - SAFE_MARGIN) usdc = inSafe - SAFE_MARGIN;
    usdc -= usdc % 10_000n; // whole cents
    if (usdc < MIN_ROUND_USDC) {
      state.nextAt = t + 3_600_000; // look again in an hour
      save();
      return null;
    }
    const r: Round = { id: (state.rounds.at(-1)?.id ?? 0) + 1, stage: "pull", startedAt: t, updatedAt: t, usdc: usdc.toString(), sentAt: null, before: null, sellTries: 0, stuck: null };
    state.rounds.push(r);
    state.nextAt = t + every;
    if (state.rounds.length > 200) state.rounds = state.rounds.slice(-200);
    save();
    log(`round ${r.id}: ${Number(usdc) / 1e6} USDC`);
    return r;
  }

  /** Moves the round on by at most one step (not the burn: that is `burnTick`). */
  async function step(r: Round, t: number) {
    const late = () => r.sentAt !== null && t - r.sentAt > (ARRIVE_MS[r.stage] ?? Infinity);
    switch (r.stage) {
      case "pull": {
        if (r.sentAt === null) {
          const before = (await c.spot()).usdc;
          set(r, { before: before.toString(), sentAt: t, pullTx: undefined });
          try {
            set(r, { pullTx: await c.pull(state.module!, BigInt(r.usdc), ref(r)) });
          } catch (e) {
            // Not sent (the module refused at the estimate): nothing moved, so it can be tried again.
            set(r, { sentAt: null, before: null });
            return stop(r, `pull refused: ${(e as Error).message.split("\n")[0]}`);
          }
          return;
        }
        if (r.pullTx && (await c.receipt("evm", r.pullTx)) === "reverted") {
          set(r, { sentAt: null, before: null, pullTx: undefined });
          return stop(r, "the pull reverted on HyperEVM");
        }
        if ((await c.spot()).usdc >= BigInt(r.before!) + BigInt(r.usdc) - 10_000n) return set(r, { stage: "sell", sentAt: null, before: null });
        if (late()) stop(r, "the USDC did not reach the buyback wallet's spot account");
        return;
      }
      case "sell": {
        const s = await c.spot();
        if (r.sentAt === null) {
          if (s.usdc < MIN_ROUND_USDC - 1_000_000n) return stop(r, `only ${Number(s.usdc) / 1e6} USDC on spot: under Hyperliquid's $10 order`);
          set(r, { before: s.hype.toString(), sentAt: t, sellTries: r.sellTries + 1 });
          // A refused order shows as no fill on the next pass, and is tried again.
          await c.buyHype(s.usdc).catch((e: Error) => log(`HYPE buy refused: ${e.message.split("\n")[0]}`));
          return;
        }
        const got = s.hype - BigInt(r.before!);
        if (got > 0n) return set(r, { stage: "toEvm", hypeWei: got.toString(), sentAt: null, before: null });
        // An IOC that met no seller: try again, three times at most.
        if (r.sellTries >= 3) return stop(r, "the HYPE buy did not fill");
        set(r, { sentAt: null, before: null });
        return;
      }
      case "toEvm": {
        if (r.sentAt === null) {
          const [s, evm] = await Promise.all([c.spot(), c.evmBalance()]);
          const send = s.hype - (s.hype % 10n ** 10n); // HyperCore keeps HYPE to 8 decimals
          if (send <= 0n) return stop(r, "no HYPE on spot to move");
          if (evm < GAS_LOW_WEI) alert(`buyback: the wallet has ${Number(evm) / 1e18} HYPE for gas on HyperEVM`);
          set(r, { before: evm.toString(), sentAt: t, hypeWei: send.toString() });
          await c.hypeToEvm(send).catch((e: Error) => {
            set(r, { sentAt: null, before: null }); // refused: nothing moved, sent again next pass
            log(`HYPE to HyperEVM refused: ${e.message.split("\n")[0]}`);
          });
          return;
        }
        const arrived = (await c.evmBalance()) - BigInt(r.before!);
        if (arrived * 1000n >= BigInt(r.hypeWei!) * 999n) return set(r, { stage: "bridge", evmWei: arrived.toString(), sentAt: null, before: null });
        if (late()) stop(r, "the HYPE did not reach HyperEVM");
        return;
      }
      case "bridge": {
        if (r.sentAt === null) {
          const ely = await c.elyBalance();
          if (ely < GAS_LOW_WEI) alert(`buyback: the wallet has ${Number(ely) / 1e18} HYPE for gas on Elysium`);
          set(r, { before: ely.toString(), sentAt: t, depositTx: undefined });
          try {
            set(r, { depositTx: await c.deposit(BigInt(r.evmWei!)) });
          } catch (e) {
            set(r, { sentAt: null, before: null }); // not sent: tried again next pass
            log(`bridge deposit failed: ${(e as Error).message.split("\n")[0]}`);
          }
          return;
        }
        if (r.depositTx && (await c.receipt("evm", r.depositTx)) === "reverted") {
          set(r, { sentAt: null, before: null, depositTx: undefined }); // nothing left HyperEVM: sent again next pass
          log(`bridge deposit reverted: ${r.depositTx}`);
          return;
        }
        const arrived = (await c.elyBalance()) - BigInt(r.before!);
        if (arrived >= BigInt(r.evmWei!)) return set(r, { stage: "burn", burnWei: r.evmWei, sentAt: null, before: null });
        if (late()) stop(r, "the HYPE did not reach Elysium");
        return;
      }
    }
  }

  let pub: { at: number; v: { feesUsd: number | null; spentUsd: number; burned: number; rounds: number; lastAt: number | null } } | null = null;
  return {
    get module() {
      return state.module;
    },
    get burner() {
      return state.burner;
    },

    /** A pass outside the trading lock: starts a round when due, moves it along (HyperCore and HyperEVM only). */
    async tick() {
      if (busy || !state.module || !state.burner) return;
      busy = true;
      try {
        const t = now();
        let r = active();
        if (!r && !state.paused && t >= state.nextAt) r = await start(t);
        if (r && !r.stuck && r.stage !== "burn") await step(r, t);
      } catch (e) {
        log(`tick failed: ${(e as Error).message.split("\n")[0]}`);
      } finally {
        busy = false;
      }
    },

    /** The Elysium step, from the trading lock's on-chain pass: one send at most. */
    async burnTick(): Promise<boolean> {
      const r = active();
      if (!r || r.stuck || r.stage !== "burn" || !state.burner || busy) return false;
      busy = true;
      try {
        // The split, once: the inviters' part not yet paid in (up to what arrived), held or sent.
        if (r.burnAmtWei === undefined) {
          const ref = opts.referrals?.() ?? null;
          const arrived = BigInt(r.burnWei!);
          const held = BigInt(state.refHeldWei);
          const owedAll = (ref?.earnedWei ?? 0n) - BigInt(state.refFundedWei) - held;
          const take = owedAll > 0n ? (owedAll < arrived ? owedAll : arrived) : 0n;
          const toPool = held + take;
          if (ref?.pool && toPool > 0n) {
            state.refFundedWei = (BigInt(state.refFundedWei) + toPool).toString();
            state.refHeldWei = "0";
            set(r, { fundWei: toPool.toString(), fundPool: ref.pool, burnAmtWei: (arrived - take).toString() });
          } else {
            state.refHeldWei = toPool.toString();
            set(r, { fundWei: "0", fundPool: null, burnAmtWei: (arrived - take).toString() });
          }
        }
        // The referral pool's part first, one send, checked before anything else goes.
        if (BigInt(r.fundWei ?? "0") > 0n && !r.funded) {
          if (r.fundTx) {
            const st = await c.receipt("ely", r.fundTx);
            if (st === "pending") return false;
            if (st === "ok") {
              set(r, { funded: true });
              log(`round ${r.id}: ${Number(r.fundWei) / 1e18} HYPE to the referral pool (${r.fundTx})`);
            } else {
              set(r, { fundTx: undefined });
              log(`referral pool top-up reverted: ${r.fundTx}; sent again next pass`);
              return false;
            }
          } else {
            set(r, { fundTx: await c.fund(r.fundPool!, BigInt(r.fundWei!)) });
            return true;
          }
        }
        if (BigInt(r.burnAmtWei!) === 0n) {
          set(r, { stage: "done", burned: "0", sentAt: null });
          return false;
        }
        // One sent before: see how it went first, never send a second while it may land.
        if (r.burnTx) {
          const res = await c.burned(r.burnTx);
          if (!res) return false; // still pending
          if (res.ok) {
            set(r, { stage: "done", burned: res.burned.toString(), sentAt: null });
            log(`round ${r.id}: burned ${Number(res.burned) / 1e18} YTR for ${Number(r.burnAmtWei) / 1e18} HYPE (${r.burnTx})`);
            return false;
          }
          // Reverted: it cost gas only, the HYPE is still in the wallet.
          set(r, { burnTx: undefined, sentAt: null });
          if (/TooLittle/.test(res.error ?? "")) {
            stop(r, "the pool paid under 95% of its price: retry from the admin page when it settles");
            return false;
          }
          log(`burn reverted: ${res.error ?? "unknown"}; tried again next pass`);
        }
        const wei = BigInt(r.burnAmtWei!);
        const perHype = await c.tokensPerHype();
        const minOut = BigInt(Math.floor(perHype * (Number(wei) / 1e18) * MIN_OUT * 1e6)) * 10n ** 12n;
        set(r, { sentAt: now() });
        set(r, { burnTx: await c.burn(state.burner, wei, minOut, BigInt(r.usdc), ref(r)) });
        return true;
      } catch (e) {
        const msg = (e as Error).message;
        set(r, { sentAt: null });
        // The estimate already shows the pool paying too little: wait for the admin.
        if (/TooLittle/.test(msg)) stop(r, "the pool pays under 95% of its price: retry from the admin page when it settles");
        else log(`burn not sent: ${msg.split("\n")[0]}`);
        return false;
      } finally {
        busy = false;
      }
    },

    /** The admin sets the module (HyperEVM) and the burner (Elysium) it deployed: checked first. */
    async setContracts(module: `0x${string}`, burner: `0x${string}`, token: `0x${string}`, poolId: Hex) {
      const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
      if (active()) throw Object.assign(new Error("a round is under way: wait for it to finish"), { status: 409 });
      const m = await c.module(module);
      if (!eq(m.safe, opts.treasury)) throw Object.assign(new Error(`the module is for ${m.safe}, not the treasury Safe`), { status: 400 });
      if (!eq(m.keeper, c.address) || !eq(m.recipient, c.address)) throw Object.assign(new Error(`the module's keeper and recipient must be the buyback wallet ${c.address}`), { status: 400 });
      const b = await c.burner(burner);
      if (!eq(b.token, token) || !eq(b.poolId, poolId)) throw Object.assign(new Error("the burner is not for this token's pool"), { status: 400 });
      if (state.module && !eq(state.module, module)) {
        const old = await c.module(state.module);
        state.pulledBefore = (BigInt(state.pulledBefore) + old.totalPulled).toString();
      }
      state.module = module;
      state.burner = burner;
      save();
      return { module, burner, enabled: m.enabled };
    },

    setPaused(paused: boolean) {
      state.paused = paused;
      save();
      return { paused };
    },

    /** Starts the next round on the next pass instead of waiting for the day. */
    runNow() {
      state.nextAt = 0;
      save();
      return { nextAt: 0 };
    },

    /** Lets a stopped round go on: it waits again for what was sent (it sends again only what was not). */
    retry() {
      const r = active();
      if (!r?.stuck) throw Object.assign(new Error("no stopped round"), { status: 409 });
      set(r, { stuck: null, sentAt: r.sentAt === null ? null : now() });
      return { id: r.id, stage: r.stage };
    },

    /** For the public Stats page: totals only, read at most once a minute. */
    async totals() {
      if (pub && now() - pub.at < 60_000) return pub.v;
      const [usd, burner] = await Promise.all([opts.dueUsd().catch(() => null), state.burner ? c.burner(state.burner).catch(() => null) : null]);
      const done = state.rounds.filter((r) => r.stage === "done");
      const v = {
        feesUsd: usd,
        spentUsd: done.reduce((a, r) => a + Number(r.usdc) / 1e6, 0),
        burned: burner ? Number(burner.totalBurned) / 1e18 : done.reduce((a, r) => a + Number(r.burned ?? "0") / 1e18, 0),
        rounds: done.length,
        lastAt: done.at(-1)?.updatedAt ?? null,
      };
      pub = { at: now(), v };
      return v;
    },

    /** For the admin page. */
    async report() {
      const [d, burner, spot, evm, ely] = await Promise.all([
        due().catch(() => null),
        state.burner ? c.burner(state.burner).catch(() => null) : null,
        c.spot().catch(() => null),
        c.evmBalance().catch(() => null),
        c.elyBalance().catch(() => null),
      ]);
      const inSafe = d ? await c.safeUsdc(d.info.safe).catch(() => null) : null;
      const s = (v: bigint | null | undefined) => (v === null || v === undefined ? null : v.toString());
      return {
        wallet: c.address,
        treasury: opts.treasury,
        module: state.module,
        burner: state.burner,
        paused: state.paused,
        nextAt: state.nextAt,
        dueUsdc: s(d?.usdc),
        safeUsdc: s(inSafe),
        moduleEnabled: d?.info.enabled ?? null,
        leftToday: s(d?.info.left),
        dailyCap: s(d?.info.dailyCap),
        pulled: s(d ? d.info.totalPulled + BigInt(state.pulledBefore) : null),
        burned: s(burner?.totalBurned),
        burnRounds: burner ? Number(burner.rounds) : null,
        balances: { spotUsdc: s(spot?.usdc), spotHype: s(spot?.hype), evmHype: s(evm), elyHype: s(ely) },
        gasLow: (evm !== null && evm < GAS_LOW_WEI) || (ely !== null && ely < GAS_LOW_WEI),
        referral: (() => {
          const ref = opts.referrals?.() ?? null;
          const owed = (ref?.earnedWei ?? 0n) - BigInt(state.refFundedWei) - BigInt(state.refHeldWei);
          return { pool: ref?.pool ?? null, earnedWei: s(ref?.earnedWei ?? 0n), fundedWei: state.refFundedWei, heldWei: state.refHeldWei, owedWei: s(owed > 0n ? owed : 0n) };
        })(),
        rounds: state.rounds.slice(-30).reverse(),
      };
    },
  };
}

export type Buyback = ReturnType<typeof buyback>;
