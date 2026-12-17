// Checks the engine's /admin API against a running local engine.
//   ENGINE_ADMIN=<address of KEY below> … npx tsx src/engine/main.ts      (terminal 1)
//   npx tsx scripts/admin-check.ts
// KEY is Hardhat's public test account #1; it holds nothing anywhere else.

import { privateKeyToAccount } from "viem/accounts";
import { requestText } from "../src/engine/auth.js";

const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const STRANGER = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const base = process.env.ENGINE_URL ?? "http://localhost:4100";
const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = "") => results.push([name, ok, detail]);

async function login(key: `0x${string}`) {
  const acct = privateKeyToAccount(key);
  const nonce = Date.now();
  const signature = await acct.signMessage({ message: requestText("admin.login", acct.address, {}, nonce) });
  const res = await fetch(`${base}/admin/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: acct.address, payload: {}, nonce, signature }) });
  return { status: res.status, body: (await res.json()) as { data?: { token: string }; error?: string } };
}
const call = async (token: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { data?: any; error?: string } };
};

const stranger = await login(STRANGER);
check("another wallet cannot sign in", stranger.status === 403, stranger.body.error);
const noSession = await call("nope", "/admin/state");
check("no session, no state", noSession.status === 401, noSession.body.error);

const me = await login(KEY);
const token = me.body.data?.token ?? "";
check("admin wallet signs in", me.status === 200 && token.length === 64);
const s = await call(token, "/admin/state");
check("state has stats, chain and owners", s.status === 200 && typeof s.body.data?.stats?.volumeUsd === "number" && !!s.body.data?.chain?.owners, `chain: ${s.body.data?.chain?.symbol ?? s.body.data?.chain?.error ?? "off"}, gas ${s.body.data?.chain?.operator?.gasHype}`);
const p1 = await call(token, "/admin/pause", { paused: true });
const paused = (await call(token, "/admin/state")).body.data?.paused;
const p2 = await call(token, "/admin/pause", { paused: false });
check("pause and resume", p1.body.data?.paused === true && paused === true && p2.body.data?.paused === false);
const d = await call(token, "/admin/drip", {});
check("stream now answers", d.status === 200 || d.status === 400, JSON.stringify(d.body).slice(0, 120));
const al = await call(token, "/admin/allow", { address: "0x000000000000000000000000000000000000dEaD", allow: true });
check("allowlist edit answers", al.status === 200 || al.status === 400, al.body.error ?? `${al.body.data?.allowlist?.length} allowed`);

for (const [name, ok, detail] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
process.exit(results.every((r) => r[1]) ? 0 : 1);
