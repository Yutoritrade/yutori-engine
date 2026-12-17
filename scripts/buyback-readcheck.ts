// Read-only check of the buy & burn wiring on the live chains: sends nothing, holds no funds.
//   npx tsx scripts/buyback-readcheck.ts
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { createPublicClient, http, parseAbi } from "viem";
import { generatePrivateKey } from "viem/accounts";

import { ELYSIUM_INBOX, liveBuybackChain, spotPx } from "../src/engine/buyback-chain.js";

const TREASURY = "0xF721B7b71f43b0b2b36e1d0B835181e893BdD85f" as const;
const pool = { poolManager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1" as const, id: "0xee608adaff92fff7334dcdabbcfbd0218f617b6a84046f7f48ca6ce2fce385d5" as const };
// A throwaway key: only its address is used, for reads.
const c = liveBuybackChain({ key: generatePrivateKey(), evmRpc: "https://rpc.hyperliquid.xyz/evm", elyRpc: "https://rpc.elysium.kinetiq.xyz", pool: () => pool });

const info = new InfoClient({ transport: new HttpTransport() });
const m = await info.spotMeta();
const t = (m.tokens.find((x) => x.name === "HYPE" && x.isCanonical) ?? m.tokens.find((x) => x.name === "HYPE"))!;
const u = m.universe.find((p) => p.tokens[0] === t.index && p.tokens[1] === 0)!;
const mids = await info.allMids();
console.log(`HYPE token ${t.index} ${t.tokenId} szDecimals ${t.szDecimals} weiDecimals ${t.weiDecimals}; pair ${u.name} asset ${10_000 + u.index}; mid ${mids[u.name]} → limit ${spotPx(Number(mids[u.name]) * 1.01, t.szDecimals)}`);
console.log(`treasury spot USDC ${Number(await c.safeUsdc(TREASURY)) / 1e6}`);
console.log(`fresh wallet spot ${JSON.stringify(await c.spot(), (_, v) => (typeof v === "bigint" ? v.toString() : v))}, evm ${await c.evmBalance()}, ely ${await c.elyBalance()}`);
console.log(`YTR per HYPE ${(await c.tokensPerHype()).toFixed(0)}`);

const evm = createPublicClient({ transport: http("https://rpc.hyperliquid.xyz/evm") });
const code = await evm.getCode({ address: ELYSIUM_INBOX });
console.log(`inbox code ${code ? code.length / 2 - 1 : 0} bytes`);
const inbox = parseAbi(["function bridge() view returns (address)", "function sequencerInbox() view returns (address)"]);
const bridge = await evm.readContract({ address: ELYSIUM_INBOX, abi: inbox, functionName: "bridge" });
const rollup = await evm.readContract({ address: bridge, abi: parseAbi(["function rollup() view returns (address)"]), functionName: "rollup" });
console.log(`inbox.bridge ${bridge}, bridge.rollup ${rollup}`);
const rc = parseAbi(["function chainId() view returns (uint256)"]);
console.log(`rollup chainId ${await evm.readContract({ address: rollup, abi: rc, functionName: "chainId" }).catch((e: Error) => e.message.slice(0, 80))}`);
