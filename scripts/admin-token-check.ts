// The admin page's token flow, end to end on a local chain, without a browser:
// check a token, deploy yutori's contracts from the admin wallet with the same
// bytecode the page ships, switch the engine to them, change the price, turn off.
//
//   cd contracts && npx hardhat node                                       (terminal 1)
//   ENGINE_ADMIN=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 YUTORI_CHAIN_ID=31337 \
//     ENGINE_PORT=4100 npx tsx src/engine/main.ts                           (terminal 2)
//   npx tsx scripts/admin-token-check.ts
//
// Keys are Hardhat's public test accounts; they hold nothing anywhere else.

import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseEther, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { requestText } from "../src/engine/auth.js";

const ADMIN_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // account #1
const FUNDER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // account #0
const RPC = "http://127.0.0.1:8545";
const base = process.env.ENGINE_URL ?? "http://localhost:4100";
const chain = defineChain({ id: 31337, name: "local", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const admin = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(ADMIN_KEY) });
const funder = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(FUNDER_KEY) });
const C = JSON.parse(readFileSync("web/src/lib/yutori-contracts.json", "utf8")) as Record<string, { abi: Abi; bytecode: Hex }>;
const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = "") => results.push([name, ok, detail]);

// a burnable test token (the mock has burn + faucet)
const mock = JSON.parse(readFileSync("contracts/artifacts/contracts/mocks/TestYutori.sol/TestYutori.json", "utf8")) as { abi: Abi; bytecode: Hex };

const nonce = Date.now();
const sig = await admin.account.signMessage({ message: requestText("admin.login", admin.account.address, {}, nonce) });
const login = (await (await fetch(`${base}/admin/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: admin.account.address, payload: {}, nonce, signature: sig }) })).json()) as { data?: { token: string } };
const auth = { "content-type": "application/json", authorization: `Bearer ${login.data?.token}` };
const api = async (path: string, body?: unknown) => {
  const r = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as { data?: any; error?: string } };
};

try {
  const setup = await api("/admin/token");
  check("token setup answers with the engine wallet", setup.status === 200 && /^0x[0-9a-fA-F]{40}$/.test(setup.body.data?.operator ?? ""), `operator ${setup.body.data?.operator}, chain ${setup.body.data?.chainId}`);
  const operator = setup.body.data.operator as `0x${string}`;
  await pub.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: operator, value: parseEther("1") }) });

  const deploy = async (abi: Abi, bytecode: Hex, args: unknown[]) => {
    const hash = await admin.deployContract({ abi, bytecode, args: args as never });
    const r = await pub.waitForTransactionReceipt({ hash });
    return r.contractAddress!;
  };
  const token = await deploy(mock.abi, mock.bytecode, []);

  const bad = await api("/admin/token/check", { address: operator });
  check("an address with no contract is refused", bad.body.data?.ok === false, bad.body.data?.problems?.[0]);
  const good = await api("/admin/token/check", { address: token });
  check("a burnable ERC-20 passes the check", good.body.data?.ok === true, `${good.body.data?.symbol}, ${good.body.data?.decimals} decimals`);

  const me = admin.account.address;
  const vault = await deploy(C.YutoriVault!.abi, C.YutoriVault!.bytecode, [token, me]);
  const fuel = await deploy(C.YutoriFuel!.abi, C.YutoriFuel!.bytecode, [token, vault, me]);
  const flywheel = await deploy(C.YutoriFlywheel!.abi, C.YutoriFlywheel!.bytecode, [token, vault, me]);
  const stream = await deploy(C.YutoriRewardStream!.abi, C.YutoriRewardStream!.bytecode, [vault, me]);

  const wrong = await api("/admin/token/set", { token, vault: fuel, fuel, flywheel, stream, priceUsd: 0.5 });
  check("mismatched contracts are refused", wrong.status === 400, wrong.body.error);

  const SET = parseAbi(["function setEngine(address)"]);
  for (const a of [vault, fuel]) await pub.waitForTransactionReceipt({ hash: await admin.writeContract({ address: a, abi: SET, functionName: "setEngine", args: [operator] }) });
  const set = await api("/admin/token/set", { token, vault, fuel, flywheel, stream, priceUsd: 0.5 });
  check("the engine switches to the new contracts", set.status === 200 && set.body.data?.engineOk === true, set.body.error ?? `$${set.body.data?.symbol}`);

  const health = (await (await fetch(`${base}/health`)).json()) as { data?: { token?: { addresses?: { vault?: string }; priceUsd?: number } } };
  check("the site sees the token at once", health.data?.token?.addresses?.vault?.toLowerCase() === vault.toLowerCase(), `price $${health.data?.token?.priceUsd}`);
  const t = (await (await fetch(`${base}/treasury`)).json()) as { data?: { chain?: { symbol?: string; error?: string } } };
  check("treasury reads the new contracts", t.data?.chain?.symbol === "tYUTORI", t.data?.chain?.error ?? t.data?.chain?.symbol);

  const p = await api("/admin/token/price", { priceUsd: 2 });
  const h2 = (await (await fetch(`${base}/health`)).json()) as { data?: { token?: { priceUsd?: number } } };
  check("price change applies without a restart", p.status === 200 && h2.data?.token?.priceUsd === 2);

  if (process.env.KEEP) throw new Error("KEEP set: token left on");
  const off = await api("/admin/token/clear", {});
  const h3 = (await (await fetch(`${base}/health`)).json()) as { data?: { token?: unknown } };
  check("turning the token off unhooks it", off.status === 200 && h3.data?.token === null);
} catch (e) {
  check("no unexpected error", false, (e as Error).message.split("\n")[0]!);
}

for (const [name, ok, detail] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
process.exit(results.every((r) => r[1]) ? 0 : 1);
