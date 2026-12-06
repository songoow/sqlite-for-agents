import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CommitBatcher } from "../recipes/commit-batcher.ts";
import { HardenedSqlite } from "../recipes/hardened-sqlite.ts";

describe("CommitBatcher", () => {
  it("coalesces events into bounded transactions and isolates poison rows via SAVEPOINT", () => {
    const store = new HardenedSqlite(":memory:", { profile: "workbench" });
    try {
      store.exec("CREATE TABLE events (id TEXT PRIMARY KEY, body TEXT NOT NULL);");
      const errors: Array<{ id: string; err: unknown }> = [];

      const batcher = new CommitBatcher<{ id: string; body: string }>(store, {
        maxEvents: 4,
        maxDelayMs: 0,
        isolatePerEvent: true,
        applyEvent: (db, ev) => {
          db.run("INSERT INTO events (id, body) VALUES (?, ?)", ev.id, ev.body);
        },
        onEventError: (ev, err) => errors.push({ id: ev.id, err }),
      });

      batcher.enqueue({ id: "e1", body: "alpha" });
      batcher.enqueue({ id: "e2", body: "beta" });
      batcher.enqueue({ id: "e1", body: "duplicate-pk-poison" }); // violates UNIQUE
      batcher.enqueue({ id: "e3", body: "gamma" }); // hits maxEvents=4 and flushes!

      const metrics = batcher.getMetrics();
      assert.equal(metrics.batchesCommitted, 1);
      assert.equal(metrics.eventsCommitted, 3);
      assert.equal(metrics.eventsIsolated, 1);
      assert.equal(metrics.pendingEvents, 0);
      assert.equal(errors.length, 1);
      assert.equal(errors[0].id, "e1");

      const rows = store
        .all<{ id: string; body: string }>("SELECT id, body FROM events ORDER BY id")
        .map((r) => ({ id: r.id, body: r.body }));
      assert.deepEqual(rows, [
        { id: "e1", body: "alpha" },
        { id: "e2", body: "beta" },
        { id: "e3", body: "gamma" },
      ]);
    } finally {
      store.close();
    }
  });

  it("flushes early when maxBytes threshold is exceeded", () => {
    const store = new HardenedSqlite(":memory:", { profile: "workbench" });
    try {
      store.exec("CREATE TABLE chunks (seq INTEGER PRIMARY KEY, text TEXT);");
      const batcher = new CommitBatcher<{ seq: number; text: string }>(store, {
        maxEvents: 100,
        maxBytes: 128,
        maxDelayMs: 0,
        applyEvent: (db, ev) => {
          db.run("INSERT INTO chunks (seq, text) VALUES (?, ?)", ev.seq, ev.text);
        },
      });

      batcher.enqueue({ seq: 1, text: "a".repeat(80) });
      assert.equal(batcher.getMetrics().batchesCommitted, 0);
      batcher.enqueue({ seq: 2, text: "b".repeat(80) }); // exceeds 128 B -> auto-flushes
      assert.equal(batcher.getMetrics().batchesCommitted, 1);
      assert.equal(batcher.getMetrics().eventsCommitted, 2);
    } finally {
      store.close();
    }
  });
});
