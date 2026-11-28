// Read-only look at a mainnet account before the engine trades for it.
//
//   npm run mainnet:check -- 0xADDRESS

import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";

const address = process.argv[2];
if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("usage: npm run mainnet:check -- 0xADDRESS");
const user = address as `0x${string}`;

const info = new InfoClient({ transport: new HttpTransport() });
const [state, agents] = await Promise.all([info.clearinghouseState({ user }), info.extraAgents({ user })]);
console.log(`${user} on mainnet`);
console.log(`  account value  $${state.marginSummary.accountValue}`);
console.log(`  withdrawable   $${state.withdrawable}`);
console.log(`  open positions ${state.assetPositions.map((p) => `${p.position.coin} ${p.position.szi}`).join(", ") || "none"}`);
console.log(`  agents         ${agents.length ? agents.map((a) => `${a.name || "(unnamed)"} ${a.address}`).join(", ") : "none"}`);
