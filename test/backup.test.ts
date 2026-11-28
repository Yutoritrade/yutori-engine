import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Store } from "../src/engine/store.js";
import { restoreBackup } from "../scripts/restore-backup.js";

describe("engine backup", () => {
  it("restores the state and anchored batches into a fresh engine, keys still sealed", async () => {
    const secret = randomBytes(32);
    const a = new Store(join(mkdtempSync(join(tmpdir(), "yb-a-")), "engine.json"), secret);
    await a.load();
    const user = "0x000000000000000000000000000000000000dEaD" as const;
    a.putAgent(user, user, `0x${"22".repeat(32)}`);
    const hash = `0x${"ab".repeat(32)}`;
    await a.addAnchor({ hash, tx: null, status: "dry", chainId: 99901, createdAt: 1, count: 1, positions: [] } as never, '{"batch":1}');
    const backup = await a.backup();
    expect(JSON.stringify(backup)).not.toContain("22".repeat(32)); // the agent key is sealed, never in clear

    const file = join(mkdtempSync(join(tmpdir(), "yb-f-")), "backup.json");
    writeFileSync(file, JSON.stringify(backup));
    const target = join(mkdtempSync(join(tmpdir(), "yb-b-")), "engine.json");
    expect(await restoreBackup(file, target)).toBe(1);

    const b = new Store(target, secret);
    await b.load();
    expect(b.agent(user)?.agent).toBe(user);
    expect(b.agentKey(user)).toBe(`0x${"22".repeat(32)}`); // opens with the same secret
    expect(await b.readBatch(hash)).toBe('{"batch":1}');
  });
});
