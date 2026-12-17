// Paying for an Elysium call in HYPE, on a fork of mainnet with the live book and ElySwap: a wallet
// holding only HYPE swaps just what the deposit needs (the site's own sums), approves, opens.
import { network } from "hardhat";
import { formatEther, formatUnits, parseAbi, parseEther, maxUint256 } from "viem";

const BOOK = "0x0c257e3444cdeb326982c8759d63637d0f0487c8";
const PRICING = "0x9963beacdf5262383de3ffe0cc16afe7f583b27b";
const HEDGE = "0x31589292783b58a1234865a3109b247ba66a7c81";
const SWAP = "0x17c8abfafe2f390d5f16e957ebf71d5a589ff05a";
const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";

const { viem, networkHelpers } = await network.create("elysiumFork");
const pub = await viem.getPublicClient();
const [, user] = await viem.getWalletClients();
const me = user.account.address;
await networkHelpers.setBalance(me, parseEther("20"));
await networkHelpers.mine(); // reads at the fork block itself count as history

const book = parseAbi([
  "struct OpenArgs { uint32 marketId; uint256 moneyness; uint64 expiry; uint256 budget; address pricing; address hedge; uint256 minUnits; uint256 maxPay; bool hedgeNow; }",
  "function preview(OpenArgs a) view returns (uint256,uint256,uint256,uint256,uint256,uint256)",
  "function open(OpenArgs a) returns (uint256)",
  "function optionsOf(address) view returns (uint256[])",
]);
const swap = parseAbi(["function hypeToUsdc(uint256 minOut, uint256 deadline) payable returns (uint256)"]);
const erc = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);

const now = Number((await pub.getBlock()).timestamp);
const args = (x: { minUnits?: bigint; maxPay?: bigint; hedgeNow?: boolean } = {}) => ({
  marketId: 1,
  moneyness: 10n ** 18n,
  expiry: BigInt(now + 7 * 86400 + 600),
  budget: 50_000_000n,
  pricing: PRICING,
  hedge: HEDGE,
  minUnits: x.minUnits ?? 0n,
  maxPay: x.maxPay ?? maxUint256,
  hedgeNow: x.hedgeNow ?? false,
}) as const;

const r = await pub.readContract({ address: BOOK, abi: book, functionName: "preview", args: [args()] });
const pay = r[3] + r[4];
const maxPay = pay + pay / 100n;
console.log(`deposit ${formatUnits(pay, 6)} USDC`);

// The site's sums: shortfall with the open's room, 2% more HYPE than the pool's rate says.
const bal = await pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [me] });
const want = maxPay - bal;
const deadline = BigInt(now + 600);
const one = parseEther("1");
const { result: perHype } = await pub.simulateContract({ address: SWAP, abi: swap, functionName: "hypeToUsdc", args: [0n, deadline], value: one, account: me });
const value = (want * one * 102n) / (perHype * 100n) + 1n;
const h0 = await pub.getBalance({ address: me });
await user.writeContract({ address: SWAP, abi: swap, functionName: "hypeToUsdc", args: [want, deadline], value });
const got = await pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [me] });
console.log(`swapped ${formatEther(value)} HYPE -> ${formatUnits(got, 6)} USDC (wanted ${formatUnits(want, 6)})`);

await user.writeContract({ address: USDC, abi: erc, functionName: "approve", args: [BOOK, maxPay] });
let hedgeNow = true;
try {
  await pub.simulateContract({ address: BOOK, abi: book, functionName: "open", args: [args({ minUnits: (r[1] * 98n) / 100n, maxPay, hedgeNow: true })], account: me });
} catch {
  hedgeNow = false;
}
await user.writeContract({ address: BOOK, abi: book, functionName: "open", args: [args({ minUnits: (r[1] * 98n) / 100n, maxPay, hedgeNow })] });
const ids = await pub.readContract({ address: BOOK, abi: book, functionName: "optionsOf", args: [me] });
const left = await pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [me] });
const spent = h0 - (await pub.getBalance({ address: me }));
console.log(`opened #${ids.at(-1)} (hedgeNow ${hedgeNow}); USDC left in wallet ${formatUnits(left, 6)}; HYPE spent incl gas ${formatEther(spent)}`);
