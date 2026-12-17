// Readiness check for the testnet engine. Read-only, no keys.
//
//   npm run testnet:check              marks for the engine's coins on testnet
//   npm run testnet:check -- 0xADDRESS  plus that account's USDC and approved agents

import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { HyperliquidExchange } from "../src/engine/exchange.js";

const COINS = ["BTC", "ETH", "HYPE", "SOL", "XRP", "BNB", "LINK", "AAVE", "ENA", "NEAR", "ZEC"];
const address = process.argv[2] as `0x${string}` | undefined;

const testnet = new HyperliquidExchange("testnet");
const snap = await testnet.snapshot();
const mainnet = new InfoClient({ transport: new HttpTransport() });
const mainMids = await mainnet.allMids();

console.log("coin    testnet mark     mainnet mid     gap");
for (const coin of COINS) {
  const t = snap.marks.get(coin);
  const m = Number(mainMids[coin]);
  const gap = t && m ? `${(((t - m) / m) * 100).toFixed(1)}%` : "-";
  console.log(`${coin.padEnd(7)} ${String(t ?? "missing").padEnd(16)} ${String(m || "-").padEnd(15)} ${gap}`);
}

if (address) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("not an address");
  const info = new InfoClient({ transport: new HttpTransport({ isTestnet: true }) });
  const [state, agents] = await Promise.all([info.clearinghouseState({ user: address }), info.extraAgents({ user: address })]);
  console.log(`\n${address} on testnet`);
  console.log(`  account value  $${state.marginSummary.accountValue}`);
  console.log(`  withdrawable   $${state.withdrawable}`);
  console.log(`  open positions ${state.assetPositions.length}`);
  console.log(`  agents         ${agents.length ? agents.map((a) => `${a.name || "(unnamed)"} ${a.address}`).join(", ") : "none"}`);
}
