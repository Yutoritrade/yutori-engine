// ElySwap on Elysium: HYPE ⇄ USDC in the native HYPE/USDC v4 pool, for the site's Deposit and Withdraw.
//   DEPLOYER_PRIVATE_KEY=… npx hardhat run scripts/deploy-ely-swap.ts --network elysium
import { mkdirSync, writeFileSync } from "node:fs";
import { network } from "hardhat";
import { zeroAddress } from "viem";

const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";
const { viem } = await network.create();
const pub = await viem.getPublicClient();
const chainId = await pub.getChainId();
const swap = await viem.deployContract("ElySwap", [PM, USDC, 3000, 60, zeroAddress]);
const [pm, usdc, fee, ts] = await Promise.all([swap.read.poolManager(), swap.read.usdc(), swap.read.fee(), swap.read.tickSpacing()]);
console.log(`ElySwap ${swap.address} on ${chainId}: pm ${pm} usdc ${usdc} fee ${fee} ts ${ts}`);
mkdirSync("deployments", { recursive: true });
writeFileSync(`deployments/${chainId}-elyswap.json`, JSON.stringify({ swap: swap.address, poolManager: pm, usdc, fee, tickSpacing: ts, at: new Date().toISOString() }, null, 2));
