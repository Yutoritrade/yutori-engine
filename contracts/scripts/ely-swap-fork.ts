// ElySwap against the real HYPE/USDC v4 pool on an Elysium fork: HYPE → USDC and back, with the
// site's own minimum (the simulated result less 0.5%).
import { network } from "hardhat";
import { formatEther, formatUnits, parseAbi, parseEther, zeroAddress } from "viem";

const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";
const conn = await network.create("elysiumFork");
const { viem } = conn;
const pub = await viem.getPublicClient();
const [, user] = await viem.getWalletClients();
const pmAddr = (process.env.ELY_PM ?? PM) as `0x${string}`;
const swap = await viem.deployContract("ElySwap", [pmAddr, USDC, 3000, 60, zeroAddress]);
const erc = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
const usdcOf = () => pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [user.account.address] });

const u0 = await usdcOf();
const sim = await pub.simulateContract({ address: swap.address, abi: swap.abi, functionName: "hypeToUsdc", args: [0n, deadline], value: parseEther("1"), account: user.account.address });
const min = (sim.result * 995n) / 1000n;
await swap.write.hypeToUsdc([min, deadline], { account: user.account, value: parseEther("1") });
const got = (await usdcOf()) - u0;
console.log(`1 HYPE -> ${formatUnits(got, 6)} USDC (quoted ${formatUnits(sim.result, 6)})`);

await user.writeContract({ address: USDC, abi: erc, functionName: "approve", args: [swap.address, got] });
const h0 = await pub.getBalance({ address: user.account.address });
const sim2 = await pub.simulateContract({ address: swap.address, abi: swap.abi, functionName: "usdcToHype", args: [got, 0n, deadline], account: user.account.address });
const hash = await swap.write.usdcToHype([got, (sim2.result * 995n) / 1000n, deadline], { account: user.account });
const r = await pub.waitForTransactionReceipt({ hash });
const back = (await pub.getBalance({ address: user.account.address })) - h0 + r.gasUsed * r.effectiveGasPrice;
console.log(`${formatUnits(got, 6)} USDC -> ${formatEther(back)} HYPE (round trip cost ${((1 - Number(formatEther(back))) * 100).toFixed(2)}%)`);
console.log(`swap holds: ${formatEther(await pub.getBalance({ address: swap.address }))} HYPE, ${formatUnits(await usdcOf().then(() => pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [swap.address] })), 6)} USDC`);
