// Deploys the yutori token contracts and writes deployments/<chainId>.json.
//
//   npx hardhat run scripts/deploy.ts --network localhost
//   DEPLOYER_PRIVATE_KEY=… ENGINE_ADDRESS=0x… npx hardhat run scripts/deploy.ts --network elysiumTestnet
//
// TOKEN=0x… uses an existing $YUTORI; without it a TestYutori (with a faucet) is deployed.
// ENGINE_ADDRESS is the engine's operator wallet (the one that burns fuel and pays covers);
// it defaults to the deployer. ADMIN is the wallet that ends up owning every contract
// (it accepts ownership of Vault, Fuel and Flywheel from the site's admin page) and owns
// the creator-fee reserve from the start; it defaults to the deployer.

import { mkdir, writeFile } from "node:fs/promises";
import { network } from "hardhat";

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
const chainId = await publicClient.getChainId();

const owner = deployer.account.address;
const engine = (process.env.ENGINE_ADDRESS ?? owner) as `0x${string}`;
const admin = (process.env.ADMIN ?? owner) as `0x${string}`;

const token = process.env.TOKEN
  ? await viem.getContractAt("TestYutori", process.env.TOKEN as `0x${string}`)
  : await viem.deployContract("TestYutori", []);
const vault = await viem.deployContract("YutoriVault", [token.address, owner]);
const fuel = await viem.deployContract("YutoriFuel", [token.address, vault.address, owner]);
const flywheel = await viem.deployContract("YutoriFlywheel", [token.address, vault.address, owner]);
const stream = await viem.deployContract("YutoriRewardStream", [vault.address, admin]);
await vault.write.setEngine([engine]);
await fuel.write.setEngine([engine]);
// Two-step hand-over: the admin wallet calls acceptOwnership on each (the admin page does it).
if (admin.toLowerCase() !== owner.toLowerCase()) {
  await vault.write.transferOwnership([admin]);
  await fuel.write.transferOwnership([admin]);
  await flywheel.write.transferOwnership([admin]);
}

const out = {
  chainId,
  deployedAt: new Date().toISOString(),
  owner,
  engine,
  token: token.address,
  testToken: !process.env.TOKEN,
  vault: vault.address,
  fuel: fuel.address,
  flywheel: flywheel.address,
  stream: stream.address,
  admin,
  rewardsOwner: admin,
};
await mkdir("deployments", { recursive: true });
await writeFile(`deployments/${chainId}.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
