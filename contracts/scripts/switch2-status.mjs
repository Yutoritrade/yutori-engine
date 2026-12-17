// Read-only: where the pool switch (deploy-switch2) stands on Elysium. Sends nothing.
//   node scripts/switch2-status.mjs
import { readFileSync } from "node:fs";
import { createPublicClient, http, parseAbi, decodeFunctionData } from "viem";

const d = JSON.parse(readFileSync(new URL("../deployments/99901-switch2.json", import.meta.url), "utf8"));
const pub = createPublicClient({ transport: http(process.env.ELYSIUM_RPC ?? "https://rpc.elysium.kinetiq.xyz") });
const tl = parseAbi([
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt)",
  "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt)",
  "function hashOperationBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) view returns (bytes32)",
  "function hashOperation(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt) view returns (bytes32)",
  "function getTimestamp(bytes32 id) view returns (uint256)",
]);
const own = parseAbi(["function owner() view returns (address)", "function pendingOwner() view returns (address)"]);
const now = Number((await pub.getBlock()).timestamp);
console.log("chain time", new Date(now * 1000).toISOString());

for (const t of d.afterDelay.slice(0, 2)) {
  const { functionName, args } = decodeFunctionData({ abi: tl, data: t.data });
  const id = functionName === "executeBatch"
    ? await pub.readContract({ address: t.to, abi: tl, functionName: "hashOperationBatch", args })
    : await pub.readContract({ address: t.to, abi: tl, functionName: "hashOperation", args });
  const ts = Number(await pub.readContract({ address: t.to, abi: tl, functionName: "getTimestamp", args: [id] }));
  const state = ts === 0 ? "not scheduled" : ts === 1 ? "DONE" : ts <= now ? "READY to run" : `ready at ${new Date(ts * 1000).toISOString()}`;
  console.log(`${t.what}: ${state}`);
}
for (const [name, a] of [["vault", d.kept.vault], ["flywheel", d.kept.flywheel], ["fuel", d.fuel]]) {
  const o = await pub.readContract({ address: a, abi: own, functionName: "owner" });
  const p = await pub.readContract({ address: a, abi: own, functionName: "pendingOwner" }).catch(() => "n/a");
  console.log(`${name}: owner ${o}  pending ${p}`);
}
console.log("target owner", d.ownerContract);
