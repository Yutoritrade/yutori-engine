// Test tokens from the testnet $YUTORI (TestYutori) to the operator wallet.
//   npm run faucet -- <tokens>
// Only works on a deployment with testToken: true.

import { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import type { Deployment } from "../src/engine/token.js";

const amount = process.argv[2] ?? "1000";
const d = JSON.parse(readFileSync(process.env.YUTORI_DEPLOYMENT ?? "", "utf8")) as Deployment;
if (!d.testToken) throw new Error("this deployment uses the real token: no faucet");
const rpc = process.env.YUTORI_RPC ?? { 99801: "https://testnet-rpc.elysium.kinetiq.xyz", 31337: "http://127.0.0.1:8545" }[d.chainId as 99801 | 31337];
const chain = defineChain({ id: d.chainId, name: "elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc!] } } });
const wallet = createWalletClient({ chain, transport: http(rpc), account: privateKeyToAccount((process.env.YUTORI_OPERATOR_KEY ?? process.env.ELYSIUM_ANCHOR_KEY) as Hex) });
const reader = createPublicClient({ chain, transport: http(rpc) });
const hash = await wallet.writeContract({ address: d.token, abi: parseAbi(["function faucet(uint256)"]), functionName: "faucet", args: [parseEther(amount)] });
await reader.waitForTransactionReceipt({ hash });
console.log(`faucet ${amount} tYUTORI to ${wallet.account.address}: ${hash}`);
