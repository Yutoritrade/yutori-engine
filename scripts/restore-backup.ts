// Put an engine backup (the JSON from the admin page's "Download backup") back on disk, for a
// new or rebuilt engine. Run it where the engine's data lives, with the engine stopped, then start
// the engine with the SAME ENGINE_SECRET as before: the agent keys inside are sealed with it.
//
//   npx tsx scripts/restore-backup.ts <backup.json> [data/engine-mainnet.json]
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export async function restoreBackup(backupPath: string, statePath: string) {
  const b = JSON.parse(await readFile(backupPath, "utf8")) as { v: number; state: unknown; batches: Record<string, string> };
  if (b.v !== 1 || !b.state || typeof b.batches !== "object") throw new Error("not a yutori engine backup");
  await mkdir(join(dirname(statePath), "anchors"), { recursive: true });
  await writeFile(statePath, JSON.stringify(b.state));
  for (const [hash, batch] of Object.entries(b.batches)) {
    if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new Error(`bad batch name ${hash}`);
    await writeFile(join(dirname(statePath), "anchors", `${hash}.json`), batch);
  }
  return Object.keys(b.batches).length;
}

if (process.argv[1]?.endsWith("restore-backup.ts")) {
  const [backup, target = "data/engine-mainnet.json"] = process.argv.slice(2);
  if (!backup) throw new Error("usage: restore-backup.ts <backup.json> [state file]");
  if (existsSync(target)) throw new Error(`${target} already exists; move it away first, the restore never overwrites`);
  const n = await restoreBackup(backup, target);
  console.log(`restored ${target} and ${n} anchored batches. Start the engine with the same ENGINE_SECRET.`);
}
