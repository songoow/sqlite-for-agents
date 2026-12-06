import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { HardenedSqlite } from "../recipes/hardened-sqlite.ts";

export interface W1ModeResult {
  readonly synchronous: "FULL" | "NORMAL";
  readonly writes: number;
  readonly ephemeralTotalMs: number;
  readonly ephemeralMsPerWrite: number;
  readonly persistentTotalMs: number;
  readonly persistentMsPerWrite: number;
  readonly speedupX: number;
}

export interface W1Result {
  readonly id: "W1";
  readonly name: string;
  readonly modes: W1ModeResult[];
}

function runMode(synchronous: "FULL" | "NORMAL", writes: number): W1ModeResult {
  const dir = mkdtempSync(join(tmpdir(), `sfa-w1-${synchronous.toLowerCase()}-`));
  try {
    const ephPath = join(dir, "ephemeral.sqlite");
    const initEph = new DatabaseSync(ephPath, { allowExtension: false });
    initEph.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = ${synchronous};`);
    initEph.exec("CREATE TABLE commits (seq INTEGER PRIMARY KEY, payload TEXT NOT NULL);");
    initEph.close();

    const payload = JSON.stringify({ op: "commit", data: "x".repeat(512) });

    // Ephemeral: open -> write -> close on every operation (triggers sqlite3WalClose).
    const t0 = performance.now();
    for (let i = 1; i <= writes; i += 1) {
      const db = new DatabaseSync(ephPath, { allowExtension: false });
      try {
        db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = ${synchronous}; PRAGMA busy_timeout = 5000;`);
        db.exec("BEGIN IMMEDIATE;");
        db.prepare("INSERT INTO commits (seq, payload) VALUES (?, ?)").run(i, payload);
        db.exec("COMMIT;");
      } finally {
        db.close();
      }
    }
    const ephemeralTotalMs = performance.now() - t0;

    // Persistent: single warm WAL handle pool across all writes.
    const poolPath = join(dir, "persistent.sqlite");
    const profile = synchronous === "FULL" ? "authority" : "workbench";
    const pool = new HardenedSqlite(poolPath, { profile });
    pool.exec("CREATE TABLE commits (seq INTEGER PRIMARY KEY, payload TEXT NOT NULL);");

    const t1 = performance.now();
    for (let i = 1; i <= writes; i += 1) {
      pool.writeTransaction(() => {
        pool.run("INSERT INTO commits (seq, payload) VALUES (?, ?)", i, payload);
      });
    }
    const persistentTotalMs = performance.now() - t1;
    pool.close();

    return {
      synchronous,
      writes,
      ephemeralTotalMs: Number(ephemeralTotalMs.toFixed(2)),
      ephemeralMsPerWrite: Number((ephemeralTotalMs / writes).toFixed(3)),
      persistentTotalMs: Number(persistentTotalMs.toFixed(2)),
      persistentMsPerWrite: Number((persistentTotalMs / writes).toFixed(3)),
      speedupX: Number((ephemeralTotalMs / Math.max(0.001, persistentTotalMs)).toFixed(2)),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runW1(options: { quick?: boolean } = {}): W1Result {
  const writes = options.quick ? 50 : 120;
  return {
    id: "W1",
    name: "Short-lived open/close per write vs. persistent WAL handle",
    modes: [runMode("FULL", writes), runMode("NORMAL", writes)],
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(JSON.stringify(runW1({ quick: process.argv.includes("--quick") }), null, 2));
}
