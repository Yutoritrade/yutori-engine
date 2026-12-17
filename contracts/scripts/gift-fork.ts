// YutoriGift against the live book on a HyperEVM fork: a giver makes a gift, the box owns a real
// account on the book, the link's key gives it to a friend, and a stranger sends the claim (as the
// engine does). HyperCore itself (funding, orders) does not run on a fork: the open and the
// withdrawal are only simulated, and what they answer is printed.
//   npx hardhat run scripts/gift-fork.ts
import { network } from "hardhat";
import { encodeAbiParameters, hashMessage, keccak256, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const BOOK = "0xd496f1b14364eb1e18647ea32d553a9a7d546f7a";
const SPOT = 4294967295;
const conn = await network.create("hyperEvmFork");
const { viem } = conn;
const pub = await viem.getPublicClient();
const [giver, friend, relayer] = await viem.getWalletClients();
const bookAbi = parseAbi(["function accountOwner(address) view returns (address)", "function liveOption(address) view returns (uint256)"]);

const factory = await viem.deployContract("GiftFactory", [BOOK]);
const linkKey = privateKeyToAccount(generatePrivateKey());
const f = await viem.getContractAt("GiftFactory", factory.address, { client: { wallet: giver } });
const hash = await f.write.create([linkKey.address]);
const r = await pub.waitForTransactionReceipt({ hash });
const [boxAddr] = await factory.read.giftsBy([giver.account.address]);
const box = await viem.getContractAt("GiftBox", boxAddr!, { client: { wallet: relayer } });
const account = await box.read.account();
const owner = await pub.readContract({ address: BOOK, abi: bookAbi, functionName: "accountOwner", args: [account] });
console.log(`create: ${r.gasUsed} gas; box ${boxAddr}; account ${account}; book says owner ${owner} (${owner.toLowerCase() === boxAddr!.toLowerCase() ? "the box: ok" : "WRONG"})`);

// The site's digest must be the box's.
const chainId = BigInt(await pub.getChainId());
const site = hashMessage({ raw: keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }], ["yutori gift", chainId, boxAddr!, friend.account.address])) });
console.log(`claim digest matches the site's: ${site === (await box.read.claimDigest([friend.account.address]))}`);

const sig = await linkKey.sign({ hash: site });
const ch = await box.write.claim([friend.account.address, sig]);
const cr = await pub.waitForTransactionReceipt({ hash: ch });
console.log(`claim sent by a stranger: ${cr.status}, ${cr.gasUsed} gas; holder ${await box.read.holder()} (${(await box.read.holder()).toLowerCase() === friend.account.address.toLowerCase() ? "the friend: ok" : "WRONG"})`);
console.log(`giftsTo(friend): ${(await factory.read.giftsTo([friend.account.address])).length}`);

// A withdrawal on the real book from an empty account, simulated as a stranger (the engine).
try {
  await pub.simulateContract({ address: boxAddr!, abi: parseAbi(["function withdraw(uint32 dex, uint256 amount)"]), functionName: "withdraw", args: [SPOT, 1_000_000n], account: relayer.account.address });
  console.log("withdraw $1 simulates: ok (HyperCore would drop it, the account holds nothing)");
} catch (e) {
  console.log(`withdraw $1 simulation: ${(e as Error).message.split("\n")[0]}`);
}
