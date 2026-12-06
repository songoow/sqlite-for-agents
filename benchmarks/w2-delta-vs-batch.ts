import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommitBatcher } from "../recipes/commit-batcher.ts";
import { HardenedSqlite } from "../recipes/hardened-sqlite.ts";

export interface W2ModeResult {
  readonly profile: "workbench" | "authority";
  readonly events: number;
  readonly perEventTxMs: number;
  readonly perEventThroughput: number;
  readonly batchedMs: number;
  readonly batchedTxCount: number;
  readonly batchedThroughput: number;
  readonly speedupX: number;
}

export interface W2Result {
  readonly id: "W2";
  readonly name: string;
  readonly modes: W2ModeResult[];
}

function runProfile(profile: "workbench" | "authority", events: number): W2ModeResult {
  const dir = mkdtempSync(join(tmpdir(), `sfa-w2-${profile}-`));
  try {
    const naivePath = join(dir, "naive.sqlite");
    const naive = new HardenedSqlite(naivePath, { profile });
    naive.exec("CREATE TABLE deltas (seq INTEGER PRIMARY KEY, chunk TEXT NOT NULL);");

    const t0 = performance.now();
    for (let i = 1; i <= events; i += 1) {
      naive.writeTransaction(() => {
        naive.run("INSERT INTO deltas (seq, chunk) VALUES (?, ?)", i, `tok-${i}:hello world `);
      });
    }
    const perEventTxMs = performance.now() - t0;
    naive.close();

    const batchPath = join(dir, "batched.sqlite");
    const batched = new HardenedSqlite(batchPath, { profile });
    batched.exec("CREATE TABLE deltas (seq INTEGER PRIMARY KEY, chunk TEXT NOT NULL);");
    const batcher = new CommitBatcher<{ seq: number; chunk: string }>(batched, {
      maxEvents: 64,
      maxBytes: 1024 * 1024,
      maxDelayMs: 0,
      isolatePerEvent: true,
      applyEvent: (db, ev) => {
        db.run("INSERT INTO deltas (seq, chunk) VALUES (?, ?)", ev.seq, ev.chunk);
      },
    });

    const t1 = performance.now();
    for (let i = 1; i <= events; i += 1) {
      batcher.enqueue({ seq: i, chunk: `tok-${i}:hello world ` });
    }
    batcher.flush();
    const batchedMs = performance.now() - t1;
    const metrics = batcher.getMetrics();
    batched.close();

    return {
      profile,
      events,
      perEventTxMs: Number(perEventTxMs.toFixed(2)),
      perEventThroughput: Math.round((events / Math.max(0.001, perEventTxMs)) * 1000),
      batchedMs: Number(batchedMs.toFixed(2)),
      batchedTxCount: metrics.batchesCommitted,
      batchedThroughput: Math.round((events / Math.max(0.001, batchedMs)) * 1000),
      speedupX: Number((perEventTxMs / Math.max(0.001, batchedMs)).toFixed(2)),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runW2(options: { quick?: boolean } = {}): W2Result {
  const events = options.quick ? 250 : 600;
  return {
    id: "W2",
    name: "Per-token streaming delta transactions vs. CommitBatcher (64 events/tx)",
    modes: [runProfile("workbench", events), runProfile("authority", Math.min(events, 300))],
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(JSON.stringify(runW2({ quick: process.argv.includes("--quick") }), null, 2));
}
