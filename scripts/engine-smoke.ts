// End-to-end check of the engine in paper mode, on live Hyperliquid prices:
// a throwaway wallet asks for an agent, opens a synthetic call through the
// HTTP API, the runner manages it for a few ticks, then it is closed.
// Also checks that a forged signature and a replayed nonce are refused.
//
//   npm run engine:smoke

import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { keccak256, toHex } from "viem";
import { Anchorer } from "../src/engine/anchor.js";
import { requestText } from "../src/engine/auth.js";
import { PaperExchange } from "../src/engine/exchange.js";
import { Runner } from "../src/engine/runner.js";
import { startServer } from "../src/engine/server.js";
import { Store } from "../src/engine/store.js";

const PORT = 4199;
const DATA = "data/engine-smoke.json";
const base = `http://localhost:${PORT}`;

await rm(DATA, { force: true });
const store = new Store(DATA, randomBytes(32));
const exchange = new PaperExchange();
const PAUSE = "data/PAUSE-smoke";
const CLOSE_ALL = "data/CLOSE-ALL-smoke";
await rm(PAUSE, { force: true });
await rm(CLOSE_ALL, { force: true });
const runner = new Runner(exchange, store, { tickMs: 1500, log: () => {}, closeAllFile: CLOSE_ALL, anchorer: new Anchorer(undefined, "testnet") });
const limits = {
  coins: new Set(["HYPE", "BTC", "NVDA"]),
  minBudget: 10,
  maxBudget: 500,
  maxDays: 30,
  maxOpenPerUser: 5,
  allowedUsers: null as Set<string> | null,
  pauseFile: PAUSE,
};
const server = startServer({
  port: PORT,
  origin: "*",
  store,
  runner,
  exchange,
  limits,
});
runner.start();

const me = privateKeyToAccount(generatePrivateKey());
const someoneElse = privateKeyToAccount(generatePrivateKey());
let lastNonce = 0;
const nextNonce = () => (lastNonce = Math.max(Date.now(), lastNonce + 1));

async function call(path: string, action: string, payload: unknown, signer = me, nonce = nextNonce()) {
  const signature = await signer.signMessage({ message: requestText(action, me.address, payload, nonce) });
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user: me.address, payload, nonce, signature }),
  });
  return { status: res.status, body: (await res.json()) as { data?: any; error?: string } };
}

const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = "") => results.push([name, ok, detail]);

try {
  const agent = await call("/agent", "agent", {});
  check("agent created", agent.status === 200 && /^0x[0-9a-fA-F]{40}$/.test(agent.body.data?.agent), agent.body.data?.agent);
  check("no private key in the response", !JSON.stringify(agent.body).includes("sealed") && !/0x[0-9a-f]{64}/i.test(JSON.stringify(agent.body)));

  const forged = await call("/positions", "open", { coin: "HYPE", side: "call", moneyness: 1, days: 1, budget: 50 }, someoneElse);
  check("forged signature refused", forged.status === 401, forged.body.error);

  const tooBig = await call("/positions", "open", { coin: "HYPE", side: "call", moneyness: 1, days: 1, budget: 5000 });
  check("over-limit budget refused", tooBig.status === 400, tooBig.body.error);

  const payload = { coin: "HYPE", side: "call", moneyness: 1, days: 1, budget: 50 };
  const nonce = nextNonce();
  const opened = await call("/positions", "open", payload, me, nonce);
  const pos = opened.body.data;
  check("position opened", opened.status === 200 && pos?.status === "open", `${pos?.units?.toFixed(3)} units, vol ${(pos?.vol * 100).toFixed(1)}% (${pos?.volSource}), held ${pos?.held?.toFixed(3)}`);
  const replay = await call("/positions", "open", payload, me, nonce);
  check("replayed nonce refused", replay.status === 401, replay.body.error);
  const sameCoin = await call("/positions", "open", { ...payload, side: "put" });
  check("second position in the same coin refused", sameCoin.status === 400, sameCoin.body.error);

  await new Promise((r) => setTimeout(r, 9000));
  const listed = (await (await fetch(`${base}/positions?user=${me.address}`)).json()) as { data: { positions: any[] } };
  const live = listed.data.positions.find((p) => p.id === pos.id);
  check("runner kept managing it", live && live.log.length >= 2, `${live?.log.length} log lines, pnl $${live?.pnl?.toFixed(2)}, mark ${live?.lastMark}`);

  // Stocks on the XYZ dex, with isolated margin and a leverage cap.
  const tooLevered = await call("/positions", "open", { symbol: "NVDA", side: "call", moneyness: 1, days: 2, budget: 20, margin: "isolated", leverage: 15 });
  check("leverage above the market's max refused", tooLevered.status === 400, tooLevered.body.error);
  const nvda = await call("/positions", "open", { symbol: "NVDA", side: "call", moneyness: 1, days: 2, budget: 20, margin: "isolated", leverage: 3 });
  check("NVDA option on XYZ opened", nvda.status === 200 && nvda.body.data?.coin === "xyz:NVDA" && nvda.body.data?.margin === "isolated", `${nvda.body.error ?? ""}${nvda.body.data ? `${nvda.body.data.symbol} ${nvda.body.data.margin} ${nvda.body.data.leverage}× vol ${(nvda.body.data.vol * 100).toFixed(1)}% (${nvda.body.data.volSource}), held ${nvda.body.data.held.toFixed(3)}` : ""}`);

  // Private mode: an address off the allowlist is turned away.
  limits.allowedUsers = new Set([someoneElse.address.toLowerCase()]);
  const outsider = await call("/agent", "agent", {});
  check("allowlist keeps others out", outsider.status === 403, outsider.body.error);
  limits.allowedUsers = null;

  // Pause: no new positions while the file exists.
  await writeFile(PAUSE, "");
  const paused = await call("/positions", "open", { coin: "BTC", side: "put", moneyness: 1, days: 1, budget: 20 });
  check("pause refuses new positions", paused.status === 503, paused.body.error);
  await rm(PAUSE, { force: true });

  // Close-all: a second position, then the file, then everything is shut on the next tick.
  const second = await call("/positions", "open", { coin: "BTC", side: "put", moneyness: 1, days: 1, budget: 20 });
  check("second position opened", second.status === 200, second.body.error ?? second.body.data?.coin);
  await writeFile(CLOSE_ALL, "");
  await new Promise((r) => setTimeout(r, 4000));
  const after = (await (await fetch(`${base}/positions?user=${me.address}`)).json()) as { data: { positions: any[] } };
  const stillOpen = after.data.positions.filter((p) => p.status === "open").length;
  check("close-all shut every position", stillOpen === 0, `${stillOpen} still open`);

  const closed = { body: { data: after.data.positions.find((p) => p.id === pos.id) } };
  check("closed on request", closed.body.data?.status === "closed" && closed.body.data?.held === 0, `result $${closed.body.data?.pnl?.toFixed(2)}, fees $${closed.body.data?.fees?.toFixed(3)}`);
  check("loss within budget", closed.body.data?.pnl > -50);

  // A close sends a batch on the next tick; it is kept dry here (no anchor key).
  await new Promise((r) => setTimeout(r, 3500));
  const withAnchors = (await (await fetch(`${base}/positions?user=${me.address}`)).json()) as { data: { positions: any[] } };
  const anchors = withAnchors.data.positions.find((p) => p.id === pos.id)?.anchors ?? [];
  check("decisions batched for Elysium", anchors.length > 0 && anchors[0].status === "dry", `${anchors.length} batch(es), ${anchors[0]?.hash?.slice(0, 18)}…`);
  if (anchors[0]) {
    const raw = await (await fetch(`${base}/anchors/${anchors[0].hash}`)).text();
    check("published batch re-hashes to the anchor", keccak256(toHex(raw)) === anchors[0].hash, `${JSON.parse(raw).entries.length} entries`);
  }
} finally {
  runner.stop();
  server.close();
}

for (const [name, ok, detail] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
if (results.some(([, ok]) => !ok)) process.exitCode = 1;
