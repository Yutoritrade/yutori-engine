// Read-only check of the live $YTR deployment on Elysium: token, pool price, wiring and owners.
// Calls run one by one with a pause so the public RPC's rate limit is not hit.
// Usage: ENGINE_URL=https://<your engine> npx tsx scripts/mainnet-token-check.ts
import { createPublicClient, http, parseAbi, formatEther } from "viem";

const RPC = "https://rpc.elysium.kinetiq.xyz";
const ENGINE = process.env.ENGINE_URL;
if (!ENGINE) throw new Error("set ENGINE_URL to the engine whose token settings to check");
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";

const client = createPublicClient({ transport: http(RPC, { retryCount: 5, retryDelay: 1500 }) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const abi = parseAbi([
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function totalSupply() view returns (uint256)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function engine() view returns (address)",
  "function token() view returns (address)",
  "function vault() view returns (address)",
  "function coverCapBps() view returns (uint256)",
  "function burnBps() view returns (uint256)",
  "function duration() view returns (uint256)",
  "function reserve() view returns (uint256)",
]);

let ok = 0;
let bad = 0;
const check = (label: string, pass: boolean, detail: unknown) => {
  pass ? ok++ : bad++;
  console.log(`${pass ? "ok  " : "FAIL"} ${label}: ${String(detail)}`);
};
const read = async (address: `0x${string}`, functionName: string) => {
  await sleep(400);
  return client.readContract({ address, abi, functionName: functionName as never }) as Promise<unknown>;
};

const health = (await (await fetch(`${ENGINE}/health`)).json()) as {
  data: { token: { addresses: { token: `0x${string}`; vault: `0x${string}`; fuel: `0x${string}`; flywheel: `0x${string}`; stream: `0x${string}` }; operator: string; priceUsd: number } };
};
const t = health.data.token;
const a = t.addresses;
const operator = t.operator.toLowerCase();
console.log("engine token settings:", JSON.stringify(a));

check("symbol", (await read(a.token, "symbol")) === "YTR", await read(a.token, "symbol"));
check("supply", true, formatEther((await read(a.token, "totalSupply")) as bigint));
check("price from pool", t.priceUsd > 0, `$${t.priceUsd}`);

// Every contract should answer to one owner.
const owners = new Set<string>();
for (const [name, addr] of [["vault", a.vault], ["fuel", a.fuel], ["flywheel", a.flywheel], ["stream", a.stream]] as const) {
  await sleep(400);
  const code = await client.getCode({ address: addr });
  check(`${name} has code`, !!code && code.length > 2, `${addr} (${code ? (code.length - 2) / 2 : 0} bytes)`);
  const owner = String(await read(addr, "owner")).toLowerCase();
  owners.add(owner);
  check(`${name} owner`, true, owner);
  const pending = String(await read(addr, "pendingOwner")).toLowerCase();
  check(`${name} no pending owner`, /^0x0{40}$/.test(pending), pending);
}

check("one owner for all four", owners.size === 1, [...owners].join(", "));
check("vault.token = YTR", String(await read(a.vault, "token")).toLowerCase() === a.token.toLowerCase(), await read(a.vault, "token"));
check("fuel.token = YTR", String(await read(a.fuel, "token")).toLowerCase() === a.token.toLowerCase(), await read(a.fuel, "token"));
check("vault.engine = engine wallet", String(await read(a.vault, "engine")).toLowerCase() === operator, await read(a.vault, "engine"));
check("fuel.engine = engine wallet", String(await read(a.fuel, "engine")).toLowerCase() === operator, await read(a.fuel, "engine"));
check("stream.vault = vault", String(await read(a.stream, "vault")).toLowerCase() === a.vault.toLowerCase(), await read(a.stream, "vault"));
check("vault cover cap", true, `${await read(a.vault, "coverCapBps")} bps`);
check("flywheel burn", true, `${await read(a.flywheel, "burnBps")} bps`);
check("stream period", true, `${Number(await read(a.stream, "duration")) / 86400} days`);
check("reserve", true, `${formatEther((await read(a.stream, "reserve")) as bigint)} HYPE`);

await sleep(400);
const gas = await client.getBalance({ address: operator as `0x${string}` });
check("engine wallet gas", gas > 10n ** 16n, `${formatEther(gas)} HYPE`);
await sleep(400);
const mc = await client.getCode({ address: MULTICALL3 });
console.log(`info multicall3 on Elysium: ${mc && mc.length > 2 ? "yes" : "no"}`);

console.log(`\n${ok} ok, ${bad} failed`);
process.exit(bad ? 1 : 0);
