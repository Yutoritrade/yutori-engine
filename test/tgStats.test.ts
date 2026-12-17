import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { INIT_MAX_AGE_S, tgStats, verifyInitData } from "../src/engine/tgStats.js";

const TOKEN = "123:test-token"; // a made-up bot token for the signature
const T = 1_800_000_000_000;

/** initData as Telegram signs it for a mini app. */
function signed(userId: number, authS: number, token = TOKEN) {
  const p = new URLSearchParams({ auth_date: String(authS), query_id: "AAE", user: JSON.stringify({ id: userId, first_name: "A" }) });
  const check = [...p.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  p.set("hash", createHmac("sha256", secret).update(check).digest("hex"));
  return p.toString();
}

describe("Telegram reach", () => {
  it("takes only initData Telegram signed for this bot, and recent", () => {
    const now = T / 1000;
    expect(verifyInitData(signed(42, now - 10), TOKEN, now)).toEqual({ userId: 42 });
    expect(verifyInitData(signed(42, now - 10, "999:other"), TOKEN, now)).toBeNull();
    expect(verifyInitData(signed(42, now - INIT_MAX_AGE_S - 1), TOKEN, now)).toBeNull();
    expect(verifyInitData(signed(42, now).replace("user=", "user=x"), TOKEN, now)).toBeNull(); // changed after signing
    expect(verifyInitData("", TOKEN, now)).toBeNull();
    expect(verifyInitData("hash=zz", TOKEN, now)).toBeNull();
  });

  it("counts people once, opens each time, wallets once, by day; keeps no Telegram ids", () => {
    const file = join(mkdtempSync(join(tmpdir(), "tgs-")), "s.json");
    let t = T;
    const s = tgStats({ file, botToken: TOKEN, now: () => t });
    s.start(777000111);
    s.start(777000111);
    s.start(777000222);
    expect(s.open(signed(777000111, t / 1000), false)).toBe(true);
    expect(s.open(signed(777000111, t / 1000), false)).toBe(true);
    expect(s.open(signed(777000111, t / 1000), true)).toBe(true);
    expect(s.open("bad", false)).toBe(false);
    t += 86_400_000;
    expect(s.open(signed(777000333, t / 1000), false)).toBe(true);
    const r = s.report();
    expect(r).toMatchObject({ botStarts: 2, appUsers: 2, appOpens: 3, appWallets: 1 });
    expect(r.days).toEqual([
      { date: new Date(t).toISOString().slice(0, 10), botStarts: 0, appUsers: 1, appOpens: 1, appWallets: 0 },
      { date: new Date(T).toISOString().slice(0, 10), botStarts: 2, appUsers: 1, appOpens: 2, appWallets: 1 },
    ]);
    const disk = readFileSync(file, "utf8");
    for (const id of ["777000111", "777000222", "777000333"]) expect(disk).not.toContain(id);
    // a restart keeps it
    expect(tgStats({ file, botToken: TOKEN, now: () => t }).report().botStarts).toBe(2);
  });
});
