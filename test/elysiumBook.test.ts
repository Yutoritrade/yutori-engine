import { describe, expect, it } from "vitest";
import { ELY_SENDS, ELY_STATUS, ElysiumBookKeeper, type ElyChain, type ElyFn, type ElyOption, type ElySend } from "../src/engine/elysiumBook.js";

const HOUR0 = 1_800_000_000 - (1_800_000_000 % 3600);

/** A scripted Elysium: three markets, options, and a log of what was sent. */
function chain() {
  const s = {
    now: HOUR0 + 600,
    pokes: [0, 0, 0],
    hours: [0, 0, 0],
    sealed: true,
    options: [] as ElyOption[],
    /** id → what a rebalance simulates to: true, false or an error name. */
    answers: {} as Record<number, boolean | string>,
    sendFails: {} as Record<string, string>,
    reverts: new Set<string>(),
    sent: [] as string[],
    gas: 1,
  };
  const c: ElyChain = {
    time: async () => s.now,
    ids: async () => [1, 2, 3],
    lastPokes: async (ids) => ids.map((_, i) => s.pokes[i]!),
    lastHours: async (ids) => ({ sealed: s.sealed, hours: ids.map((_, i) => s.hours[i]!) }),
    optionCount: async () => s.options.length,
    options: async (ids) => ids.map((id) => ({ ...s.options[id]! })),
    wouldRebalance: async (ids) => ids.map((id) => s.answers[id] ?? false),
    async send(fn: ElyFn, args: readonly unknown[]): Promise<ElySend> {
      const tag = fn === "rebalance" ? `rebalance:${Number(args[0])}` : fn;
      if (s.sendFails[tag]) return { ok: false, error: s.sendFails[tag]! };
      s.sent.push(tag);
      if (fn === "poke") s.pokes = s.pokes.map(() => s.now);
      if (fn === "recordMany") s.hours = s.hours.map(() => Math.floor(s.now / 3600));
      if (fn === "rebalance" && !s.reverts.has(tag)) {
        const id = Number(args[0]);
        if (s.options[id]!.expiry <= s.now) s.options[id]!.status = ELY_STATUS.Closed;
        s.answers[id] = false;
      }
      return { ok: true, hash: `0x${s.sent.length.toString(16).padStart(64, "0")}`, done: Promise.resolve(!s.reverts.has(tag)) };
    },
    balance: async () => s.gas,
  };
  const add = (expiry = s.now + 7 * 86400, status: number = ELY_STATUS.Active) => {
    s.options.push({ id: s.options.length, status, marketId: 1, expiry });
    return s.options.length - 1;
  };
  return { s, c, add };
}

const keeper = (c: ElyChain, extra: Partial<ConstructorParameters<typeof ElysiumBookKeeper>[0]> = {}) => {
  const logs: string[] = [];
  const alerts: string[] = [];
  const k = new ElysiumBookKeeper({ chain: c, log: (l) => logs.push(l), alert: (_l, t) => alerts.push(t), ...extra });
  return { k, logs, alerts };
};

describe("Elysium book keeper", () => {
  it("samples the feed once a minute, never twice in one", async () => {
    const { s, c } = chain();
    const { k } = keeper(c);
    await k.tick(1);
    expect(s.sent).toEqual(["poke"]);
    s.now += 30;
    await k.tick(2);
    expect(s.sent).toEqual(["poke"]);
    s.now += 30;
    await k.tick(3);
    expect(s.sent).toEqual(["poke", "poke"]);
  });

  it("records the hour in its first five minutes, once, and only once the pricing is sealed", async () => {
    const { s, c } = chain();
    const { k } = keeper(c);
    s.now = HOUR0 + 3600 + 10;
    s.sealed = false;
    await k.tick(1);
    expect(s.sent).toEqual(["poke"]);
    s.sealed = true;
    s.now += 5;
    await k.tick(2);
    expect(s.sent).toEqual(["poke", "recordMany"]);
    s.now += 60;
    await k.tick(3);
    expect(s.sent.filter((x) => x === "recordMany")).toHaveLength(1);
    // Past the window: nothing, even for an hour not recorded.
    s.hours = [0, 0, 0];
    s.now = HOUR0 + 7200 + 301;
    await k.tick(4);
    expect(s.sent.filter((x) => x === "recordMany")).toHaveLength(1);
  });

  it("hedges every open option that needs a step, back to back; leaves the rest", async () => {
    const { s, c, add } = chain();
    const a = add();
    const b = add();
    add(undefined, ELY_STATUS.Closed);
    s.answers[a] = true;
    s.answers[b] = false;
    const { k } = keeper(c);
    await k.tick(1);
    expect(s.sent).toEqual(["poke", `rebalance:${a}`]);
    expect(k.watching()).toEqual([a, b]);
  });

  it("an expired option closes first, and leaves the watch list once closed", async () => {
    const { s, c, add } = chain();
    const later = add();
    const due = add(s.now - 10);
    s.answers[later] = true;
    s.answers[due] = true;
    const { k } = keeper(c);
    await k.tick(1);
    expect(s.sent.slice(1)).toEqual([`rebalance:${due}`, `rebalance:${later}`]);
    s.now += 60;
    await k.tick(2);
    expect(k.watching()).toEqual([later]);
  });

  it("a step that would revert (a thin pool still moved, a stale feed) is skipped and tried on the next pass, logged once", async () => {
    const { s, c, add } = chain();
    const id = add();
    s.answers[id] = "Short";
    const { k, logs } = keeper(c);
    await k.tick(1);
    await k.tick(2);
    expect(s.sent).toEqual(["poke"]);
    expect(logs.filter((l) => l.includes("Short"))).toHaveLength(1);
    s.answers[id] = true;
    await k.tick(3);
    expect(s.sent).toEqual(["poke", `rebalance:${id}`]);
  });

  it("keeps to its own send budget, whatever the runner's budget has left", async () => {
    const { s, c, add } = chain();
    for (let i = 0; i < ELY_SENDS + 5; i++) s.answers[add()] = true;
    const { k } = keeper(c);
    await k.tick(1, { until: Date.now() + 10_000, sends: 0 });
    expect(s.sent).toHaveLength(ELY_SENDS);
    expect(s.sent[0]).toBe("poke");
    // The next pass takes the rest.
    await k.tick(2);
    expect(s.sent.filter((x) => x.startsWith("rebalance"))).toHaveLength(ELY_SENDS + 5);
  });

  it("new options are picked up as they open", async () => {
    const { s, c, add } = chain();
    const { k } = keeper(c);
    await k.tick(1);
    const id = add();
    s.answers[id] = true;
    await k.tick(2);
    expect(s.sent).toContain(`rebalance:${id}`);
  });

  it("a feed nobody could sample for five minutes raises one alert, not one per pass; low gas too", async () => {
    const { s, c } = chain();
    s.sendFails.poke = "out of gas";
    s.gas = 0.01;
    s.now = HOUR0 + 1800;
    const { k, alerts } = keeper(c);
    for (let i = 0; i < 10; i++) await k.tick(1_000_000 + i * 60_000);
    expect(alerts.filter((a) => a.includes("not sampled"))).toHaveLength(1);
    expect(alerts.filter((a) => a.includes("HYPE left"))).toHaveLength(1);
  });

  it("a send the chain refuses is logged and does not stop the others", async () => {
    const { s, c, add } = chain();
    const a = add();
    const b = add();
    s.answers[a] = true;
    s.answers[b] = true;
    s.sendFails[`rebalance:${a}`] = "nonce too low";
    const { k, logs } = keeper(c);
    await k.tick(1);
    expect(s.sent).toContain(`rebalance:${b}`);
    expect(logs.some((l) => l.includes("nonce too low"))).toBe(true);
  });
});
