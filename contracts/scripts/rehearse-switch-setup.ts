// Testnet only: a copy of the pool live on Elysium mainnet, to rehearse deploy-switch.ts on.
// The V1 vault, fuel tank and guard (byte for byte the mainnet code, contracts/legacy), a flywheel,
// a YutoriOwner behind its own short timelock with the deployer as Safe, a staker and a trader's fuel.
//
//   DEPLOYER_PRIVATE_KEY=… TOKEN=0x… npx hardhat run scripts/rehearse-switch-setup.ts --network elysiumTestnet
//
// Writes deployments/<chainId>-oldpool.json.

import { writeFile } from "node:fs/promises";
import { network } from "hardhat";
import { parseEther, zeroAddress } from "viem";

const { viem } = await network.create();
const pub = await viem.getPublicClient();
const [me] = await viem.getWalletClients();
const chainId = await pub.getChainId();
if (chainId === 99901) throw new Error("testnet only");
const mined = async (p: Promise<`0x${string}`>) => {
  const r = await pub.waitForTransactionReceipt({ hash: await p });
  if (r.status !== "success") throw new Error("reverted");
};
const T = (n: number) => parseEther(String(n));
const token = await viem.getContractAt("TestYutori", process.env.TOKEN as `0x${string}`);
const vault = await viem.deployContract("YutoriVaultV1", [token.address, me.account.address]);
const fuel = await viem.deployContract("YutoriFuelV1", [token.address, vault.address, me.account.address]);
const guard = await viem.deployContract("YutoriCoverGuardV1", [vault.address, me.account.address, me.account.address, 500n]);
const flywheel = await viem.deployContract("YutoriFlywheel", [token.address, vault.address, me.account.address]);
await mined(vault.write.setEngine([guard.address]));
await mined(fuel.write.setEngine([me.account.address]));
// a staker and a trader's fuel, as on mainnet
await mined(token.write.faucet([T(1_000)]));
await mined(token.write.approve([vault.address, T(600)]));
await mined(vault.write.stake([T(600)]));
await mined(token.write.approve([fuel.address, T(50)]));
await mined(fuel.write.deposit([T(50)]));
// the old owner behind its own timelock (60 s here), the deployer standing in for the Safe
const timelock = await viem.deployContract("YutoriTimelock", [60n, [me.account.address], [zeroAddress], zeroAddress]);
const owner = await viem.deployContract("YutoriOwner", [timelock.address, me.account.address, vault.address, fuel.address, guard.address, flywheel.address, zeroAddress]);
for (const c of [vault, fuel, flywheel]) {
  await mined(c.write.transferOwnership([owner.address]));
  await mined(owner.write.accept([c.address]));
}
const out = { chainId, token: token.address, vault: vault.address, fuel: fuel.address, guard: guard.address, flywheel: flywheel.address, oldOwner: owner.address, oldTimelock: timelock.address, safe: me.account.address };
await writeFile(`deployments/${chainId}-oldpool.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
