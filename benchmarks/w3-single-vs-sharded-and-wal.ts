import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { HardenedSqlite } from "../recipes/hardened-sqlite.ts";

export interface W3Result {
  readonly id: "W3";
  readonly name: string;
  readonly contention: {
    readonly stateWrites: number;
    readonly sharedDbP50Ms: number;
    readonly sharedDbP99Ms: number;
    readonly sharedDbTotalMs: number;
    readonly shardedDbP50Ms: number;
    readonly shardedDbP99Ms: number;
    readonly shardedDbTotalMs: number;
    readonly p99ReductionX: number;
  };
  readonly slowReaderWalPin: {
    readonly walBytesWhileReaderPinned: number;
    readonly truncateBlockedBusy: number;
    readonly walBytesAfterReaderReleasedAndTruncated: number;
  };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(3));
}

interface ActiveLogWorker {
  readonly stop: () => Promise<number>;
}

async function startLogWriterWorker(dbPath: string): Promise<ActiveLogWorker> {
  const stopSab = new SharedArrayBuffer(4);
  const stopView = new Int32Array(stopSab);

  const workerScript = `
    const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const stopView = new Int32Array(workerData.stopSab);
    const db = new DatabaseSync(workerData.dbPath, { allowExtension: false });
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    const ins = db.prepare("INSERT INTO noisy_logs (ts, msg) VALUES (?, ?)");
    const pad = "trace-event-".repeat(64);
    parentPort.postMessage("ready");
    let batches = 0;
    while (Atomics.load(stopView, 0) === 0) {
      db.exec("BEGIN IMMEDIATE;");
      for (let i = 0; i < 60; i += 1) {
        ins.run(Date.now(), batches + ":" + i + ":" + pad);
      }
      db.exec("COMMIT;");
      batches += 1;
    }
    db.close();
    parentPort.postMessage({ batches });
  `;

  let completedBatches = 0;
  let exitPromise: Promise<void>;
  await new Promise<void>((resolveReady, rejectReady) => {
    const w = new Worker(workerScript, {
      eval: true,
      workerData: { dbPath, stopSab },
    });
    let ready = false;
    w.on("message", (msg) => {
      if (msg === "ready" && !ready) {
        ready = true;
        resolveReady();
      } else if (msg && typeof msg === "object" && "batches" in msg) {
        completedBatches = Number((msg as { batches: number }).batches);
      }
    });
    w.on("error", (err) => {
      if (!ready) rejectReady(err);
    });
    exitPromise = new Promise<void>((resolveExit, rejectExit) => {
      w.on("exit", (code) => {
        if (code === 0) resolveExit();
        else rejectExit(new Error(`Log writer worker exited with code ${code}`));
      });
    });
  });

  return {
    stop: async () => {
      Atomics.store(stopView, 0, 1);
      await exitPromise!;
      return completedBatches;
    },
  };
}

async function runContention(stateWrites: number): Promise<W3Result["contention"]> {
  const dir = mkdtempSync(join(tmpdir(), "sfa-w3-contention-"));
  try {
    // 1. Shared single DB: noisy FULL-sync log writer contends directly with control-plane state writes.
    const sharedPath = join(dir, "shared.sqlite");
    const shared = new HardenedSqlite(sharedPath, { profile: "authority" });
    shared.exec(`
      CREATE TABLE state_commits (seq INTEGER PRIMARY KEY, val TEXT NOT NULL);
      CREATE TABLE noisy_logs (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, msg TEXT NOT NULL);
    `);

    const sharedWorker = await startLogWriterWorker(sharedPath);
    const sharedLatencies: number[] = [];
    const tShared0 = performance.now();
    for (let i = 1; i <= stateWrites; i += 1) {
      const s0 = performance.now();
      shared.writeTransaction(() => {
        shared.run("INSERT INTO state_commits (seq, val) VALUES (?, ?)", i, `state-${i}`);
      });
      sharedLatencies.push(performance.now() - s0);
    }
    const sharedDbTotalMs = performance.now() - tShared0;
    await sharedWorker.stop();
    shared.close();

    // 2. Domain-sharded DBs: state.sqlite isolated from logs.sqlite.
    const statePath = join(dir, "state.sqlite");
    const logsPath = join(dir, "logs.sqlite");
    const stateDb = new HardenedSqlite(statePath, { profile: "authority" });
    stateDb.exec("CREATE TABLE state_commits (seq INTEGER PRIMARY KEY, val TEXT NOT NULL);");
    const logsInit = new HardenedSqlite(logsPath, { profile: "authority" });
    logsInit.exec("CREATE TABLE noisy_logs (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, msg TEXT NOT NULL);");
    logsInit.close();

    const shardedWorker = await startLogWriterWorker(logsPath);
    const shardedLatencies: number[] = [];
    const tSharded0 = performance.now();
    for (let i = 1; i <= stateWrites; i += 1) {
      const s0 = performance.now();
      stateDb.writeTransaction(() => {
        stateDb.run("INSERT INTO state_commits (seq, val) VALUES (?, ?)", i, `state-${i}`);
      });
      shardedLatencies.push(performance.now() - s0);
    }
    const shardedDbTotalMs = performance.now() - tSharded0;
    await shardedWorker.stop();
    stateDb.close();

    const sharedP99 = percentile(sharedLatencies, 99);
    const shardedP99 = percentile(shardedLatencies, 99);
    return {
      stateWrites,
      sharedDbP50Ms: percentile(sharedLatencies, 50),
      sharedDbP99Ms: sharedP99,
      sharedDbTotalMs: Number(sharedDbTotalMs.toFixed(2)),
      shardedDbP50Ms: percentile(shardedLatencies, 50),
      shardedDbP99Ms: shardedP99,
      shardedDbTotalMs: Number(shardedDbTotalMs.toFixed(2)),
      p99ReductionX: Number((sharedP99 / Math.max(0.001, shardedP99)).toFixed(2)),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runSlowReaderWalPin(rows: number): W3Result["slowReaderWalPin"] {
  const dir = mkdtempSync(join(tmpdir(), "sfa-w3-walpin-"));
  try {
    const dbPath = join(dir, "walpin.sqlite");
    const writer = new HardenedSqlite(dbPath, {
      profile: "workbench",
      walAutocheckpointFrames: 100,
      journalSizeLimitBytes: 512 * 1024,
    });
    writer.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, data TEXT NOT NULL);");
    writer.run("INSERT INTO blobs (data) VALUES (?)", "seed");

    // Pin a read snapshot before writes begin.
    const slowReader = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
    slowReader.exec("BEGIN DEFERRED;");
    slowReader.prepare("SELECT COUNT(*) AS n FROM blobs").get();

    const payload = "p".repeat(2048);
    writer.writeTransaction(() => {
      for (let i = 0; i < rows; i += 1) {
        writer.run("INSERT INTO blobs (data) VALUES (?)", payload);
      }
    });

    const ckBlocked = writer.get<{ busy: number; log: number; checkpointed: number }>(
      "PRAGMA wal_checkpoint(TRUNCATE);",
    ) ?? { busy: 1, log: 0, checkpointed: 0 };
    const walPath = `${dbPath}-wal`;
    const walBytesWhileReaderPinned = existsSync(walPath) ? statSync(walPath).size : 0;

    // Release slow reader and run TRUNCATE checkpoint.
    slowReader.exec("COMMIT;");
    slowReader.close();
    writer.get("PRAGMA wal_checkpoint(TRUNCATE);");
    const walBytesAfterReaderReleasedAndTruncated = existsSync(walPath) ? statSync(walPath).size : 0;
    writer.close();

    return {
      walBytesWhileReaderPinned,
      truncateBlockedBusy: Number(ckBlocked.busy),
      walBytesAfterReaderReleasedAndTruncated,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runW3(options: { quick?: boolean } = {}): Promise<W3Result> {
  const stateWrites = options.quick ? 50 : 120;
  const pinRows = options.quick ? 600 : 1_500;
  const contention = await runContention(stateWrites);
  const slowReaderWalPin = runSlowReaderWalPin(pinRows);
  return {
    id: "W3",
    name: "Single contended DB vs. domain sharding & slow reader WAL pinning",
    contention,
    slowReaderWalPin,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runW3({ quick: process.argv.includes("--quick") }).then((res) =>
    console.log(JSON.stringify(res, null, 2)),
  );
}
