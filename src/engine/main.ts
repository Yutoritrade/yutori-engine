// Start the engine:  npm run engine
//
// Environment:
//   ENGINE_NETWORK   paper (default) | testnet | mainnet
//   ENGINE_SECRET    64 hex chars; seals agent keys. Required off paper.
//   ENGINE_ALLOW_MAINNET=1  needed on top of ENGINE_NETWORK=mainnet
//   ENGINE_PORT      default 4100
//   ENGINE_ADMIN     the one wallet that may use /admin (the site's admin page)
//   ENGINE_ORIGIN    site origins allowed to call it, comma-separated, default http://localhost:3200
//   ENGINE_TICK_MS   default 5000
//   ENGINE_DATA      state file, default data/engine-<network>.json
//   ENGINE_MAX_BUDGET  default 500 (paper/testnet), 20 (mainnet)
//   ENGINE_ALLOWED_USERS  comma-separated addresses; on mainnet required unless ENGINE_OPEN=1
//   ENGINE_OPEN=1           mainnet open to every wallet (a deliberate choice, not a default)
//   ENGINE_BUILDER_ADDRESS  yutori's builder address (fees land here); optional
//   ENGINE_BUILDER_FEE      tenths of a bp per order, default 50 (0.05%), max 100
//   ELYSIUM_ANCHOR_KEY      key of a wallet holding a little HYPE on Elysium; without it batches are kept but not sent
//   ELYSIUM_NETWORK         mainnet | testnet, default follows ENGINE_NETWORK (mainnet only for mainnet)
//   ANCHOR_EVERY_MS         default 600000 (10 minutes); a close always sends a batch
//   YUTORI_DEPLOYMENT       path to contracts/deployments/<chainId>.json; turns the token on
//   YUTORI_OPERATOR_KEY     the engine wallet the vault and fuel tank accept (default ELYSIUM_ANCHOR_KEY)
//   YUTORI_PRICE_USD        USD per $YTR (fixed on testnet; from the pool once it trades)
//   YUTORI_RPC              optional RPC override for the token's chain
//   DRPC_KEY                dRPC key: adds its HyperEVM and Elysium addresses to the engine's RPCs (rpc.ts)
//   YUTORI_CHAIN_ID         chain the admin page sets the token on, default 99901 (Elysium mainnet)
// Without YUTORI_DEPLOYMENT the token comes from the admin page (kept in the state file),
// and the engine signs on Elysium with its own wallet, made on first use and kept sealed.
//
// Controls while it runs (files in data/):
//   PAUSE-<network>      exists: no new positions
//   CLOSE-ALL-<network>  exists: every open position is closed next tick

import { onchainStats, parseStatsBooks } from "./onchainStats.js";
import { MIN_BUDGET_USD, MIN_RUN_MS, promo } from "./promo.js";
import { rewards } from "./rewards.js";
import { hyperEvmAlertReader, tgAlerts } from "./tgAlerts.js";
import { tgStats } from "./tgStats.js";
import { elysiumReferralPool, hyperEvmReferralChain, referrals } from "./referrals.js";
import { hypeUsd } from "./token.js";
import { buyback, type Buyback } from "./buyback.js";
import { liveBuybackChain } from "./buyback-chain.js";
import { tgBot } from "./tgbot.js";
import { makeAlert } from "./alert.js";
import { Sentinel } from "./sentinel.js";
import { DEFAULT_RULES } from "./position.js";
import { randomBytes } from "node:crypto";
import { Anchorer } from "./anchor.js";
import { makeExchange, type Network } from "./exchange.js";
import { Runner } from "./runner.js";
import { readAllowFile, startServer } from "./server.js";
import { MARKETS } from "./symbols.js";
import { budgetLeft, chainBudget, giftChecks, hyperEvmReader, OnchainHardFloor, receiptWait } from "./onchain.js";
import { CoverQueue } from "./coverQueue.js";
import { hyperEvmKeeper, OnchainKeeper } from "./keeper.js";
import { OnchainFuel } from "./onchainFuel.js";
import { elysiumChain, ElysiumBookKeeper } from "./elysiumBook.js";
import { GrantStore } from "./grants.js";
import { rpcFor, TokenChain } from "./token.js";
import { parseSecret, Store } from "./store.js";
import { rpcReport, rpcRoutes } from "./rpc.js";

const network = (process.env.ENGINE_NETWORK ?? "paper") as Network;
if (!["paper", "testnet", "mainnet"].includes(network)) throw new Error(`unknown ENGINE_NETWORK ${network}`);
if (network === "mainnet" && process.env.ENGINE_ALLOW_MAINNET !== "1") {
  throw new Error("mainnet needs ENGINE_ALLOW_MAINNET=1 as well");
}

let secret: Buffer;
if (process.env.ENGINE_SECRET) secret = parseSecret(process.env.ENGINE_SECRET);
else if (network === "paper") {
  // Paper holds no real keys worth protecting; a throwaway secret per run is fine.
  secret = randomBytes(32);
  console.warn("[engine] paper mode with a throwaway ENGINE_SECRET: agent records will not survive a restart");
} else throw new Error("ENGINE_SECRET is required off paper");

const store = new Store(process.env.ENGINE_DATA ?? `data/engine-${network}.json`, secret);
await store.load();

const allowed = (process.env.ENGINE_ALLOWED_USERS ?? "")
  .split(",")
  .map((a) => a.trim().toLowerCase())
  .filter(Boolean);
if (allowed.some((a) => !/^0x[0-9a-f]{40}$/.test(a))) throw new Error("ENGINE_ALLOWED_USERS has a bad address");
if (network === "mainnet" && allowed.length === 0 && process.env.ENGINE_OPEN !== "1") {
  throw new Error("mainnet needs ENGINE_ALLOWED_USERS, or ENGINE_OPEN=1 to open it to everyone");
}

const builderAddress = process.env.ENGINE_BUILDER_ADDRESS;
const builderFee = Number(process.env.ENGINE_BUILDER_FEE ?? 50);
if (builderAddress && !/^0x[0-9a-fA-F]{40}$/.test(builderAddress)) throw new Error("ENGINE_BUILDER_ADDRESS is not an address");
if (!Number.isInteger(builderFee) || builderFee < 0 || builderFee > 100) throw new Error("ENGINE_BUILDER_FEE must be 0–100");
// $YTR on Elysium (fuel, Hard Floor, tiers): on when YUTORI_DEPLOYMENT points at a deployments file.
const tokenChainId = Number(process.env.YUTORI_CHAIN_ID ?? 99901);
const onchainChainId = Number(process.env.ONCHAIN_CHAIN_ID ?? (network === "mainnet" ? 999 : 998));
// Which RPCs each part asks, its home first and the rest as spares (rpc.ts).
const routes = rpcRoutes(process.env, onchainChainId, tokenChainId);
const tokenRpc = routes.ely || rpcFor(tokenChainId);
const tokenBackgroundRpc = routes.elyBackground || tokenRpc;
// What each address served, once an hour: shows a limit coming near before it is met.
setInterval(() => {
  const r = rpcReport();
  if (r) console.log(`[rpc] last hour: ${r}`);
}, 3_600_000).unref();
const operatorKey = () => (process.env.YUTORI_OPERATOR_KEY as `0x${string}` | undefined) ?? store.operatorKey();
// A token set from the admin page is restored by the server (with its market price feed).
const token = TokenChain.fromEnv(process.env, tokenRpc || undefined);

// The on-chain core (YutoriBook on HyperEVM): one address per version the engine serves.
const onchainBooks = (process.env.ONCHAIN_BOOKS ?? "")
  .split(",")
  .map((a) => a.trim())
  .filter(Boolean) as `0x${string}`[];
if (onchainBooks.some((a) => !/^0x[0-9a-fA-F]{40}$/.test(a))) throw new Error("ONCHAIN_BOOKS has a bad address");
if (onchainBooks.length && network === "mainnet" && !process.env.ONCHAIN_VERIFY_RPC) {
  throw new Error("ONCHAIN_BOOKS on mainnet needs ONCHAIN_VERIFY_RPC: covers are paid only when two RPCs agree");
}
const alert = makeAlert(process.env, console.log, fetch, `data/alerts-${network}.log`);
// A SECURITY alert (a cover queued with the engine's key by someone else) gives the Safe 12 hours.
// Without a push channel it is kept on the admin page and in data/alerts-<network>.log, and the Safe
// page shows the guard's queue straight from the chain: someone must look there at least twice a day.
const elysiumMainnet = token?.deployment.chainId === 99901 || (network !== "paper" && tokenChainId === 99901);
if ((network === "mainnet" || elysiumMainnet) && !process.env.ENGINE_ALERT_WEBHOOK && !(process.env.ENGINE_ALERT_TG_TOKEN && process.env.ENGINE_ALERT_TG_CHAT)) {
  console.warn("no push alert channel: alerts go to the admin page and data/alerts-*.log only; check the Safe page's cover queue at least every 12 hours");
}
let runnerRef: Runner | null = null;
// Automatic buy & burn (set up below); its Elysium step runs in the locked on-chain pass.
let buyRef: Buyback | null = null;
// Creator fees stream to stakers this often (run in the locked on-chain pass, never from a timer of its own).
const dripEvery = Number(process.env.DRIP_EVERY_MS ?? 3_600_000);
let nextDripAt = Date.now() + dripEvery;
// One reader for the Hard Floor and fuel services, a read shared for 10 s: they look at the same books
// on every pass, and each call counts against the RPC's quota.
/** YutoriGift's factories on HyperEVM, one per book version (comma-separated): options in gift boxes run on their giver's fuel. */
const giftFactories = (process.env.GIFT_FACTORY ?? "")
  .split(",")
  .map((a) => a.trim())
  .filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a)) as `0x${string}`[];
const coreReader = onchainBooks.length ? hyperEvmReader(onchainChainId, routes.evmApartFromVerify || undefined, undefined, 10_000, giftFactories) : null;
// Traders' signed fuel grants: the engine spends no more of anyone's fuel than they signed for.
const grants = new GrantStore(`data/grants-${network}.json`, (text) => void alert("warn", text));
const onchain = onchainBooks.length
  ? new OnchainHardFloor({
      chainId: onchainChainId,
      books: onchainBooks,
      reader: coreReader!,
      // A second, independent RPC: a settlement is paid only if both say the same.
      verify: process.env.ONCHAIN_VERIFY_RPC ? hyperEvmReader(onchainChainId, process.env.ONCHAIN_VERIFY_RPC) : undefined,
      token: () => runnerRef?.token ?? null,
      grants,
      file: `data/onchain-hardfloor-${network}.json`,
      alert: (text) => void alert("warn", text),
      // ONCHAIN_HARDFLOOR=hold: no new asks, owed covers wait for a person (a book flaw being fixed).
      hold: process.env.ONCHAIN_HARDFLOOR === "hold",
      // Charged only for options the keeper watches (their fuel set aside).
      fueled: (book, id) => onchainFuel?.isFueled(book, id) ?? true,
    })
  : null;
// Fuel for on-chain options: the term's fuel set aside before the keeper starts an option.
const onchainFuel = onchainBooks.length
  ? new OnchainFuel({
      chainId: onchainChainId,
      books: onchainBooks,
      reader: coreReader!,
      token: () => runnerRef?.token ?? null,
      grants,
      file: `data/onchain-fuel-${network}.json`,
      alert: (text) => void alert("warn", text),
      // A start waits for nothing once its fuel is set aside: the keeper's pass runs now (it skips if one is running).
      onReserved: () => void keeper?.tick(),
    })
  : null;

// The cover guard's queue: own covers paid out once ready; one the engine did not queue raises an alert.
const coverQueue = new CoverQueue({
  token: () => runnerRef?.token ?? null,
  owns: (ev) => !!onchain?.owns(ev) || !!runnerRef?.ownsCover(ev),
  settled: (ev, now) => void (onchain?.settled(ev, now) || runnerRef?.coverSettled(ev, now)),
  guardChanged: (guard, now) => {
    onchain?.guardChanged(guard, now);
    runnerRef?.coverGuardChanged(guard, now);
  },
  // Covers the owners know they queued: paid out even if the scan never saw them.
  known: () => [...(onchain?.queuedCovers() ?? []), ...(runnerRef?.queuedCovers() ?? [])],
  file: `data/cover-queue-${network}.json`,
  alert: (text) => void alert(text.startsWith("SECURITY") ? "critical" : "warn", text),
});

// The keeper of the on-chain core: its own HyperEVM key and timer, apart from the trading loop.
// ENGINE_OFFCHAIN=off closes the off-chain mode: no new agent keys or off-chain positions, and the
// keys held are deleted at start (but for wallets still running an off-chain position).
const offchainClosed = process.env.ENGINE_OFFCHAIN === "off";
// ONCHAIN_PRICING lists pricing modules to record prices into, as module:book pairs.
const pricingPairs = (process.env.ONCHAIN_PRICING ?? "")
  .split(",")
  .map((p) => p.trim())
  .filter(Boolean)
  .map((p) => {
    const [module, book] = p.split(":") as [`0x${string}`, `0x${string}`];
    if (!/^0x[0-9a-fA-F]{40}$/.test(module ?? "") || !/^0x[0-9a-fA-F]{40}$/.test(book ?? "")) throw new Error(`ONCHAIN_PRICING entry is not module:book: ${p}`);
    return { module, book };
  });
const keeperKey = process.env.ONCHAIN_KEEPER_KEY as `0x${string}` | undefined;
// An option starts only once its fuel is set aside — also while the token is still loading, or if
// it never loads (fail closed). ONCHAIN_REQUIRE_FUEL=0 runs the core without fuel (testing only).
const requireFuel = process.env.ONCHAIN_REQUIRE_FUEL !== "0";
let keeper: OnchainKeeper | null = null;
if (onchainBooks.length && keeperKey) {
  try {
    keeper = new OnchainKeeper({
      books: onchainBooks,
      pricing: pricingPairs,
      chain: hyperEvmKeeper(onchainChainId, keeperKey, routes.evm || undefined),
      fueled: (book, id) => !requireFuel || (onchainFuel?.isFueled(book, id) ?? false),
      // Started by its owner without fuel: not hedged or marked (unknown is not unfueled).
      unfueled: (book, id) => requireFuel && (onchainFuel?.isUnfueled(book, id) ?? false),
      // Without the Hard Floor service (no token) nothing is covered, so no sighting is needed.
      covered: (book, id, account) => onchain?.mayCover(book, id, account) ?? false,
      file: `data/onchain-keeper-${network}.json`,
      alert: (text) => void alert("warn", text),
    });
  } catch (e) {
    // Only the on-chain part stops; trading goes on.
    console.error(`on-chain keeper not started: ${(e as Error).message}`);
    void alert("warn", `on-chain keeper not started: ${(e as Error).message}`);
  }
}
if (onchainBooks.length && !keeper) console.warn("ONCHAIN_BOOKS is set but ONCHAIN_KEEPER_KEY is not: nothing keeps the on-chain options moving");

// The Elysium book (calls on Elysium tokens): its feed, hourly record and hedges, in the trading
// lock's on-chain pass (never from a timer of its own), with its own key and send budget.
let elyKeeper: ElysiumBookKeeper | null = null;
{
  const at = { book: process.env.ELY_BOOK, feed: process.env.ELY_FEED, pricing: process.env.ELY_PRICING };
  const key = process.env.ELYSIUM_KEEPER_KEY as `0x${string}` | undefined;
  const set = Object.values(at).filter(Boolean).length;
  if (set && (set < 3 || Object.values(at).some((a) => a && !/^0x[0-9a-fA-F]{40}$/.test(a)))) throw new Error("ELY_BOOK, ELY_FEED and ELY_PRICING go together, as addresses");
  if (set === 3 && !key) console.warn("ELY_BOOK is set but ELYSIUM_KEEPER_KEY is not: nothing keeps the Elysium options moving");
  if (set === 3 && key) {
    try {
      elyKeeper = new ElysiumBookKeeper({
        chain: elysiumChain(Number(process.env.ELYSIUM_CHAIN_ID ?? 99901), key, at as never, routes.elyBook || undefined),
        alert: (_level, text) => void alert("warn", text),
      });
    } catch (e) {
      console.error(`Elysium book keeper not started: ${(e as Error).message}`);
      void alert("warn", `Elysium book keeper not started: ${(e as Error).message}`);
    }
  }
}

const exchange = makeExchange(network, builderAddress ? { address: builderAddress as `0x${string}`, feeTenthsBps: builderFee } : null);
const runner = new Runner(exchange, store, {
  tickMs: Number(process.env.ENGINE_TICK_MS ?? 5000),
  closeAllFile: `data/CLOSE-ALL-${network}`,
  anchorer: new Anchorer(
    (process.env.ELYSIUM_ANCHOR_KEY as `0x${string}` | undefined) ?? (network === "mainnet" ? operatorKey() : undefined),
    (process.env.ELYSIUM_NETWORK as "mainnet" | "testnet" | undefined) ?? (network === "mainnet" ? "mainnet" : "testnet"),
    (process.env.ELYSIUM_NETWORK ?? (network === "mainnet" ? "mainnet" : "testnet")) === "mainnet" && tokenChainId === 99901 ? tokenBackgroundRpc : undefined,
  ),
  anchorEveryMs: Number(process.env.ANCHOR_EVERY_MS ?? 600_000),
  token,
  grants,
  // Near the floor a new option shrinks at 70% and 90% of the budget lost, instead of closing.
  rules: { ...DEFAULT_RULES, shrinkAt: [0.7, 0.9] },
  alert,
  // Every Elysium step outside trading runs here, inside the trading lock, within one budget per pass.
  onchain: {
    // The guard's log, read for covers the engine did not queue: first in the pass, outside its sends.
    async scan(now: number) {
      await coverQueue.scan(now);
    },
    // Wall-clock time and sends for the whole pass (shared with the runner's covers): once spent,
    // the rest waits for the next pass.
    async tick(now: number, budget = chainBudget()) {
      // The Elysium book first: its feed sample a minute and its hedges wait for nothing (own sends).
      await elyKeeper?.tick(now, budget).catch((e: Error) => console.error(`[elysium] pass failed: ${e.message.split("\n")[0]}`));
      // Hard Floor next: its premium has a window; fuel then sets aside what the next starts need.
      await onchain?.tick(now, budget);
      await onchainFuel?.tick(now, budget);
      // Queued covers: paid out once ready.
      await coverQueue.payOut(now, budget);
      // Creator fees: move what has streamed from the reserve to stakers, on its interval.
      const t = runnerRef?.token;
      if (t && now >= nextDripAt && budgetLeft(budget) > 0) {
        nextDripAt = now + dripEvery;
        budget.sends--;
        await t
          .drip(receiptWait(budget))
          .then((d) => d && console.log(`[engine] streamed ${d.amount.toFixed(6)} HYPE to stakers: ${d.tx}`))
          .catch((e: Error) => console.error(`[engine] drip failed: ${e.message.split("\n")[0]}`));
      }
      // Buy & burn: the round's Elysium step (buy $YTR with the bridged HYPE and burn it).
      if (buyRef && budgetLeft(budget) > 0 && (await buyRef.burnTick())) budget.sends--;
    },
  },
});
runnerRef = runner;
if (keeper) {
  const every = Number(process.env.ONCHAIN_KEEPER_MS ?? 10_000);
  setInterval(() => void keeper.tick(), every);
  void keeper.tick();
  // Price records on their own short timer, so a long pass over options never makes one miss its minute.
  setInterval(() => void keeper.recordTick(), 3_000);
  // A keeper that hangs looks alive: if no pass has finished for 3 minutes, say so (the 5-minute
  // sighting window for Hard Floor runs out soon after).
  let stallAlertAt = 0;
  setInterval(() => {
    const last = keeper.stats.lastTickAt * 1000;
    if (!last || Date.now() - last < 180_000 || Date.now() - stallAlertAt < 3_600_000) return;
    stallAlertAt = Date.now();
    void alert("warn", `the on-chain keeper has not finished a pass for ${Math.round((Date.now() - last) / 60_000)} min: options are not being marked or hedged`);
  }, 60_000);
}
// Once an hour: gas left on the engine's Elysium wallet, which pays for premiums, covers and fuel.
if (onchainBooks.length) {
  const minGas = Number(process.env.ELYSIUM_MIN_GAS ?? 0.05);
  setInterval(() => {
    const t = runnerRef?.token;
    if (!t) {
      if (requireFuel) void alert("warn", "on-chain options cannot start: no $YTR token is loaded, so no fuel can be set aside");
      return;
    }
    void t
      .operatorGas()
      .then((gas) => {
        if (gas < minGas) void alert("warn", `the engine's Elysium wallet has ${gas.toFixed(4)} HYPE left for gas (below ${minGas}): top it up, or premiums, covers and fuel stop`);
      })
      .catch(() => undefined);
  }, 3_600_000);
}
// Watches for keys used outside the engine (sentinel.ts). Reads only; one check at a time.
if (network !== "paper") {
  const sentinel = new Sentinel({
    exchange,
    store,
    alert,
    pauseFile: `data/PAUSE-${network}`,
    operator: () => runner.token?.operator ?? null,
    explorerApi: process.env.ELYSIUM_EXPLORER_API ?? (tokenChainId === 99901 ? "https://elysium.kinetiq.xyz/explorer/api" : undefined),
  });
  // Says hello on every start, so a newly set-up Telegram chat shows at once that alerts reach it.
  void alert("info", `engine started on ${network}; the sentinel is watching`);
  let checking = false;
  setInterval(() => {
    if (checking) return;
    checking = true;
    void sentinel.check().finally(() => (checking = false));
  }, 60_000);
}
const port = Number(process.env.ENGINE_PORT ?? 4100);

// The trade-and-get-the-airdrop campaign (PROMO=on): counts options on the live books from
// PROMO_FROM (ms or an ISO date), else from the first start with it on.
const campaign =
  process.env.PROMO === "on" && onchainBooks.length
    ? promo({
        file: `data/promo-${network}.json`,
        rpc: routes.evmBackground,
        books: onchainBooks,
        from: process.env.PROMO_FROM ? (Number(process.env.PROMO_FROM) || Date.parse(process.env.PROMO_FROM)) : undefined,
        log: (s) => console.warn(`[promo] ${s}`),
      })
    : null;
// Its rewards (YutoriRewards on Elysium, deployed and set from the admin page, or REWARDS_CONTRACT):
// points from tasks reach stations; on Claim the engine's Elysium wallet signs a voucher for the
// station and the trader claims it from the pool at once. Signing is off chain: no transaction.
const rewardsPool =
  campaign && tokenRpc
    ? rewards({
        file: `data/rewards-${network}.json`,
        rpc: tokenBackgroundRpc,
        chainId: tokenChainId,
        contract: (process.env.REWARDS_CONTRACT as `0x${string}` | undefined) ?? null,
        promo: campaign,
        sign: (pool, chainId, account, amount, deadline) => {
          const t = runner.token;
          if (!t) throw Object.assign(new Error("the engine has no Elysium wallet loaded"), { status: 503 });
          return t.signRewardsVoucher(pool, chainId, account, amount, deadline);
        },
        operator: () => runner.token?.operator ?? null,
        forbid: (): string | null => refs?.contract ?? null,
        log: (s) => console.warn(`[rewards] ${s}`),
      })
    : null;

// Integrator referrals (REFERRALS=off: none): a share of the open fee on referred traders' options,
// paid in HYPE from a second YutoriRewards on Elysium (deployed and set from the admin page).
const evmRpc = routes.evmBackground;
const refs =
  onchainBooks.length && tokenRpc && process.env.REFERRALS !== "off"
    ? referrals({
        file: `data/referrals-${network}.json`,
        books: onchainBooks,
        chain: hyperEvmReferralChain(evmRpc, routes.evmLogs),
        pool: elysiumReferralPool(tokenBackgroundRpc),
        chainId: tokenChainId,
        // A hung price read must not hold the pass: ten seconds, then the pass is tried again.
        hypeUsd: () => Promise.race([hypeUsd(), new Promise<number>((_, no) => setTimeout(() => no(new Error("HYPE price timed out")), 10_000))]),
        forbid: (): string | null => rewardsPool?.contract ?? null,
        sign: (pool, chainId, account, amount, deadline) => {
          const t = runner.token;
          if (!t) throw Object.assign(new Error("the engine has no Elysium wallet loaded"), { status: 503 });
          return t.signRewardsVoucher(pool, chainId, account, amount, deadline);
        },
        operator: () => runner.token?.operator ?? null,
        log: (s) => console.warn(`[referrals] ${s}`),
      })
    : null;
if (refs) {
  void refs.tick();
  setInterval(() => void refs.tick(), 60_000);
}

// The Stats page's on-chain totals: every book version ever served (ONCHAIN_STATS_BOOKS, "book:feeBlock,…"), else the live ones.
const stats = onchainBooks.length
  ? onchainStats({
      rpc: routes.evmBackground,
      logsRpc: routes.evmLogs,
      books: process.env.ONCHAIN_STATS_BOOKS ? parseStatsBooks(process.env.ONCHAIN_STATS_BOOKS) : onchainBooks.map((address) => ({ address })),
      log: (s) => console.warn(`[stats] ${s}`),
      file: `data/onchain-stats-${network}.json`,
    })
  : null;

// Automatic buy & burn (mainnet; BUYBACK=off: none): once a day the open fees, less what inviters
// earned, move from the treasury Safe (through its buyback module) to the buyback wallet, become HYPE,
// cross to Elysium and buy $YTR, which is burned. The wallet is the engine's own (made and kept sealed
// like the operator's; BUYBACK_KEY overrides it) and needs a little HYPE for gas on HyperEVM and on
// Elysium. Nothing runs until the module and the burner are deployed and set from the admin page.
if (process.env.BUYBACK !== "off" && stats && tokenRpc && onchainChainId === 999) {
  const buybackKey = (process.env.BUYBACK_KEY as `0x${string}` | undefined) ?? store.buybackKey();
  const b = buyback({
    file: `data/buyback-${network}.json`,
    chain: liveBuybackChain({ key: buybackKey, evmRpc: routes.evm, elyRpc: tokenRpc, pool: () => store.tokenSettings()?.pool ?? null }),
    // All open fees: the inviters' part goes to the referral pool from each round, the rest is burned.
    dueUsd: async () => (await stats.get())?.feesUsd ?? null,
    referrals: () => (refs ? { pool: refs.contract, earnedWei: refs.earnedWei() } : null),
    treasury: (process.env.BUYBACK_TREASURY as `0x${string}` | undefined) ?? "0xF721B7b71f43b0b2b36e1d0B835181e893BdD85f",
    alert: (t) => void alert("warn", t),
    log: (s) => console.log(`[buyback] ${s}`),
  });
  buyRef = b;
  setInterval(() => void b.tick(), 60_000);
}

// Telegram alerts (with the bot on): a trader's options started and settled, and a reward station
// reached, told in the bot's chat once the wallet is linked from the site (TELEGRAM_ALERTS=off: none).
const tgToken = process.env.TELEGRAM_MINIAPP_BOT_TOKEN;
const botOn = !!tgToken && process.env.TELEGRAM_BOT_REPLY !== "off";
let bot: ReturnType<typeof tgBot> | null = null;
// Telegram reach, for the admin page only: bot starts and mini app opens (TELEGRAM_MINIAPP_BOT_TOKEN set).
const reach = tgToken ? tgStats({ file: `data/tg-stats-${network}.json`, botToken: tgToken, log: (s) => console.warn(`[tg-stats] ${s}`) }) : null;
const alerts =
  botOn && onchainBooks.length && process.env.TELEGRAM_ALERTS !== "off"
    ? tgAlerts({
        file: `data/tg-alerts-${network}.json`,
        books: onchainBooks,
        read: hyperEvmAlertReader(routes.evmBackground),
        send: (chat, text) => (bot ? bot.send(chat, text) : Promise.resolve()),
        stationOf: rewardsPool
          ? async (w) => {
              const s = await rewardsPool.status(w);
              return { station: s.station, hype: s.stations[s.station]?.hype ?? "", due: BigInt(s.claimableWei) > 0n && !s.full };
            }
          : undefined,
        log: (s) => console.warn(`[tg-alerts] ${s}`),
      })
    : null;

startServer({
  gifts: giftFactories.length && coreReader ? giftChecks(coreReader, onchainChainId, routes.evm || undefined) : null,
  port,
  origin: process.env.ENGINE_ORIGIN ?? "http://localhost:3200",
  store,
  runner,
  exchange,
  token,
  onchain,
  onchainFuel,
  grants,
  coverQueue,
  keeper,
  onchainStats: stats,
  admin: process.env.ENGINE_ADMIN ?? null,
  promo: campaign,
  rewards: rewardsPool,
  referrals: refs,
  buyback: buyRef,
  tgStats: reach,
  tgAlerts: alerts ? { code: (w) => alerts.code(w), bot: process.env.TELEGRAM_BOT_USERNAME ?? "Yutoritradebot" } : null,
  tokenNet: tokenRpc ? { chainId: tokenChainId, rpc: tokenRpc, publicRpc: rpcFor(tokenChainId), operatorKey } : undefined,
  limits: {
    // Crypto on the main dex, stocks, indices and commodities on XYZ (see symbols.ts).
    coins: new Set(MARKETS.map((m) => m.symbol)),
    // Budget per option: any amount above zero unless these are set ("Infinity" or unset: no ceiling).
    minBudget: Number(process.env.ENGINE_MIN_BUDGET ?? 0),
    maxBudget: Number(process.env.ENGINE_MAX_BUDGET ?? Infinity),
    maxDays: Number(process.env.ENGINE_MAX_DAYS ?? 30),
    // Quarterly options (last Friday of Mar/Jun/Sep/Dec, 08:00 UTC) up to this many days out: the next three or four.
    maxQuarterDays: Number(process.env.ENGINE_MAX_QUARTER_DAYS ?? 365),
    // No cap on open options (unset or "Infinity"); an account still runs one option per market.
    maxOpenPerUser: Number(process.env.ENGINE_MAX_OPEN ?? Infinity),
    allowedUsers: allowed.length ? new Set([...allowed, ...readAllowFile(`data/ALLOW-${network}.json`)]) : null,
    pauseFile: `data/PAUSE-${network}`,
    offchainClosed,
    allowFile: `data/ALLOW-${network}.json`,
    closeAllFile: `data/CLOSE-ALL-${network}`,
  },
});
// A stray rejection is logged, never fatal: open positions must keep being managed.
process.on("unhandledRejection", (e) => console.error(`[engine] unhandled: ${(e as Error)?.message ?? String(e)}`));
if (offchainClosed) {
  // Nobody's key is kept once the off-chain mode is closed: only those still running an off-chain
  // position keep theirs until it ends (the next restart drops it).
  const running = new Set(store.positions((p) => p.status === "open").map((p) => p.user.toLowerCase()));
  const dropped = store.dropAgents(running);
  if (dropped) await store.save();
  console.log(`[engine] off-chain trading closed: ${dropped} agent key(s) deleted, ${store.agentCount()} kept for running positions`);
}
runner.start();


// The bot's own chat: /start answers with the terminal as a mini app (TELEGRAM_BOT_REPLY=off: silent).
if (botOn) {
  bot = tgBot({
    token: tgToken!,
    appUrl: process.env.TELEGRAM_MINIAPP_URL ?? "https://yutori.trade/tg",
    airdrop: process.env.PROMO === "on" ? { minBudgetUsd: MIN_BUDGET_USD, minRunMin: MIN_RUN_MS / 60_000 } : null,
    alerts,
    onStart: (chat) => reach?.start(chat),
    log: (s) => console.warn(`[tgbot] ${s}`),
  });
  bot.start();
}
if (alerts) {
  setInterval(() => void alerts.tick(), 15_000);
  void alerts.tick();
}
console.log(`[engine] ${network} on :${port}, ${store.positions((p) => p.status === "open").length} open positions resumed`);
