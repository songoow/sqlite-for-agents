import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HardenedSqlite } from "../recipes/hardened-sqlite.ts";

export interface W4VariantResult {
  readonly label: string;
  readonly walAutocheckpointFrames: number;
  readonly journalSizeLimitBytes: number;
  readonly totalMs: number;
  readonly peakWalBytes: number;
  readonly finalWalBytes: number;
}

export interface W4Result {
  readonly id: "W4";
  readonly name: string;
  readonly commits: number;
  readonly variants: W4VariantResult[];
}

function runVariant(
  label: string,
  commits: number,
  walAutocheckpointFrames: number,
  journalSizeLimitBytes: number,
): W4VariantResult {
  const dir = mkdtempSync(join(tmpdir(), "sfa-w4-"));
  try {
    const dbPath = join(dir, "walcap.sqlite");
    const walPath = `${dbPath}-wal`;
    const store = new HardenedSqlite(dbPath, {
      profile: "workbench",
      walAutocheckpointFrames,
      journalSizeLimitBytes,
    });
    store.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);");
    const payload = "v".repeat(16 * 1024); // 16 KiB per overwrite -> rapid WAL churn

    let peakWalBytes = 0;
    const t0 = performance.now();
    for (let i = 1; i <= commits; i += 1) {
      store.writeTransaction(() => {
        store.run("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", `slot-${i % 32}`, `${i}:${payload}`);
      });
      if (i % 10 === 0 && existsSync(walPath)) {
        const size = statSync(walPath).size;
        if (size > peakWalBytes) peakWalBytes = size;
      }
    }
    const totalMs = performance.now() - t0;
    const finalWalBytes = existsSync(walPath) ? statSync(walPath).size : 0;
    if (finalWalBytes > peakWalBytes) peakWalBytes = finalWalBytes;
    store.close();

    return {
      label,
      walAutocheckpointFrames,
      journalSizeLimitBytes,
      totalMs: Number(totalMs.toFixed(2)),
      peakWalBytes,
      finalWalBytes,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runW4(options: { quick?: boolean } = {}): W4Result {
  const commits = options.quick ? 250 : 600;
  return {
    id: "W4",
    name: "Sustained overwrite WAL size: uncapped vs. autocheckpoint + journal_size_limit",
    commits,
    variants: [
      runVariant("uncapped_no_autocheckpoint", commits, 0, -1),
      runVariant("native_autocheckpoint_64MiB_cap", commits, 1_000, 64 * 1024 * 1024),
      runVariant("tight_autocheckpoint_1MiB_cap", commits, 200, 1024 * 1024),
    ],
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(JSON.stringify(runW4({ quick: process.argv.includes("--quick") }), null, 2));
}
