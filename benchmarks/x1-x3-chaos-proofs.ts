import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { HardenedSqlite } from "../recipes/hardened-sqlite.ts";
import { salvageCorruptDatabase } from "../recipes/rowid-salvage.ts";

export interface ChaosResult {
  readonly id: "X1-X3";
  readonly x1ColdStartStorm: {
    readonly processes: number;
    readonly naiveFailures: number;
    readonly hardenedFailures: number;
  };
  readonly x2PrivateSidecarPermissions: {
    readonly platform: string;
    readonly dbModeOctal: string;
    readonly walModeOctal: string;
    readonly shmModeOctal: string;
    readonly allStrict0600: boolean;
  };
  readonly x3CorruptPageBinarySalvage: {
    readonly dbSizeBytes: number;
    readonly totalRowsBeforeCorruption: number;
    readonly corruptedPagesInjected: number;
    readonly naiveSelectFailed: boolean;
    readonly rowsRecovered: number;
    readonly recoveryRatePct: number;
    readonly corruptRangesSplit: number;
    readonly targetIntegrityOk: boolean;
    readonly salvageMs: number;
  };
}

function runChildOpen(dbPath: string, hardened: boolean): Promise<boolean> {
  const code = hardened
    ? `
      const { DatabaseSync } = require("node:sqlite");
      const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      let ok = false;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        let db;
        try {
          db = new DatabaseSync(process.env.TARGET_DB, { allowExtension: false });
          db.exec("PRAGMA busy_timeout = 5000;");
          db.exec("PRAGMA journal_mode = WAL;");
          db.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS boot (id INTEGER PRIMARY KEY, pid INTEGER); INSERT INTO boot (pid) VALUES (" + process.pid + "); COMMIT;");
          ok = true;
          break;
        } catch (err) {
          if (String(err).includes("locked") || String(err).includes("busy")) {
            sleep(5 + Math.floor(Math.random() * 25));
            continue;
          }
          throw err;
        } finally {
          if (db) { try { db.close(); } catch {} }
        }
      }
      process.exit(ok ? 0 : 1);
    `
    : `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.env.TARGET_DB, { allowExtension: false });
      db.exec("PRAGMA busy_timeout = 0;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("CREATE TABLE IF NOT EXISTS boot (id INTEGER PRIMARY KEY, pid INTEGER);");
      db.exec("INSERT INTO boot (pid) VALUES (" + process.pid + ");");
      db.close();
    `;

  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--no-warnings", "-e", code], {
      env: { ...process.env, TARGET_DB: dbPath },
      stdio: "ignore",
    });
    child.on("exit", (exitCode) => resolve(exitCode === 0));
  });
}

async function runX1(processes: number): Promise<ChaosResult["x1ColdStartStorm"]> {
  const dir = mkdtempSync(join(tmpdir(), "sfa-x1-"));
  try {
    const naivePath = join(dir, "naive-cold.sqlite");
    const naiveOutcomes = await Promise.all(
      Array.from({ length: processes }, () => runChildOpen(naivePath, false)),
    );
    const naiveFailures = naiveOutcomes.filter((ok) => !ok).length;

    const hardenedPath = join(dir, "hardened-cold.sqlite");
    const hardenedOutcomes = await Promise.all(
      Array.from({ length: processes }, () => runChildOpen(hardenedPath, true)),
    );
    const hardenedFailures = hardenedOutcomes.filter((ok) => !ok).length;

    return { processes, naiveFailures, hardenedFailures };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runX2(): ChaosResult["x2PrivateSidecarPermissions"] {
  const dir = mkdtempSync(join(tmpdir(), "sfa-x2-"));
  const prevUmask = process.umask(0o022);
  try {
    const dbPath = join(dir, "private", "state.sqlite");
    const store = new HardenedSqlite(dbPath, { profile: "authority" });
    store.exec("CREATE TABLE secrets_free_state (id INTEGER PRIMARY KEY, v TEXT);");
    store.writeTransaction(() => {
      store.run("INSERT INTO secrets_free_state (v) VALUES (?)", "ok");
    });

    if (process.platform === "win32") {
      store.close();
      return {
        platform: process.platform,
        dbModeOctal: "n/a",
        walModeOctal: "n/a",
        shmModeOctal: "n/a",
        allStrict0600: true,
      };
    }

    const dbMode = statSync(dbPath).mode & 0o777;
    const walMode = statSync(`${dbPath}-wal`).mode & 0o777;
    const shmMode = statSync(`${dbPath}-shm`).mode & 0o777;
    store.close();

    return {
      platform: process.platform,
      dbModeOctal: `0o${dbMode.toString(8)}`,
      walModeOctal: `0o${walMode.toString(8)}`,
      shmModeOctal: `0o${shmMode.toString(8)}`,
      allStrict0600: dbMode === 0o600 && walMode === 0o600 && shmMode === 0o600,
    };
  } finally {
    process.umask(prevUmask);
    rmSync(dir, { recursive: true, force: true });
  }
}

function runX3(totalRows: number): ChaosResult["x3CorruptPageBinarySalvage"] {
  const dir = mkdtempSync(join(tmpdir(), "sfa-x3-"));
  try {
    const srcPath = join(dir, "corrupt.sqlite");
    const dstPath = join(dir, "salvaged.sqlite");

    const db = new DatabaseSync(srcPath, { allowExtension: false });
    db.exec("PRAGMA page_size = 4096; PRAGMA journal_mode = DELETE;");
    db.exec("CREATE TABLE records (id INTEGER PRIMARY KEY, body TEXT NOT NULL);");
    const ins = db.prepare("INSERT INTO records (id, body) VALUES (?, ?)");
    const pad = "agent-trajectory-step-".repeat(20); // ~440 B/row
    db.exec("BEGIN IMMEDIATE;");
    for (let i = 1; i <= totalRows; i += 1) {
      ins.run(i, `row-${i}:${pad}`);
    }
    db.exec("COMMIT;");
    db.close();

    const dbSizeBytes = statSync(srcPath).size;
    const totalPages = Math.floor(dbSizeBytes / 4096);
    const victimPages = [
      Math.floor(totalPages * 0.25),
      Math.floor(totalPages * 0.55),
      Math.floor(totalPages * 0.80),
    ];

    const fd = openSync(srcPath, "r+");
    try {
      const junk = Buffer.alloc(4096, 0xee);
      for (const page of victimPages) {
        writeSync(fd, junk, 0, junk.length, page * 4096);
      }
    } finally {
      closeSync(fd);
    }

    let naiveSelectFailed = false;
    const naiveDb = new DatabaseSync(srcPath, { readOnly: true, allowExtension: false });
    try {
      naiveDb.prepare("SELECT COUNT(*) FROM records WHERE length(body) > 0").get();
    } catch {
      naiveSelectFailed = true;
    } finally {
      naiveDb.close();
    }

    const report = salvageCorruptDatabase(srcPath, dstPath, { minChunkSize: 16 });
    const recReport = report.tables[0];
    return {
      dbSizeBytes,
      totalRowsBeforeCorruption: totalRows,
      corruptedPagesInjected: victimPages.length,
      naiveSelectFailed,
      rowsRecovered: recReport.rowsRecovered,
      recoveryRatePct: Number(((recReport.rowsRecovered / totalRows) * 100).toFixed(2)),
      corruptRangesSplit: recReport.corruptRangesSplit,
      targetIntegrityOk: report.targetIntegrityOk,
      salvageMs: Number(report.elapsedMs.toFixed(2)),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runChaos(options: { quick?: boolean } = {}): Promise<ChaosResult> {
  const processes = options.quick ? 8 : 12;
  const rows = options.quick ? 3_000 : 12_000;
  const x1ColdStartStorm = await runX1(processes);
  const x2PrivateSidecarPermissions = runX2();
  const x3CorruptPageBinarySalvage = runX3(rows);
  return {
    id: "X1-X3",
    x1ColdStartStorm,
    x2PrivateSidecarPermissions,
    x3CorruptPageBinarySalvage,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runChaos({ quick: process.argv.includes("--quick") }).then((res) =>
    console.log(JSON.stringify(res, null, 2)),
  );
}
