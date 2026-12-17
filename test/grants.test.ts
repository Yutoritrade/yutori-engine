import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { formatEther, parseEther, toHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { requestText } from "../src/engine/auth.js";
import { PaperExchange, type Fill, type TradeIntent } from "../src/engine/exchange.js";
import { AUTH_TYPES, ensureAllowance, fuelDomain, grantDigest, GrantStore, hardFloorSalt, signGrant, type Allowance, type Authorization, type SignedGrant } from "../src/engine/grants.js";
import { OnchainHardFloor, STATUS, type BookReader, type CoreOption } from "../src/engine/onchain.js";
import { OnchainFuel, termFuel } from "../src/engine/onchainFuel.js";
import { newPosition } from "../src/engine/position.js";
import { Runner } from "../src/engine/runner.js";
import { startServer } from "../src/engine/server.js";
import { Store } from "../src/engine/store.js";
import { TokenChain } from "../src/engine/token.js";
import { fuelTokens, premiumTokens } from "../src/engine/tokenomics.js";

const FUEL = "0x00000000000000000000000000000000000000f1" as const;
const BOOK = "0x00000000000000000000000000000000000000b0" as const;
const T0 = 1_800_000_000;
const E18 = 10n ** 18n;
const tmp = (name: string) => join(tmpdir(), `yutori-${name}-${randomBytes(4).toString("hex")}.json`);

const trader = privateKeyToAccount(generatePrivateKey()); // throwaway test key
const USER = trader.address;
let salt = 0;

/** A grant `who` signs for the test tank, amounts in tokens. */
async function sign(amounts: { premium?: number; reserve?: number; burn?: number }, deadline = T0 + 86_400, who = trader, user: `0x${string}` = who.address): Promise<SignedGrant & { digest: Hex }> {
  const w = (x?: number) => (x ? parseEther(x.toFixed(9)) : 0n).toString();
  const auth = { user, premium: w(amounts.premium), reserve: w(amounts.reserve), burn: w(amounts.burn), deadline: String(deadline), salt: toHex(++salt, { size: 32 }) };
  const message: Authorization = { user, premium: BigInt(auth.premium), reserve: BigInt(auth.reserve), burn: BigInt(auth.burn), deadline: BigInt(deadline), salt: auth.salt };
  const signature = await who.signTypedData({ domain: fuelDomain(FUEL), types: AUTH_TYPES, primaryType: "Authorization", message });
  return { auth, signature, digest: grantDigest(FUEL, auth) };
}

/** A fuel tank that keeps allowances as YutoriFuel does (its clock: `now`, unix seconds). */
function tank(start: Partial<Allowance> = {}) {
  const t = {
    now: T0,
    deployment: { fuel: FUEL },
    allowance: { premium: 0, reserve: 0, burn: 0, ...start } as Allowance,
    used: new Set<string>(),
    sent: 0,
    async allowanceOf() {
      return { ...t.allowance };
    },
    async authorize(auth: Authorization, signature: Hex) {
      t.sent++;
      if (Number(auth.deadline) < t.now) throw new Error('The contract function "authorize" reverted. Error: Expired()');
      // As TokenChain.authorize: a grant already used is done.
      if (t.used.has(signature)) return "already used";
      t.used.add(signature);
      for (const k of ["premium", "reserve", "burn"] as const) t.allowance[k] += Number(formatEther(auth[k]));
      return "0xauth";
    },
    /** Spend as the tank does: never past the allowance. */
    spend(kind: keyof Allowance, tokens: number) {
      if (Number(parseEther(tokens.toFixed(9))) > Number(parseEther(t.allowance[kind].toFixed(9)))) throw new Error('The contract function reverted. Error: NotAllowed()');
      t.allowance[kind] -= tokens;
    },
  };
  return t;
}

/** One option funding on a scripted core, with the fuel service on a tank that takes grants. */
function fuelWorld(owner: `0x${string}` = USER, giftPayer?: BookReader["giftPayer"]) {
  const opt: CoreOption = { owner, status: STATUS.Funding, coverable: true, noCover: false, openedAt: BigInt(T0), budget: 20_000_000n, overshoot: 0n, units: E18 / 10n, strike: 2_000n * E18, expiry: BigInt(T0 + 30 * 86_400) };
  const reader: BookReader = { option: async () => ({ ...opt }), liveOption: async () => 0n, optionCount: async () => 1n, ...(giftPayer ? { giftPayer } : {}) };
  const t = tank();
  const reserves = new Map<string, number>();
  let reserveCalls = 0;
  const token = {
    priceUsd: 0.5,
    deployment: t.deployment,
    allowanceOf: t.allowanceOf,
    authorize: t.authorize,
    async reserveFuel(_user: string, tokens: number, _until: number, pid: string) {
      reserveCalls++;
      t.spend("reserve", tokens);
      reserves.set(pid, tokens);
      return "0xres";
    },
    async burnReserved() {
      return "0xb";
    },
    async releaseFuel() {
      return "0xr";
    },
    async reserveOf(pid: string) {
      const left = reserves.get(pid);
      return left === undefined ? null : { user: USER, left };
    },
    async txState() {
      return "success" as const;
    },
  };
  const grants = new GrantStore(tmp("grants"));
  const f = new OnchainFuel({ chainId: 998, books: [BOOK], reader, token: () => token, grants, log: () => {} });
  return { t, f, grants, opt, reserves, calls: () => reserveCalls };
}

describe("fuel grants: on-chain fuel", () => {
  it("sets nothing aside without a grant, and says what to sign", async () => {
    const w = fuelWorld();
    const now = (T0 + 5) * 1000;
    await w.f.tick(now);
    const e = w.f.list()[0]!;
    expect(e.state).toBe("waiting");
    expect(w.calls()).toBe(0);
    expect(w.t.sent).toBe(0);
    expect(e.note).toMatch(/^needs a signed grant of 2\.\d{4} \$YTR for the term \(sign again on the site\)$/);
    expect(e.retryAt).toBe(now + 60_000);
  });

  it("uses a grant of exactly the term's fuel, once", async () => {
    const w = fuelWorld();
    const want = termFuel(E18 / 10n, 2_000n * E18, 30 * 86_400 - 5, 0.5);
    w.grants.add(await sign({ reserve: want }), FUEL, T0 * 1000);
    await w.f.tick((T0 + 5) * 1000);
    const e = w.f.list()[0]!;
    expect(e.state).toBe("reserved");
    expect(e.reserved).toBeCloseTo(want, 9);
    expect(w.t.allowance.reserve).toBeCloseTo(0, 8);
    expect(w.t.sent).toBe(1);
    expect(w.grants.list(USER)).toEqual([]); // used: it leaves the store
  });

  it("a gift box's option runs on its giver's grant and fuel", async () => {
    const BOX = "0x00000000000000000000000000000000000000b1" as const;
    const w = fuelWorld(BOX, async (o) => (o.toLowerCase() === BOX ? USER : null));
    const want = termFuel(E18 / 10n, 2_000n * E18, 30 * 86_400 - 5, 0.5);
    w.grants.add(await sign({ reserve: want }), FUEL, T0 * 1000);
    await w.f.tick((T0 + 5) * 1000);
    const e = w.f.list()[0]!;
    expect(e.state).toBe("reserved");
    expect(e.user).toBe(USER);
    expect(w.grants.list(USER)).toEqual([]);
  });

  it("ignores an expired grant", async () => {
    const w = fuelWorld();
    w.grants.add(await sign({ reserve: 100 }, T0 - 10), FUEL, (T0 - 3_600) * 1000);
    await w.f.tick((T0 + 5) * 1000);
    expect(w.f.list()[0]!.state).toBe("waiting");
    expect(w.f.list()[0]!.note).toMatch(/needs a signed grant/);
    expect(w.t.sent).toBe(0);
    expect(w.calls()).toBe(0);
  });

  it("drops a grant the tank says is past its deadline, and tries the next", async () => {
    const w = fuelWorld();
    const store = new GrantStore();
    store.add(await sign({ reserve: 5 }, T0 + 100), FUEL, T0 * 1000);
    store.add(await sign({ reserve: 5 }, T0 + 86_400), FUEL, T0 * 1000 + 1);
    w.t.now = T0 + 200; // the tank's clock is past the first one's deadline, the store's is not yet
    const r = await ensureAllowance(w.t, { store }, USER, "reserve", 4, T0 * 1000 + 50_000);
    expect(r.state).toBe("ok");
    expect(w.t.sent).toBe(2);
    expect(store.list(USER)).toEqual([]);
  });
});

describe("fuel grants: Hard Floor premium", () => {
  const world = (allowance: Partial<Allowance> = {}) => {
    const opt: CoreOption = { owner: USER, status: STATUS.Funding, coverable: true, noCover: false, openedAt: BigInt(T0), budget: 20_000_000n, overshoot: 0n };
    const t = tank(allowance);
    let premiums = 0;
    const token = {
      priceUsd: 0.5,
      deployment: t.deployment,
      allowanceOf: t.allowanceOf,
      authorize: t.authorize,
      async payPremium(_u: string, tokens: number) {
        t.spend("premium", tokens);
        premiums++;
        return "0xprem";
      },
      async cover() {
        return { hash: "0xc" };
      },
      async coverState() {
        return { max: 0, covered: 0 };
      },
      async txState() {
        return "success" as const;
      },
    };
    const grants = new GrantStore();
    const hf = new OnchainHardFloor({ chainId: 998, books: [BOOK], reader: { option: async () => ({ ...opt }), liveOption: async () => 0n }, token: () => token, grants, log: () => {} });
    return { opt, t, hf, grants, premiums: () => premiums };
  };

  it("misses the cover, charging nothing, when no grant covers the premium", async () => {
    const w = world();
    const now = T0 * 1000;
    await w.hf.request(USER, BOOK, { id: 0n }, now);
    w.opt.status = STATUS.Active;
    await w.hf.tick(now + 5_000);
    const e = w.hf.list(USER)[0]!;
    expect(e.state).toBe("missed");
    expect(e.notes.at(-1)!.text).toMatch(/no signed grant for the premium/);
    expect(w.premiums()).toBe(0);
  });

  it("charges the premium out of a kept grant of exactly that much", async () => {
    const w = world();
    const now = T0 * 1000;
    const premium = premiumTokens(20, 0.5);
    w.grants.add(await sign({ premium }), FUEL, now);
    await w.hf.request(USER, BOOK, { id: 0n }, now);
    w.opt.status = STATUS.Active;
    await w.hf.tick(now + 5_000);
    expect(w.hf.list(USER)[0]!.state).toBe("charged");
    expect(w.premiums()).toBe(1);
    expect(w.t.allowance.premium).toBeCloseTo(0, 9);
  });
});

describe("fuel grants: Used counts as done", () => {
  it("TokenChain.authorize takes a used grant as sent, by name or selector", async () => {
    const t = new TokenChain({ chainId: 99901, token: FUEL, vault: FUEL, fuel: FUEL, flywheel: FUEL } as never, `0x${"11".repeat(32)}`, 1, "http://127.0.0.1:9");
    const g = await sign({ burn: 1 });
    const auth: Authorization = { user: USER, premium: 0n, reserve: 0n, burn: BigInt(g.auth.burn), deadline: BigInt(g.auth.deadline), salt: g.auth.salt };
    let err = new Error('The contract function "authorize" reverted. Error: Used()');
    (t as unknown as { send: () => Promise<string> }).send = async () => {
      throw err;
    };
    expect(await t.authorize(auth, g.signature)).toBe("already used");
    err = new Error('The contract function "authorize" reverted with the following signature: 0x31a496a3');
    expect(await t.authorize(auth, g.signature)).toBe("already used");
    err = new Error('The contract function "authorize" reverted. Error: BadSignature()');
    await expect(t.authorize(auth, g.signature)).rejects.toThrow(/BadSignature/);
  });

  it("a kept grant the tank already used leaves the store, and the allowance it gave counts", async () => {
    const t = tank();
    const store = new GrantStore();
    const g = await sign({ burn: 3 });
    store.add(g, FUEL, T0 * 1000);
    // Sent before, receipt not seen: the tank has it.
    await t.authorize({ user: USER, premium: 0n, reserve: 0n, burn: BigInt(g.auth.burn), deadline: BigInt(g.auth.deadline), salt: g.auth.salt }, g.signature);
    t.allowance.burn = 1; // spent since, then asked for more
    const r = await ensureAllowance(t, { store }, USER, "burn", 2, T0 * 1000);
    expect(r.state).toBe("none"); // nothing else to send
    expect(store.list(USER)).toEqual([]); // but the used one is gone, never sent again
  });
});

/** The paper exchange with a fixed market: no network. */
function paper() {
  const ex = new PaperExchange();
  ex.snapshot = async () => ({ marks: new Map([["ETH", 2000]]), funding: new Map([["ETH", 0]]) });
  ex.execute = async (i: TradeIntent): Promise<Fill> => ({ size: i.size, price: 2000, fee: 0 });
  return ex;
}

describe("fuel grants: positions the engine runs", () => {
  it("refuses a Hard Floor open, trading nothing, when the premium is not signed for", async () => {
    const t = tank();
    let premiums = 0;
    const token = { priceUsd: 1, deployment: t.deployment, allowanceOf: t.allowanceOf, authorize: t.authorize, payPremium: async () => (premiums++, "0xp") };
    const store = new Store(tmp("grants-open"), randomBytes(32));
    const runner = new Runner(paper(), store, { tickMs: 60_000, log: () => {}, token: token as never });
    const req = { user: USER, symbol: "ETH", coin: "ETH", margin: "cross" as const, leverage: 5, side: "call" as const, moneyness: 1, days: 7, budget: 50, hardFloor: true };
    const place = (runner as unknown as { place: (...a: unknown[]) => Promise<unknown> }).place.bind(runner);
    await expect(place(req, newPosition("p1", req, 2000, 0.6, "realized", Date.now()), 2000, Date.now())).rejects.toThrow("sign the fuel grant");
    expect(premiums).toBe(0);
    expect(store.positions().length).toBe(0);
    // With the grant on the position, its premium is sent first and charged.
    const g = await sign({ premium: premiumTokens(50, 1), burn: 1 }, Math.floor(Date.now() / 1000) + 86_400);
    const pos = newPosition("p2", { ...req, grant: g }, 2000, 0.6, "realized", Date.now());
    t.now = Math.floor(Date.now() / 1000);
    await place(req, pos, 2000, Date.now());
    expect(premiums).toBe(1);
    expect(pos.grant!.sent).toBe(true);
  });

  it("burns no more than the trader signed for, keeps the position, and says so once", async () => {
    const t = tank();
    let burned = 0;
    const token = {
      priceUsd: 1,
      deployment: t.deployment,
      allowanceOf: t.allowanceOf,
      authorize: t.authorize,
      async burnFuelMany(items: { tokens: number }[]) {
        return items.map((it) => {
          try {
            t.spend("burn", it.tokens);
            burned += it.tokens;
            return { hash: "0xb" };
          } catch (error) {
            return { error };
          }
        });
      },
    };
    const store = new Store(tmp("grants-burn"), randomBytes(32));
    const alerts: string[] = [];
    const grants = new GrantStore();
    const runner = new Runner(paper(), store, { tickMs: 60_000, log: () => {}, token: token as never, grants, alert: (async (_l: string, text: string) => void alerts.push(text)) as never });
    const now = Date.now();
    t.now = Math.floor(now / 1000);
    const req = { user: USER, symbol: "ETH", coin: "ETH", margin: "cross" as const, leverage: 5, side: "call" as const, moneyness: 1, days: 30, budget: 50 };
    const pos = newPosition("p1", req, 2000, 0.6, "realized", now);
    const perHour = fuelTokens(pos.units * pos.entryMark, 1, 1);
    pos.grant = await sign({ burn: perHour * 2 }, t.now + 86_400);
    store.addPosition(pos);
    pos.fuelPaidUntil = now - 5 * 3_600_000 - 1_000; // five hours due, two signed for
    await runner.tick();
    expect(burned).toBeCloseTo(perHour * 2, 9);
    expect(pos.fuelPaidUntil).toBe(now - 3 * 3_600_000 - 1_000);
    expect(pos.status).toBe("open");
    const retry = (runner as unknown as { fuelRetryAfter: Map<string, number> }).fuelRetryAfter;
    retry.clear();
    await runner.tick();
    expect(burned).toBeCloseTo(perHour * 2, 9); // nothing past the allowance
    expect(pos.grantShort).toBe(true);
    expect(pos.status).toBe("open");
    expect(alerts.length).toBe(1);
    retry.clear();
    await runner.tick();
    expect(alerts.length).toBe(1); // said once
    // The trader signs again on the site: burning resumes.
    grants.add(await sign({ burn: perHour * 10 }, t.now + 86_400), FUEL, now);
    retry.clear();
    await runner.tick();
    expect(burned).toBeCloseTo(perHour * 5, 6);
    expect(pos.grantShort).toBeUndefined();
  });
});

describe("fuel grants: the routes", () => {
  const boot = (isContract = false, onchain?: OnchainHardFloor, file = tmp("grants-srv")) => {
    const store = new Store(file, randomBytes(32));
    const exchange = paper();
    const t = tank();
    const token = {
      priceUsd: 1,
      deployment: { chainId: 99801, token: FUEL, vault: FUEL, fuel: FUEL, flywheel: FUEL },
      operator: FUEL,
      allowanceOf: t.allowanceOf,
      isContract: async () => isContract,
      stakedOf: async () => 0,
      fuelOf: async () => 1_000,
      rewardsOf: async () => 0,
      exitOf: async () => null,
    };
    const runner = new Runner(exchange, store, { tickMs: 60_000, log: () => {}, token: token as never });
    const grants = new GrantStore(tmp("grants-route"));
    const srv = startServer({ port: 0, origin: "*", store, runner, exchange, token: token as never, grants, onchain, limits: { coins: new Set(["ETH"]), minBudget: 1, maxBudget: 100, maxDays: 30, maxQuarterDays: 0, maxOpenPerUser: 5, allowedUsers: null, pauseFile: tmp("pause") } });
    const url = () => `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const post = (path: string, body: unknown) => fetch(`${url()}${path}`, { method: "POST", body: JSON.stringify(body) });
    return { srv, grants, post, url, store };
  };
  const soon = () => Math.floor(Date.now() / 1000) + 86_400;

  it("keeps a grant signed by its user, and refuses a forged or stale one", async () => {
    const { srv, grants, post } = boot();
    try {
      const ok = await post("/onchain/grant", await sign({ burn: 2 }, soon()));
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { data: { verified: boolean } }).data.verified).toBe(true);
      expect(grants.list(USER).length).toBe(1);
      // Someone else's key signing a grant on this trader's fuel.
      const other = privateKeyToAccount(generatePrivateKey()); // throwaway test key
      const forged = await post("/onchain/grant", await sign({ burn: 2 }, soon(), other, USER));
      expect(forged.status).toBe(400);
      expect(((await forged.json()) as { error: string }).error).toMatch(/signature/);
      expect((await post("/onchain/grant", await sign({ burn: 2 }, Math.floor(Date.now() / 1000) - 1))).status).toBe(400);
      expect((await post("/onchain/grant", await sign({ burn: 2e10 }, soon()))).status).toBe(400);
      expect((await post("/onchain/grant", { auth: { user: USER }, signature: "0x" })).status).toBe(400);
      expect(grants.list(USER).length).toBe(1);
    } finally {
      srv.close();
    }
  });

  it("takes a smart wallet's grant unchecked: the chain checks it", async () => {
    const { srv, grants, post } = boot(true);
    try {
      const g = await sign({ burn: 2 }, soon());
      const res = await post("/onchain/grant", { ...g, signature: `0x${"ab".repeat(90)}` });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: { verified: boolean } }).data.verified).toBe(false);
      expect(grants.list(USER).length).toBe(1);
    } finally {
      srv.close();
    }
  });

  it("refuses to open a position without a grant", async () => {
    const { srv, post } = boot();
    try {
      const payload = { symbol: "ETH", side: "call", moneyness: 1, days: 7, budget: 20, margin: "cross", leverage: 5 };
      const nonce = Date.now();
      const signature = await trader.signMessage({ message: requestText("open", USER, payload, nonce) });
      const res = await post("/positions", { user: USER, payload, nonce, signature });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("sign the fuel grant");
      // A grant for another wallet is no better.
      const other = privateKeyToAccount(generatePrivateKey()); // throwaway test key
      const p2 = { ...payload, grant: await sign({ burn: 5 }, soon(), other) };
      const sig2 = await trader.signMessage({ message: requestText("open", USER, p2, nonce + 1) });
      const res2 = await post("/positions", { user: USER, payload: p2, nonce: nonce + 1, signature: sig2 });
      expect(res2.status).toBe(400);
      expect(((await res2.json()) as { error: string }).error).toMatch(/^sign the fuel grant/);
    } finally {
      srv.close();
    }
  }, 30_000);

  it("quotes an on-chain option's grant from the fuel service's own formula, plus headroom", async () => {
    const { srv, url } = boot();
    try {
      const expiry = Math.floor(Date.now() / 1000) + 30 * 86_400;
      const res = await fetch(`${url()}/onchain/grant-quote?kind=onchain&units=${E18 / 10n}&strike=${2_000n * E18}&expiry=${expiry}&budget=20&hardFloor=1`);
      expect(res.status).toBe(200);
      const d = ((await res.json()) as { data: { premium: string; reserve: string; burn: string; need: { reserve: number; premium: number } } }).data;
      expect(d.need.premium).toBeCloseTo(premiumTokens(20, 1), 9);
      expect(Number(formatEther(BigInt(d.reserve)))).toBeCloseTo(d.need.reserve * 1.1, 6);
      expect(d.need.reserve).toBeCloseTo(termFuel(E18 / 10n, 2_000n * E18, 30 * 86_400, 1), 4);
      expect(d.burn).toBe("0");
    } finally {
      srv.close();
    }
  });

  describe("a Hard Floor ask riding on the grant", () => {
    const ACCOUNT = "0x00000000000000000000000000000000000000cc" as const;
    const world = (isContract = false, file?: string) => {
      const hf = new OnchainHardFloor({
        chainId: 998,
        books: [BOOK],
        reader: { option: async () => ({}) as CoreOption, liveOption: async () => 0n, accountOwner: async () => USER },
        token: () => ({ priceUsd: 1 }) as never,
        log: () => {},
      });
      return { hf, ...boot(isContract, hf, file) };
    };
    /** A grant `who` signs that commits to Hard Floor on ACCOUNT's next option. */
    const askGrant = async (who = trader, user: `0x${string}` = who.address, account: `0x${string}` = ACCOUNT) => {
      const seed = toHex(randomBytes(32));
      const g = await signGrant({ address: user, signTypedData: who.signTypedData }, FUEL, { premium: 1, reserve: 5 }, soon(), hardFloorSalt(BOOK, account, seed));
      return { ...g, hardFloor: { book: BOOK, account, seed } };
    };

    it("registers the ask for the grant's user with one signature, cancellable as before", async () => {
      const w = world();
      try {
        const res = await w.post("/onchain/grant", await askGrant());
        expect(res.status).toBe(200);
        const d = ((await res.json()) as { data: { verified: boolean; hardFloor: { state: string; user: string } } }).data;
        expect(d.verified).toBe(true);
        expect(d.hardFloor.state).toBe("awaiting");
        expect(w.grants.list(USER)).toHaveLength(1);
        expect(w.hf.list(USER).map((e) => [e.state, e.account])).toEqual([["awaiting", ACCOUNT]]);
        // Withdrawn by the existing signed cancel route.
        const payload = { book: BOOK, account: ACCOUNT };
        const nonce = Date.now();
        const signature = await trader.signMessage({ message: requestText("onchain.hardFloor.cancel", USER, payload, nonce) });
        expect((await w.post("/onchain/hard-floor/cancel", { user: USER, payload, nonce, signature })).status).toBe(200);
        expect(w.hf.list(USER)[0]!.state).toBe("void");
      } finally {
        w.srv.close();
      }
    });

    it("registers nothing for a forged signature, a smart wallet's grant, or a grant not signed for the ask", async () => {
      const w = world();
      try {
        const other = privateKeyToAccount(generatePrivateKey()); // throwaway test key
        const forged = await w.post("/onchain/grant", await askGrant(other, USER));
        expect(forged.status).toBe(400);
        expect(((await forged.json()) as { error: string }).error).toMatch(/signature/);
        // A real grant of the trader's (say, read off the chain) with an ask added that it never signed.
        const plain = await sign({ premium: 1 }, soon());
        const added = await w.post("/onchain/grant", { ...plain, hardFloor: { book: BOOK, account: ACCOUNT, seed: toHex(randomBytes(32)) } });
        expect(added.status).toBe(400);
        // Signed for another account than the one posted.
        const g = await askGrant();
        const moved = await w.post("/onchain/grant", { ...g, hardFloor: { ...g.hardFloor, account: "0x00000000000000000000000000000000000000dd" } });
        expect(moved.status).toBe(400);
        expect(w.hf.list()).toHaveLength(0);
        expect(w.grants.list()).toHaveLength(0);
      } finally {
        w.srv.close();
      }
      const sw = world(true);
      try {
        const g = await askGrant();
        const res = await sw.post("/onchain/grant", { ...g, signature: `0x${"ab".repeat(90)}` });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toMatch(/signed request/);
        expect(sw.hf.list()).toHaveLength(0);
      } finally {
        sw.srv.close();
      }
    });

    it("registers a replayed grant body once, even after a cancel and a restart", async () => {
      const file = tmp("grants-replay");
      const w = world(false, file);
      const body = await askGrant();
      try {
        expect((await w.post("/onchain/grant", body)).status).toBe(200);
        w.hf.cancel(USER, BOOK, { account: ACCOUNT }, Date.now());
        const again = await w.post("/onchain/grant", body);
        expect(again.status).toBe(409);
        expect(w.hf.list(USER).map((e) => e.state)).toEqual(["void"]);
      } finally {
        w.srv.close();
      }
      // The digest is on disk: a restarted engine refuses it too.
      const after = new Store(file, randomBytes(32));
      await after.load();
      const digest = grantDigest(FUEL, body.auth);
      expect(after.takeOnce(`grant:${digest}`, Date.now() + 60_000)).toBe(false);
    });
  });
});
