import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { requestText } from "../src/engine/auth.js";
import { PaperExchange } from "../src/engine/exchange.js";
import { newPosition } from "../src/engine/position.js";
import { Runner } from "../src/engine/runner.js";
import { quarterlies } from "../src/engine/quarterly.js";
import { startServer } from "../src/engine/server.js";
import { referrals } from "../src/engine/referrals.js";
import { Store } from "../src/engine/store.js";
import { MARKETS } from "../src/engine/symbols.js";

const store = new Store(join(tmpdir(), `yutori-server-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
const exchange = new PaperExchange();
const runner = new Runner(exchange, store, { tickMs: 60_000, log: () => {} });
const server = startServer({
  port: 0,
  origin: "*",
  store,
  runner,
  exchange,
  limits: {
    coins: new Set(MARKETS.map((m) => m.symbol)),
    minBudget: 10,
    maxBudget: 100,
    maxDays: 30,
    maxQuarterDays: 120,
    maxOpenPerUser: 2,
    allowedUsers: null,
    pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`),
  },
});
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => server.close());

describe("engine API guards", () => {
  it("Telegram reach: the numbers only behind the admin login; an open without Telegram's signature is refused", async () => {
    const opened: string[] = [];
    const srv = startServer({
      port: 0,
      origin: "*",
      store,
      runner,
      exchange,
      admin: "0x00000000000000000000000000000000000000ad",
      tgStats: { open: (d) => (opened.push(d), d === "good"), report: () => ({ botStarts: 7 }) },
      limits: { coins: new Set(["BTC"]), minBudget: 1, maxBudget: 10, maxDays: 30, maxQuarterDays: 0, maxOpenPerUser: 1, allowedUsers: null, pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`) },
    });
    try {
      await new Promise((r) => srv.once("listening", r));
      const b = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const stats = await fetch(`${b}/admin/tg-stats`);
      expect(stats.status).toBe(401);
      expect(JSON.stringify(await stats.json())).not.toContain("7");
      expect((await fetch(`${b}/admin/tg-stats`, { headers: { authorization: "Bearer made-up" } })).status).toBe(401);
      expect((await fetch(`${b}/tg/open`, { method: "POST", body: JSON.stringify({ initData: "bad" }) })).status).toBe(400);
      expect((await fetch(`${b}/tg/open`, { method: "POST", body: JSON.stringify({ initData: "good" }) })).status).toBe(200);
      expect(opened).toEqual(["bad", "good"]);
    } finally {
      srv.close();
    }
  });

  it("referrals: code and binding only by the wallet that signed, status public, admin behind the login", async () => {
    const ref = referrals({
      file: join(tmpdir(), `yutori-ref-${randomBytes(4).toString("hex")}.json`),
      books: [],
      chain: { latest: async () => 1n, fees: async () => [] },
      pool: { claimed: async () => 0n, state: async () => { throw new Error("no pool"); }, identity: async () => { throw new Error("no pool"); } },
      chainId: 99901,
      hypeUsd: async () => 25,
      sign: async () => "0x",
      operator: () => null,
    });
    const st = new Store(join(tmpdir(), `yutori-ref-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    const srv = startServer({
      port: 0,
      origin: "*",
      store: st,
      runner,
      exchange,
      admin: "0x00000000000000000000000000000000000000ad",
      referrals: ref,
      limits: { coins: new Set(["BTC"]), minBudget: 1, maxBudget: 10, maxDays: 30, maxQuarterDays: 0, maxOpenPerUser: 1, allowedUsers: null, pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`) },
    });
    try {
      await new Promise((r) => srv.once("listening", r));
      const b = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const dev = privateKeyToAccount(generatePrivateKey()); // throwaway test keys
      const trader = privateKeyToAccount(generatePrivateKey());
      let n = Date.now();
      const post = async (w: typeof dev, path: string, action: string, payload: unknown, as = w.address) => {
        const nonce = ++n;
        const signature = await w.signMessage({ message: requestText(action, w.address, payload, nonce) });
        return fetch(`${b}${path}`, { method: "POST", body: JSON.stringify({ user: as, payload, nonce, signature }) });
      };
      const made = await post(dev, "/ref/create", "ref.create", { code: "devbot" });
      expect(made.status).toBe(200);
      expect(((await made.json()) as { data: { code: string } }).data.code).toBe("devbot");
      // a signature for another action, or another wallet's: refused
      expect((await post(trader, "/ref/bind", "ref.create", { code: "devbot" })).status).toBe(401);
      expect((await post(trader, "/ref/bind", "ref.bind", { code: "devbot" }, dev.address)).status).toBe(401);
      expect((await post(dev, "/ref/bind", "ref.bind", { code: "devbot" })).status).toBe(400); // own code
      expect((await post(trader, "/ref/bind", "ref.bind", { code: "nope" })).status).toBe(404);
      expect((await post(trader, "/ref/bind", "ref.bind", { code: "devbot" })).status).toBe(200);
      const s = (await (await fetch(`${b}/ref/status?user=${trader.address}`)).json()) as { data: { referredBy: string } };
      expect(s.data.referredBy).toBe("devbot");
      const d = (await (await fetch(`${b}/ref/status?user=${dev.address}`)).json()) as { data: { code: string; joined: number } };
      expect(d.data).toMatchObject({ code: "devbot", joined: 1 });
      expect((await fetch(`${b}/ref/voucher`, { method: "POST", body: JSON.stringify({ user: dev.address }) })).status).toBe(404); // no pool yet
      expect((await fetch(`${b}/admin/referrals`)).status).toBe(401);
      expect((await fetch(`${b}/admin/referrals/share`, { method: "POST", body: JSON.stringify({ bps: 5000 }) })).status).toBe(401);
      expect(ref.shareBps).toBe(5000);
    } finally {
      srv.close();
    }
  });

  it("admin: backup and token changes need a fresh wallet signature on top of the session; failed sign-ins lock the IP", async () => {
    const adm = privateKeyToAccount(generatePrivateKey()); // throwaway test key
    const st = new Store(join(tmpdir(), `yutori-adm-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    const srv = startServer({
      port: 0,
      origin: "*",
      store: st,
      runner,
      exchange,
      admin: adm.address,
      limits: { coins: new Set(["BTC"]), minBudget: 1, maxBudget: 10, maxDays: 30, maxQuarterDays: 0, maxOpenPerUser: 1, allowedUsers: null, pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`) },
    });
    try {
      await new Promise((r) => srv.once("listening", r));
      const b = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      let n = Date.now();
      const nonce0 = ++n;
      const login = await fetch(`${b}/admin/login`, { method: "POST", body: JSON.stringify({ user: adm.address, payload: {}, nonce: nonce0, signature: await adm.signMessage({ message: requestText("admin.login", adm.address, {}, nonce0) }) }) });
      expect(login.status).toBe(200);
      const { token } = ((await login.json()) as { data: { token: string } }).data;
      const sig = async (path: string, payload: unknown, nonce = ++n) =>
        Buffer.from(JSON.stringify({ nonce, signature: await adm.signMessage({ message: requestText("admin" + path, adm.address, payload, nonce) }) })).toString("base64");
      const auth = { authorization: `Bearer ${token}` };
      // the session alone: refused
      expect((await fetch(`${b}/admin/backup`, { headers: auth })).status).toBe(401);
      // signed for another action, or reused: refused
      expect((await fetch(`${b}/admin/backup`, { headers: { ...auth, "x-yutori-sig": await sig("/admin/token/clear", {}) } })).status).toBe(401);
      const good = await sig("/admin/backup", {});
      expect((await fetch(`${b}/admin/backup`, { headers: { ...auth, "x-yutori-sig": good } })).status).toBe(200);
      expect((await fetch(`${b}/admin/backup`, { headers: { ...auth, "x-yutori-sig": good } })).status).toBe(401);
      // a signature over another body than the one sent: refused
      const body = { token: "0x0000000000000000000000000000000000000001" };
      const other = await sig("/admin/token/set", { token: "0x0000000000000000000000000000000000000002" });
      expect((await fetch(`${b}/admin/token/set`, { method: "POST", headers: { ...auth, "x-yutori-sig": other }, body: JSON.stringify(body) })).status).toBe(401);
      // the plain session still runs the everyday controls
      expect((await fetch(`${b}/admin/alerts`, { headers: auth })).status).toBe(200);
      // ten bad tokens from one IP, and even the good one waits
      for (let i = 0; i < 10; i++) await fetch(`${b}/admin/alerts`, { headers: { authorization: "Bearer made-up" } });
      expect((await fetch(`${b}/admin/alerts`, { headers: auth })).status).toBe(429);
    } finally {
      srv.close();
    }
  });

  it("gives a Telegram alerts link only for the wallet that signed, and no Telegram means 404", async () => {
    const codes: string[] = [];
    const st = new Store(join(tmpdir(), `yutori-tg-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    const srv = startServer({
      port: 0,
      origin: "*",
      store: st,
      runner,
      exchange,
      tgAlerts: { code: (w) => (codes.push(w), "code1234"), bot: "Yutoritradebot" },
      limits: { coins: new Set(["BTC"]), minBudget: 1, maxBudget: 10, maxDays: 30, maxQuarterDays: 0, maxOpenPerUser: 1, allowedUsers: null, pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`) },
    });
    try {
      await new Promise((r) => srv.once("listening", r));
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/tg/link`;
      const w = privateKeyToAccount(generatePrivateKey()); // throwaway test key
      const nonce = Date.now();
      const signature = await w.signMessage({ message: requestText("tg.link", w.address, {}, nonce) });
      const ok = await fetch(url, { method: "POST", body: JSON.stringify({ user: w.address, payload: {}, nonce, signature }) });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { data: { url: string } }).data.url).toBe("https://t.me/Yutoritradebot?start=code1234");
      expect(codes).toEqual([w.address]);
      // the same signature again, or one for another wallet: refused
      const again = await fetch(url, { method: "POST", body: JSON.stringify({ user: w.address, payload: {}, nonce, signature }) });
      expect(again.status).toBe(401);
      const other = privateKeyToAccount(generatePrivateKey()).address;
      const forged = await fetch(url, { method: "POST", body: JSON.stringify({ user: other, payload: {}, nonce: nonce + 1, signature }) });
      expect(forged.status).toBe(401);
      expect(codes).toHaveLength(1);
      expect((await fetch(`${base()}/tg/link`, { method: "POST", body: "{}" })).status).toBe(404);
    } finally {
      srv.close();
    }
  });

  it("lets one open per wallet run at a time", async () => {
    const wallet = privateKeyToAccount(generatePrivateKey()); // throwaway test key
    const body = async (nonce: number) => {
      const payload = { symbol: "BTC", side: "call", moneyness: 1, days: 7, budget: 20, margin: "cross", leverage: 5 };
      const signature = await wallet.signMessage({ message: requestText("open", wallet.address, payload, nonce) });
      return JSON.stringify({ user: wallet.address, payload, nonce, signature });
    };
    const now = Date.now();
    const [a, b] = await Promise.all([
      fetch(`${base()}/positions`, { method: "POST", body: await body(now) }),
      fetch(`${base()}/positions`, { method: "POST", body: await body(now + 1) }),
    ]);
    const statuses = [a.status, b.status].sort();
    // One opens; the other is refused while the first is in flight (or after it, as a second BTC position).
    expect(statuses[0]).toBe(200);
    expect([400, 409]).toContain(statuses[1]);
    expect(store.positions((p) => p.user === wallet.address).length).toBe(1);
  }, 30_000);

  it("opens a quarterly on its fixed date and refuses a date that is not listed", async () => {
    const wallet = privateKeyToAccount(generatePrivateKey()); // throwaway test key
    const send = async (expiry: number, nonce: number) => {
      const payload = { symbol: "ETH", side: "put", moneyness: 1, days: 1, expiry, budget: 20, margin: "cross", leverage: 5 };
      const signature = await wallet.signMessage({ message: requestText("open", wallet.address, payload, nonce) });
      return fetch(`${base()}/positions`, { method: "POST", body: JSON.stringify({ user: wallet.address, payload, nonce, signature }) });
    };
    const [next] = quarterlies(Date.now(), 120);
    expect((await send(next! + 86_400_000, Date.now())).status).toBe(400);
    expect((await send(next!, Date.now() + 1)).status).toBe(200);
    const pos = store.positions((p) => p.user === wallet.address)[0]!;
    expect(pos.expiry).toBe(next);
  }, 30_000);

  it("caps how many new agent wallets one connection can create", async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) {
      const w = privateKeyToAccount(generatePrivateKey()); // throwaway test keys
      const nonce = Date.now() + i;
      const signature = await w.signMessage({ message: requestText("agent", w.address, {}, nonce) });
      last = (await fetch(`${base()}/agent`, { method: "POST", headers: { "x-forwarded-for": "198.51.100.9" }, body: JSON.stringify({ user: w.address, payload: {}, nonce, signature }) })).status;
    }
    expect(last).toBe(429);
  });

  it("rate-limits a single client", async () => {
    let last = 0;
    for (let i = 0; i < 260; i++) last = (await fetch(`${base()}/health`, { headers: { "x-forwarded-for": "203.0.113.7" } })).status;
    expect(last).toBe(429);
    // Someone else is unaffected.
    expect((await fetch(`${base()}/health`, { headers: { "x-forwarded-for": "203.0.113.8" } })).status).toBe(200);
  }, 30_000);

  it("answers an uptime monitor's HEAD /health", async () => {
    const r = await fetch(`${base()}/health`, { method: "HEAD", headers: { "x-forwarded-for": "203.0.113.9" } });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("");
  });
});

describe("Hard Floor routes of the on-chain core", () => {
  it("run in the engine's lock, and keep the request's nonce on disk before answering", async () => {
    const file = join(tmpdir(), `yutori-hf-${randomBytes(4).toString("hex")}.json`);
    const st = new Store(file, randomBytes(32));
    const r = new Runner(exchange, st, { tickMs: 60_000, log: () => {} });
    const calls: string[] = [];
    const onchain = {
      request: async () => (calls.push("request"), { state: "awaiting" }),
      cancel: () => (calls.push("cancel"), { state: "void" }),
      list: () => [],
    };
    const srv = startServer({ port: 0, origin: "*", store: st, runner: r, exchange, onchain: onchain as never, limits: { coins: new Set(["BTC"]), minBudget: 1, maxBudget: 10, maxDays: 30, maxQuarterDays: 0, maxOpenPerUser: 1, allowedUsers: null, pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`) } });
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const wallet = privateKeyToAccount(generatePrivateKey()); // throwaway test key
      const call = async (path: string, action: string, nonce: number) => {
        const payload = { book: "0x00000000000000000000000000000000000000b0", account: "0x00000000000000000000000000000000000000cc" };
        const signature = await wallet.signMessage({ message: requestText(action, wallet.address, payload, nonce) });
        return fetch(`${url}${path}`, { method: "POST", body: JSON.stringify({ user: wallet.address, payload, nonce, signature }) });
      };
      // A tick holds the lock: the ask waits for it.
      let release = () => {};
      const tick = r.exclusiveCall(() => new Promise<void>((res) => (release = res)));
      const asked = call("/onchain/hard-floor", "onchain.hardFloor", Date.now());
      await new Promise((res) => setTimeout(res, 300));
      expect(calls).toEqual([]);
      release();
      await tick;
      expect((await asked).status).toBe(200);
      expect(calls).toEqual(["request"]);
      const n = Date.now() + 1;
      expect((await call("/onchain/hard-floor/cancel", "onchain.hardFloor.cancel", n)).status).toBe(200);
      expect(calls).toEqual(["request", "cancel"]);
      // A restart reads the nonce back: the same request is never taken twice.
      const after = new Store(file, randomBytes(32));
      await after.load();
      expect(after.takeNonce(wallet.address, n)).toBe(false);
    } finally {
      srv.close();
    }
  }, 30_000);
});

describe("the cover queue route for the site's Safe page", () => {
  it("lists every queue id the engine queued on the guard: the queue's, the on-chain entries', and off-chain positions'", async () => {
    const st = new Store(join(tmpdir(), `yutori-cq-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    const r = new Runner(exchange, st, { tickMs: 60_000, log: () => {} });
    const now = Date.now();
    const G = "0x00000000000000000000000000000000000000c1";
    const pos = newPosition("cq1", { user: "0x00000000000000000000000000000000000000a1", symbol: "ETH", coin: "ETH", margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 30, budget: 20 }, 2000, 0.6, "realized", now);
    pos.coverQueued = [
      { id: "4", amount: 1, readyAt: now, guard: G },
      { id: "5", amount: 1, readyAt: now, paid: 1, paidAt: now - 86_400_000 },
      { id: "6", amount: 1, readyAt: now, paid: 1, paidAt: now - 8 * 86_400_000 }, // over a week ago
    ];
    st.addPosition(pos);
    const onchain = { queuedCovers: () => [{ id: "2", ref: "0x", to: "0x", amount: 1, readyAt: now }], list: () => [] };
    const coverQueue = { guard: G, list: () => [{ id: "1" }] };
    const srv = startServer({ port: 0, origin: "*", store: st, runner: r, exchange, onchain: onchain as never, coverQueue, limits: { coins: new Set(["BTC"]), minBudget: 1, maxBudget: 10, maxDays: 30, maxQuarterDays: 0, maxOpenPerUser: 1, allowedUsers: null, pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`) } });
    try {
      const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/onchain/cover-queue`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { guard: G, ids: ["1", "2", "4", "5"] } });
    } finally {
      srv.close();
    }
  });
});

describe("replay guard", () => {
  it("forgets users whose last nonce is too old to be accepted anyway, so it does not grow forever", () => {
    const st = new Store(join(tmpdir(), `yutori-n-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    const now = Date.now();
    const old = now - 20 * 60_000; // past the 5-minute skew twice over: refused by its timestamp
    expect(st.takeNonce("0xa", old, now)).toBe(true);
    expect(st.takeNonce("0xa", old, now)).toBe(false);
    for (let i = 0; i < 100; i++) st.takeNonce(`0xb${i}`, now, now);
    expect(st.takeNonce("0xa", old, now)).toBe(true); // forgotten (its age alone refuses it at the door)
    expect(st.takeNonce("0xb1", now, now)).toBe(false); // recent ones are kept
  });
});
