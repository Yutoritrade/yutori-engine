// Deploys YutoriUsdcFuel on Elysium: fuel bought with the trader's USDC as an option opens. No owner,
// no roles: nothing to hand over afterwards. Checks the pools it was given against the chain.
//
//   DEPLOYER_PRIVATE_KEY=… npx hardhat run scripts/deploy-usdc-fuel.ts --network elysium
//
// Writes deployments/<chainId>-usdc-fuel.json. Then the engine's env: USDC_FUEL=<address>.
import { writeFileSync } from "node:fs";
import { network } from "hardhat";
import { zeroAddress } from "viem";

const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";
const FUEL = (process.env.FUEL ?? "0xbdfb54090704abe7c7649fbca3bd99e4dea22d12") as `0x${string}`;
const YTR = "0x5ebd8efb0ff0387702365ec0baccda20621f54eb";
const USDC_POOL = { currency0: zeroAddress, currency1: USDC, fee: 3000, tickSpacing: 60, hooks: zeroAddress } as const;
const YTR_POOL = { currency0: zeroAddress, currency1: YTR, fee: 8388608, tickSpacing: 200, hooks: "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec" } as const;

const { viem } = await network.create();
const pub = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
const chainId = await pub.getChainId();

const uf = await viem.deployContract("YutoriUsdcFuel", [PM, FUEL, USDC, USDC_POOL, YTR_POOL]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const checks: [string, boolean][] = [
  ["fuel", same(await uf.read.fuel(), FUEL)],
  ["ytr is the tank's token", same(await uf.read.ytr(), YTR)],
  ["usdc", same(await uf.read.usdc(), USDC)],
  ["pool manager", same(await uf.read.poolManager(), PM)],
];
for (const [k, ok] of checks) console.log(`${ok ? "ok " : "BAD"} ${k}`);
if (checks.some(([, ok]) => !ok)) throw new Error("deployment check failed");

const out = { chainId, deployedAt: new Date().toISOString(), deployer: deployer.account.address, usdcFuel: uf.address, fuel: FUEL, usdc: USDC, usdcPool: USDC_POOL, ytrPool: YTR_POOL };
writeFileSync(`deployments/${chainId}-usdc-fuel.json`, JSON.stringify(out, null, 2));
console.log(`YutoriUsdcFuel ${uf.address}`);
