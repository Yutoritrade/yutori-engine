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
//   YUTORI_CHAIN_ID         chain the admin page sets the token on, default 99901 (Elysium mainnet)
// Without YUTORI_DEPLOYMENT the token comes from the admin page (kept in the state file),
// and the engine signs on Elysium with its own wallet, made on first use and kept sealed.
//
// Controls while it runs (files in data/):
//   PAUSE-<network>      exists: no new positions
//   CLOSE-ALL-<network>  exists: every open position is closed next tick

import { DEFAULT_RULES } from "./position.js";
import { randomBytes } from "node:crypto";
import { Anchorer } from "./anchor.js";
import { makeExchange, type Network } from "./exchange.js";
import { Runner } from "./runner.js";
import { readAllowFile, startServer } from "./server.js";
import { MARKETS } from "./symbols.js";
import { rpcFor, TokenChain } from "./token.js";
import { parseSecret, Store } from "./store.js";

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
const tokenRpc = rpcFor(tokenChainId, process.env.YUTORI_RPC);
const operatorKey = () => (process.env.YUTORI_OPERATOR_KEY as `0x${string}` | undefined) ?? store.operatorKey();
// A token set from the admin page is restored by the server (with its market price feed).
const token = TokenChain.fromEnv(process.env);

const exchange = makeExchange(network, builderAddress ? { address: builderAddress as `0x${string}`, feeTenthsBps: builderFee } : null);
const runner = new Runner(exchange, store, {
  tickMs: Number(process.env.ENGINE_TICK_MS ?? 5000),
  closeAllFile: `data/CLOSE-ALL-${network}`,
  anchorer: new Anchorer(
    (process.env.ELYSIUM_ANCHOR_KEY as `0x${string}` | undefined) ?? (network === "mainnet" ? operatorKey() : undefined),
    (process.env.ELYSIUM_NETWORK as "mainnet" | "testnet" | undefined) ?? (network === "mainnet" ? "mainnet" : "testnet"),
  ),
  anchorEveryMs: Number(process.env.ANCHOR_EVERY_MS ?? 600_000),
  token,
  // Near the floor a new option shrinks at 70% and 90% of the budget lost, instead of closing.
  rules: { ...DEFAULT_RULES, shrinkAt: [0.7, 0.9] },
});
const port = Number(process.env.ENGINE_PORT ?? 4100);

startServer({
  port,
  origin: process.env.ENGINE_ORIGIN ?? "http://localhost:3200",
  store,
  runner,
  exchange,
  token,
  admin: process.env.ENGINE_ADMIN ?? null,
  tokenNet: tokenRpc ? { chainId: tokenChainId, rpc: tokenRpc, operatorKey } : undefined,
  limits: {
    // Crypto on the main dex, stocks, indices and commodities on XYZ (see symbols.ts).
    coins: new Set(MARKETS.map((m) => m.symbol)),
    // Budget per option: any amount above zero unless these are set ("Infinity" or unset: no ceiling).
    minBudget: Number(process.env.ENGINE_MIN_BUDGET ?? 0),
    maxBudget: Number(process.env.ENGINE_MAX_BUDGET ?? Infinity),
    maxDays: Number(process.env.ENGINE_MAX_DAYS ?? 30),
    // No cap on open options (unset or "Infinity"); an account still runs one option per market.
    maxOpenPerUser: Number(process.env.ENGINE_MAX_OPEN ?? Infinity),
    allowedUsers: allowed.length ? new Set([...allowed, ...readAllowFile(`data/ALLOW-${network}.json`)]) : null,
    pauseFile: `data/PAUSE-${network}`,
    allowFile: `data/ALLOW-${network}.json`,
    closeAllFile: `data/CLOSE-ALL-${network}`,
  },
});
// A stray rejection is logged, never fatal: open positions must keep being managed.
process.on("unhandledRejection", (e) => console.error(`[engine] unhandled: ${(e as Error)?.message ?? String(e)}`));
runner.start();
// Creator fees: move what has streamed from the reserve to stakers, on a timer.
{
  const dripEvery = Number(process.env.DRIP_EVERY_MS ?? 3_600_000);
  setInterval(() => {
    runner.token
      ?.drip()
      .then((d) => d && console.log(`[engine] streamed ${d.amount.toFixed(6)} HYPE to stakers: ${d.tx}`))
      .catch((e: Error) => console.error(`[engine] drip failed: ${e.message.split("\n")[0]}`));
  }, dripEvery).unref();
}
console.log(`[engine] ${network} on :${port}, ${store.positions((p) => p.status === "open").length} open positions resumed`);
