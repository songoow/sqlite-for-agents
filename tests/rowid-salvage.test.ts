import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { salvageCorruptDatabase } from "../recipes/rowid-salvage.ts";

describe("salvageCorruptDatabase (binary-search rowid B-tree salvage)", () => {
  it("recovers >95% of intact rows around a physically corrupted interior B-tree page", () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-salvage-test-"));
    const srcPath = join(dir, "corrupt.sqlite");
    const dstPath = join(dir, "salvaged.sqlite");

    try {
      // Build a multi-page DB with both an INTEGER PRIMARY KEY table and a TEXT PK table.
      const db = new DatabaseSync(srcPath, { allowExtension: false });
      db.exec("PRAGMA page_size = 4096; PRAGMA journal_mode = DELETE;");
      db.exec(`
        CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE INDEX idx_events_kind ON events(kind);
      `);

      const insEv = db.prepare("INSERT INTO events (id, kind, payload) VALUES (?, ?, ?)");
      const insKv = db.prepare("INSERT INTO kv (k, v) VALUES (?, ?)");
      db.exec("BEGIN IMMEDIATE;");
      const totalEvents = 2_000;
      const pad = "payload-data-".repeat(24); // ~312 B/row -> ~200 leaf pages
      for (let i = 1; i <= totalEvents; i += 1) {
        insEv.run(i, i % 2 === 0 ? "tool" : "msg", `ev-${i}:${pad}`);
      }
      for (let i = 1; i <= 100; i += 1) {
        insKv.run(`key-${i}`, `val-${i}`);
      }
      db.exec("COMMIT;");
      db.close();

      // Corrupt three separate 4 KiB leaf pages across the database file.
      const size = statSync(srcPath).size;
      const totalPages = Math.floor(size / 4096);
      assert.ok(totalPages > 40, `expected >40 pages, got ${totalPages}`);
      const victimPages = [
        Math.floor(totalPages * 0.25),
        Math.floor(totalPages * 0.50),
        Math.floor(totalPages * 0.75),
      ];
      const fd = openSync(srcPath, "r+");
      try {
        const garbage = Buffer.alloc(4096, 0xff);
        for (const victimPage of victimPages) {
          writeSync(fd, garbage, 0, garbage.length, victimPage * 4096);
        }
      } finally {
        closeSync(fd);
      }

      // Confirm standard integrity_check detects corruption.
      const checkDb = new DatabaseSync(srcPath, { readOnly: true, allowExtension: false });
      let integrityFailed = false;
      try {
        const row = checkDb.prepare("PRAGMA integrity_check;").get() as Record<string, string>;
        integrityFailed = Object.values(row)[0] !== "ok";
      } catch {
        integrityFailed = true;
      } finally {
        checkDb.close();
      }
      assert.equal(integrityFailed, true, "corrupted DB must fail integrity_check");

      // Run binary-search rowid salvage.
      const report = salvageCorruptDatabase(srcPath, dstPath, { minChunkSize: 16 });
      assert.equal(report.strategy, "binary-rowid-salvage");
      assert.equal(report.targetIntegrityOk, true);

      const eventsReport = report.tables.find((t) => t.table === "events");
      assert.ok(eventsReport, "events table report present");
      assert.ok(
        eventsReport.rowsRecovered >= totalEvents * 0.95,
        `expected >=95% recovered, got ${eventsReport.rowsRecovered}/${totalEvents}`,
      );
      assert.ok(
        eventsReport.corruptRangesSplit > 0 || eventsReport.corruptRowsSkipped > 0,
        "salvage must actually bisect around damaged page",
      );

      // Verify recovered target DB passes integrity_check and has recreated index.
      const verify = new DatabaseSync(dstPath, { readOnly: true, allowExtension: false });
      try {
        const idx = verify
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_kind'")
          .get() as { name?: string } | undefined;
        assert.equal(idx?.name, "idx_events_kind");
        const count = verify.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number };
        assert.equal(count.n, eventsReport.rowsRecovered);
      } finally {
        verify.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses fast VACUUM INTO path when database is healthy", () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-salvage-healthy-"));
    const srcPath = join(dir, "healthy.sqlite");
    const dstPath = join(dir, "copy.sqlite");
    try {
      const db = new DatabaseSync(srcPath, { allowExtension: false });
      db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('ok');");
      db.close();

      const report = salvageCorruptDatabase(srcPath, dstPath);
      assert.equal(report.strategy, "vacuum-into");
      assert.equal(report.totalRowsRecovered, 1);
      assert.equal(report.targetIntegrityOk, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
