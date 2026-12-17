import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { PaperExchange } from "../src/engine/exchange.js";
import { Runner } from "../src/engine/runner.js";
import { startServer } from "../src/engine/server.js";
import { Store } from "../src/engine/store.js";
import { checkDeployment, deploymentFromJson, parseLegacyFuel, TokenChain, type Deployment } from "../src/engine/token.js";

// A pool switch: the vault stays, a new fuel tank and cover guard take over, the old tank is left to its traders.
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const lc = (a: string) => a.toLowerCase();
const TOKEN = addr(1), VAULT = addr(2), FUEL = addr(3), FLYWHEEL = addr(4), STREAM = addr(5), GUARD = addr(6), OLD_FUEL = addr(7), OLD_GUARD = addr(8), OPERATOR = addr(9);
const SWITCHED: Deployment = { chainId: 99901, token: TOKEN, vault: VAULT, fuel: FUEL, flywheel: FLYWHEEL, stream: STREAM, guard: GUARD, legacyFuel: [OLD_FUEL] };

/** The chain after the hand-over, with any view changed by `over` ("address.fn" → value, null: no such function). */
function views(over: Record<string, string | null> = {}) {
  const base: Record<string, string | null> = {
    [`${VAULT}.token`]: TOKEN,
    [`${VAULT}.engine`]: GUARD,
    [`${FUEL}.token`]: TOKEN,
    [`${FUEL}.vault`]: VAULT,
    [`${FUEL}.engine`]: OPERATOR,
    [`${FLYWHEEL}.token`]: TOKEN,
    [`${FLYWHEEL}.vault`]: VAULT,
    [`${STREAM}.vault`]: VAULT,
    [`${GUARD}.vault`]: VAULT,
    [`${GUARD}.engine`]: OPERATOR,
    [`${GUARD}.policies`]: FUEL,
    [`${OLD_FUEL}.token`]: TOKEN,
    [`${OLD_FUEL}.vault`]: VAULT,
    [`${OLD_FUEL}.engine`]: "0x000000000000000000000000000000000000dEaD",
    [`${OLD_GUARD}.vault`]: VAULT,
    [`${OLD_GUARD}.engine`]: OPERATOR,
    [`${OLD_GUARD}.policies`]: OLD_FUEL,
    ...over,
  };
  return async (address: `0x${string}`, fn: string) => {
    const v = base[`${address}.${fn}`];
    return v ? lc(v) : null;
  };
}

describe("legacyFuel in settings and deployments files", () => {
  it("takes one address, a list or a comma-separated string, and refuses anything else", () => {
    expect(parseLegacyFuel(undefined)).toEqual([]);
    expect(parseLegacyFuel("")).toEqual([]);
    expect(parseLegacyFuel(OLD_FUEL)).toEqual([OLD_FUEL]);
    expect(parseLegacyFuel([OLD_FUEL, addr(17), OLD_FUEL.toUpperCase().replace("0X", "0x")])).toEqual([OLD_FUEL, addr(17)]);
    expect(parseLegacyFuel(`${OLD_FUEL}, ${addr(17)}`)).toEqual([OLD_FUEL, addr(17)]);
    expect(parseLegacyFuel("0x1234")).toBeNull();
    expect(parseLegacyFuel([OLD_FUEL, 5])).toBeNull();
    expect(parseLegacyFuel({ a: OLD_FUEL })).toBeNull();
  });

  it("reads deploy-switch.ts's file (under `deployment`) and deploy.ts's (at the top)", () => {
    const sw = deploymentFromJson({ chainId: 99901, kept: { vault: VAULT }, fuel: FUEL, guard: GUARD, deployment: { ...SWITCHED, legacyFuel: OLD_FUEL, ownerContract: addr(30), timelock: addr(31) } });
    expect(sw.vault).toBe(VAULT);
    expect(sw.fuel).toBe(FUEL);
    expect(sw.guard).toBe(GUARD);
    expect(sw.legacyFuel).toEqual([OLD_FUEL]);

    const plain = deploymentFromJson({ chainId: 99801, token: TOKEN, vault: VAULT, fuel: FUEL, flywheel: FLYWHEEL, guard: GUARD, testToken: true });
    expect(plain.legacyFuel).toEqual([]);
    expect(plain.guard).toBe(GUARD);
    expect(plain.testToken).toBe(true);
  });

  it("refuses a file whose legacyFuel is not addresses or lists the tank in use", () => {
    expect(() => deploymentFromJson({ ...SWITCHED, legacyFuel: ["nope"] })).toThrow(/legacyFuel/);
    expect(() => deploymentFromJson({ ...SWITCHED, legacyFuel: [FUEL] })).toThrow(/fuel tank in use/);
    expect(() => deploymentFromJson({ ...SWITCHED, guard: "0x12" })).toThrow(/guard/);
    expect(() => deploymentFromJson({ ...SWITCHED, fuel: undefined })).toThrow(/fuel/);
  });

  it("TokenChain.fromEnv takes the switch file", () => {
    const file = join(tmpdir(), `yutori-switch-${randomBytes(4).toString("hex")}.json`);
    writeFileSync(file, JSON.stringify({ chainId: 99901, deployment: SWITCHED }));
    const t = TokenChain.fromEnv({ YUTORI_DEPLOYMENT: file, YUTORI_OPERATOR_KEY: `0x${"11".repeat(32)}`, YUTORI_PRICE_USD: "0.01", YUTORI_RPC: "http://127.0.0.1:9" })!;
    expect(t.deployment.legacyFuel).toEqual([OLD_FUEL]);
    expect(t.deployment.guard).toBe(GUARD);
    expect(t.isLegacyFuel(OLD_FUEL.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(t.isLegacyFuel(FUEL)).toBe(false);
  });
});

describe("checking a switched set", () => {
  it("accepts the vault kept with the new fuel tank and guard", async () => {
    const r = await checkDeployment(SWITCHED, OPERATOR, views());
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.engineOk).toBe(true);
  });

  it("finds the guard from the vault's engine when none is named", async () => {
    const r = await checkDeployment({ ...SWITCHED, guard: undefined }, OPERATOR, views());
    expect(r.ok).toBe(true);
    expect(r.engineOk).toBe(true);
  });

  it("refuses a fuel tank that pays another vault", async () => {
    const r = await checkDeployment(SWITCHED, OPERATOR, views({ [`${FUEL}.vault`]: addr(40) }));
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toMatch(/fuel tank pays its premiums into another vault/);
  });

  it("refuses a guard for another vault, named or found", async () => {
    const named = await checkDeployment(SWITCHED, OPERATOR, views({ [`${GUARD}.vault`]: addr(40) }));
    expect(named.ok).toBe(false);
    expect(named.problems.join()).toMatch(/cover guard is not for this vault/);
    const found = await checkDeployment({ ...SWITCHED, guard: undefined }, OPERATOR, views({ [`${GUARD}.vault`]: addr(40) }));
    expect(found.ok).toBe(false);
    expect(found.problems.join()).toMatch(/not a cover guard for this vault/);
  });

  it("refuses a named guard that reads policies from another fuel tank", async () => {
    const r = await checkDeployment({ ...SWITCHED, guard: OLD_GUARD }, OPERATOR, views({ [`${VAULT}.engine`]: OLD_GUARD }));
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toMatch(/policies from another fuel tank/);
  });

  it("before the hand-over: saved, but the engine is not ready and says why", async () => {
    // The vault still pays through the old guard, which knows only the old tank's policies.
    const r = await checkDeployment(SWITCHED, OPERATOR, views({ [`${VAULT}.engine`]: OLD_GUARD }));
    expect(r.ok).toBe(true);
    expect(r.engineOk).toBe(false);
    expect(r.notes.join()).toMatch(/hand-over/);
  });

  it("an older guard without policies() is taken as it is", async () => {
    const r = await checkDeployment(SWITCHED, OPERATOR, views({ [`${GUARD}.policies`]: null }));
    expect(r.ok).toBe(true);
    expect(r.engineOk).toBe(true);
  });

  it("refuses an earlier tank that is the tank in use or is for another token", async () => {
    const same = await checkDeployment({ ...SWITCHED, legacyFuel: [FUEL] }, OPERATOR, views());
    expect(same.ok).toBe(false);
    const other = await checkDeployment(SWITCHED, OPERATOR, views({ [`${OLD_FUEL}.token`]: addr(41) }));
    expect(other.ok).toBe(false);
    expect(other.problems.join()).toMatch(/earlier fuel tank/);
  });
});

/** A TokenChain on the switched set whose chain is a script; `sent` lists every address a transaction went to. */
function chain(d: Deployment, vaultEngine: `0x${string}`, read = views({ [`${VAULT}.engine`]: vaultEngine })) {
  const t = new TokenChain(d, `0x${"11".repeat(32)}`, 1, "http://127.0.0.1:9");
  const sent: string[] = [];
  const client = {
    simulateContract: async ({ address, abi, functionName, args }: { address: `0x${string}`; abi: unknown; functionName: string; args: unknown[] }) => ({ request: { address, abi, functionName, args } }),
    readContract: async ({ address, functionName }: { address: `0x${string}`; functionName: string }) => {
      const v = await read(address, functionName);
      if (v === null) throw new Error("no such call");
      return v;
    },
    getTransactionCount: async () => 7,
    waitForTransactionReceipt: async () => ({ status: "success" }),
    getTransactionReceipt: async () => ({ status: "success", logs: [], blockNumber: 1n }),
    getTransaction: async () => {
      throw new Error("Transaction could not be found");
    },
  };
  const inner = t as unknown as { reader: unknown; quick: unknown; writer: unknown };
  inner.reader = client;
  inner.quick = client;
  inner.writer = {
    account: { address: OPERATOR },
    prepareTransactionRequest: async (r: { to: string; nonce?: number }) => ({ ...r, nonce: r.nonce ?? 1 }),
    signTransaction: async (r: { to: string; nonce: number }) => `0x02${r.nonce.toString(16).padStart(8, "0")}${r.to.slice(2)}` as `0x${string}`,
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: string }) => {
      sent.push(`0x${serializedTransaction.slice(-40)}`);
    },
  };
  return { t, sent };
}

describe("the engine and the earlier fuel tank", () => {
  it("charges, burns and covers on the new tank and guard only", async () => {
    const { t, sent } = chain(SWITCHED, GUARD);
    await t.payPremium(addr(50), 1, "p1");
    await t.burnFuel(addr(50), 1, "p1");
    await t.burnFuelMany([{ user: addr(50), tokens: 1, positionId: "p2" }]);
    await t.cover(addr(50), 1, "p1");
    expect(sent.map(lc)).toEqual([FUEL, FUEL, FUEL, GUARD].map(lc));
    expect(sent.map(lc)).not.toContain(lc(OLD_FUEL));
  });

  it("never sends to a tank the settings list as earlier, even if asked to", async () => {
    // A broken set that names the earlier tank as the one in use: nothing goes out.
    const { t, sent } = chain({ ...SWITCHED, fuel: OLD_FUEL }, GUARD);
    await expect(t.burnFuel(addr(50), 1, "p1")).rejects.toThrow(/earlier fuel tank/);
    const many = await t.burnFuelMany([{ user: addr(50), tokens: 1, positionId: "p2" }]);
    expect(String((many[0]!.error as Error).message)).toMatch(/earlier fuel tank/);
    expect(sent).toEqual([]);
  });

  it("refuses covers until the vault pays through the named guard", async () => {
    const { t, sent } = chain(SWITCHED, OLD_GUARD);
    await expect(t.cover(addr(50), 1, "p1")).rejects.toThrow(/hand-over has not run/);
    expect(sent).toEqual([]);
  });

  it("refuses covers through a guard that reads another tank's policies", async () => {
    const { t, sent } = chain({ ...SWITCHED, guard: undefined }, OLD_GUARD);
    await expect(t.cover(addr(50), 1, "p1")).rejects.toThrow(/not the fuel tank in use/);
    expect(sent).toEqual([]);
  });
});

describe("/health", () => {
  it("lists the earlier fuel tanks under token.addresses.legacyFuel", async () => {
    const store = new Store(join(tmpdir(), `yutori-legacy-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    const exchange = new PaperExchange();
    const runner = new Runner(exchange, store, { tickMs: 60_000, log: () => {} });
    const { t } = chain(SWITCHED, GUARD);
    const { t: plain } = chain({ ...SWITCHED, legacyFuel: undefined }, GUARD);
    const limits = { coins: new Set(["BTC"]), minBudget: 1, maxBudget: 10, maxDays: 30, maxQuarterDays: 0, maxOpenPerUser: 1, allowedUsers: null, pauseFile: join(tmpdir(), `yutori-pause-${randomBytes(4).toString("hex")}`) };
    for (const [token, want] of [
      [t, [OLD_FUEL]],
      [plain, []],
    ] as const) {
      const srv = startServer({ port: 0, origin: "*", store, runner, exchange, token, limits });
      await new Promise((r) => srv.once("listening", r));
      try {
        const res = (await (await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/health`)).json()) as { data: { token: { addresses: { legacyFuel: string[]; fuel: string; vault: string; guard?: string } } } };
        expect(res.data.token.addresses.legacyFuel).toEqual(want);
        expect(res.data.token.addresses.fuel).toBe(FUEL);
        expect(res.data.token.addresses.vault).toBe(VAULT);
      } finally {
        srv.close();
      }
    }
  });
});
