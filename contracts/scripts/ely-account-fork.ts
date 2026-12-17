// The Elysium option account on a fork of mainnet, against the live book and ElySwap: fund with
// HYPE, open a call from the balance (hedged at open), close it early back into the balance,
// withdraw as HYPE. Reports every amount.
import { network } from "hardhat";
import { formatEther, formatUnits, parseEther } from "viem";

const BOOK = "0x0c257e3444cdeb326982c8759d63637d0f0487c8";
const PRICING = "0x9963beacdf5262383de3ffe0cc16afe7f583b27b";
const HEDGE = "0x31589292783b58a1234865a3109b247ba66a7c81";
const SWAP = "0x17c8abfafe2f390d5f16e957ebf71d5a589ff05a";

const { viem, networkHelpers } = await network.create("elysiumFork");
const pub = await viem.getPublicClient();
const [, user] = await viem.getWalletClients();
const me = user.account.address;
await networkHelpers.setBalance(me, parseEther("30"));
await networkHelpers.mine(); // reads at the fork block itself count as history

const acct = await viem.deployContract("ElyAccount", [BOOK, SWAP]);
const book = await viem.getContractAt("ElyBook", BOOK);
const as = await viem.getContractAt("ElyAccount", acct.address, { client: { wallet: user } });
const now = async () => BigInt((await pub.getBlock()).timestamp);

// Fund: 12 HYPE, at least 99.5% of what the pool quotes.
const swap = await viem.getContractAt("ElySwap", SWAP);
const sim = await pub.simulateContract({ address: SWAP, abi: swap.abi, functionName: "hypeToUsdc", args: [0n, (await now()) + 600n], value: parseEther("12"), account: me });
await as.write.fundHype([(sim.result * 995n) / 1000n, (await now()) + 600n], { value: parseEther("12") });
const b0 = await acct.read.balanceOf([me]);
console.log(`funded 12 HYPE -> balance ${formatUnits(b0, 6)} USDC`);

// Open a 7-day ATM KNTQ call for $50 from the balance.
const a = {
  marketId: 1,
  moneyness: 10n ** 18n,
  expiry: (await now()) + 7n * 86400n + 600n,
  budget: 50_000_000n,
  pricing: PRICING,
  hedge: HEDGE,
  minUnits: 0n,
  maxPay: b0,
  hedgeNow: true,
} as const;
const est = await pub.estimateContractGas({ address: acct.address, abi: acct.abi, functionName: "open", args: [a], account: me });
console.log(`open gas estimate ${est}`);
const oh = await as.write.open([a], { gas: 5_000_000n });
console.log(`open gas used ${(await pub.waitForTransactionReceipt({ hash: oh })).gasUsed}`);
const id = (await book.read.optionCount()) - 1n;
const o = await book.read.option([id]);
const b1 = await acct.read.balanceOf([me]);
console.log(`opened #${id}: deposit ${formatUnits(o.deposit, 6)}, hedge held ${formatEther(o.held)} KNTQ, owner is account ${o.owner.toLowerCase() === acct.address.toLowerCase()}; balance ${formatUnits(b1, 6)}`);

// Close early: everything sold, back into the balance.
await as.write.close([id]);
const b2 = await acct.read.balanceOf([me]);
const c = await book.read.option([id]);
console.log(`closed: result ${formatUnits(c.result, 6)} USDC, paid ${c.paid}; balance ${formatUnits(b2, 6)}`);

// Withdraw all as HYPE.
const simOut = await pub.simulateContract({ address: acct.address, abi: acct.abi, functionName: "withdrawHype", args: [b2, 0n, (await now()) + 600n, me], account: me });
const h0 = await pub.getBalance({ address: me });
const hash = await as.write.withdrawHype([b2, (simOut.result * 995n) / 1000n, (await now()) + 600n, me]);
const r = await pub.waitForTransactionReceipt({ hash });
const got = (await pub.getBalance({ address: me })) - h0 + r.gasUsed * r.effectiveGasPrice;
console.log(`withdrew ${formatUnits(b2, 6)} USDC -> ${formatEther(got)} HYPE; account holds ${formatUnits(await acct.read.balanceOf([me]), 6)} USDC, ${formatEther(await pub.getBalance({ address: acct.address }))} HYPE`);
console.log(`round trip: 12 HYPE in, ${formatEther(got)} HYPE out (${((1 - Number(formatEther(got)) / 12) * 100).toFixed(2)}% cost)`);
