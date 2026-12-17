// The on-chain core on a local chain, against the small HyperCore used by the tests (placed at the
// real precompile and CoreWriter addresses), for end-to-end runs. Writes deployments/book-<chainId>.json.
//
//   npx hardhat node                                              (terminal 1)
//   npx hardhat run scripts/local-book.ts --network localhost

import { mkdir, writeFile } from "node:fs/promises";
import { network } from "hardhat";

const { viem, networkHelpers } = await network.create();
const pub = await viem.getPublicClient();
const [owner] = await viem.getWalletClients();

const CORE = "0x000000000000000000000000000000000000c0DE";
const PRECOMPILES = ["0x000000000000000000000000000000000000080a", "0x0000000000000000000000000000000000000801", "0x0000000000000000000000000000000000000806", "0x0000000000000000000000000000000000000807", "0x000000000000000000000000000000000000080F", "0x0000000000000000000000000000000000000813", "0x0000000000000000000000000000000000000810"] as const;
const WRITER = "0x3333333333333333333333333333333333333333";

async function place(name: string, at: string) {
  const c = await viem.deployContract(name as never, []);
  await networkHelpers.setCode(at, (await pub.getCode({ address: c.address }))!);
}
await place("MockHyperCore", CORE);
for (const a of PRECOMPILES) await place("PrecompileStub", a);
await place("CoreWriterStub", WRITER);

const core = await viem.getContractAt("MockHyperCore", CORE);
const BTC = { orderAsset: 3, readId: 3, dex: 0, szDecimals: 5, maxLeverage: 40, maxSizeX: 25, coverable: true, live: true };
await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, BTC.maxLeverage, false]);
await core.write.setPx([BTC.readId, 600_000n, 600_000n]); // $60,000

const ops = await viem.deployContract("BookOps", []);
const book = await viem.deployContract("YutoriBook", [owner.account.address, owner.account.address], { libraries: { BookOps: ops.address } });
await book.write.setMarket([0n, BTC]);
const pricing = await viem.deployContract("FixedVolPricing", [6n * 10n ** 17n]);
const hedge = await viem.deployContract("HedgeV1", []);
await book.write.setModule([pricing.address, 1, true, 10n ** 12n]);
await book.write.setModule([hedge.address, 2, true, 10n ** 12n]);

const chainId = await pub.getChainId();
const out = { chainId, book: book.address, ops: ops.address, pricing: pricing.address, hedge: hedge.address, core: CORE, btc: BTC };
await mkdir("deployments", { recursive: true });
await writeFile(`deployments/book-${chainId}.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
