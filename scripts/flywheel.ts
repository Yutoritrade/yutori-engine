// The treasury's side of the flywheel.
//
//   npm run flywheel -- status
//       Builder fees earned on Hyperliquid (from ENGINE_BUILDER_ADDRESS) and the
//       token's on-chain totals (burned, pool, rounds).
//
//   npm run flywheel -- distribute <tokens> <usdcSpent> [swapTxHash]
//       After the fees were swapped for $YUTORI on Elysium: sends <tokens> from
//       the treasury wallet (YUTORI_OPERATOR_KEY) through the flywheel contract,
//       which burns part and puts the rest in the Hard Floor pool. The USDC the
//       buy cost is recorded on chain with the round.
//
// Needs YUTORI_DEPLOYMENT and YUTORI_OPERATOR_KEY (and YUTORI_PRICE_USD for the token reader).

import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { createPublicClient, createWalletClient, defineChain, http, keccak256, parseAbi, parseEther, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { TokenChain } from "../src/engine/token.js";

const [command = "status", ...args] = process.argv.slice(2);
const token = TokenChain.fromEnv(process.env);
if (!token) throw new Error("set YUTORI_DEPLOYMENT (and YUTORI_OPERATOR_KEY, YUTORI_PRICE_USD)");

if (command === "status") {
  const builder = process.env.ENGINE_BUILDER_ADDRESS as `0x${string}` | undefined;
  if (builder) {
    const isTestnet = process.env.ENGINE_NETWORK === "testnet";
    const info = new InfoClient({ transport: new HttpTransport({ isTestnet }) });
    const r = await info.referral({ user: builder });
    console.log(`builder ${builder} on ${isTestnet ? "testnet" : "mainnet"}`);
    console.log(`  builder fees earned  $${r.builderRewards}`);
    console.log(`  unclaimed rewards    $${r.unclaimedRewards}`);
  } else console.log("no ENGINE_BUILDER_ADDRESS: builder fees not shown");
  console.log(JSON.stringify(await token.totals(), null, 2));
} else if (command === "distribute") {
  const [tokens, usdc, ref] = args;
  if (!tokens || !usdc) throw new Error("usage: distribute <tokens> <usdcSpent> [swapTxHash]");
  const key = (process.env.YUTORI_OPERATOR_KEY ?? process.env.ELYSIUM_ANCHOR_KEY) as Hex;
  const d = token.deployment;
  const rpc = process.env.YUTORI_RPC ?? { 99901: "https://rpc.elysium.kinetiq.xyz", 99801: "https://testnet-rpc.elysium.kinetiq.xyz", 31337: "http://127.0.0.1:8545" }[d.chainId];
  const chain = defineChain({ id: d.chainId, name: "elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc!] } } });
  const wallet = createWalletClient({ chain, transport: http(rpc), account: privateKeyToAccount(key) });
  const reader = createPublicClient({ chain, transport: http(rpc) });
  const amount = parseEther(tokens);
  const usdcSpent = BigInt(Math.round(Number(usdc) * 1e6));
  const refHash = ref && /^0x[0-9a-fA-F]{64}$/.test(ref) ? (ref as Hex) : keccak256(toHex(ref ?? `round-${Date.now()}`));
  const approve = await wallet.writeContract({ address: d.token, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [d.flywheel, amount] });
  await reader.waitForTransactionReceipt({ hash: approve });
  const hash = await wallet.writeContract({
    address: d.flywheel,
    abi: parseAbi(["function distribute(uint256,uint256,bytes32)"]),
    functionName: "distribute",
    args: [amount, usdcSpent, refHash],
  });
  const receipt = await reader.waitForTransactionReceipt({ hash });
  console.log(`round sent: ${hash} (${receipt.status})`);
  console.log(JSON.stringify((await token.totals()).flywheel, null, 2));
} else throw new Error(`unknown command ${command}`);
