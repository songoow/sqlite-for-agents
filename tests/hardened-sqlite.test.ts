import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AmbiguousCommitError,
  EmptySweepRefusedError,
  HardenedSqlite,
  estimateBindBytes,
  guardAgainstEmptySweep,
  hasSqliteWalResetFix,
  supportsWalCheckpointNoop,
  verifySqliteRuntime,
} from "../recipes/hardened-sqlite.ts";

function makeTempDir(prefix = "sqlite-for-agents-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("SQLite version & capability gates", () => {
  it("enforces WAL-reset fix version boundaries across mainline and LTS backports", () => {
    const cases: Array<[string, boolean]> = [
      ["3.43.2", false],
      ["3.44.5", false],
      ["3.44.6", true],
      ["3.45.0", false],
      ["3.49.1", false],
      ["3.50.6", false],
      ["3.50.7", true],
      ["3.51.0", false],
      ["3.51.2", false],
      ["3.51.3", true],
      ["3.52.0", true],
      ["4.0.0", true],
      ["invalid", false],
    ];
    for (const [ver, expected] of cases) {
      assert.equal(hasSqliteWalResetFix(ver), expected, `version ${ver}`);
    }
  });

  it("distinguishes wal_checkpoint(NOOP) support (>= 3.51.0) from older backports", () => {
    assert.equal(supportsWalCheckpointNoop("3.44.6"), false);
    assert.equal(supportsWalCheckpointNoop("3.50.7"), false);
    assert.equal(supportsWalCheckpointNoop("3.51.0"), true);
    assert.equal(supportsWalCheckpointNoop("3.51.3"), true);
  });

  it("passes live in-memory runtime probe on this Node host", () => {
    const result = verifySqliteRuntime();
    assert.ok(hasSqliteWalResetFix(result.version), `host SQLite ${result.version}`);
  });
});

describe("HardenedSqlite profiles, permissions, caching, and transactions", () => {
  it("applies authority profile PRAGMAs and tightens .sqlite/-wal/-shm to 0o600", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state", "authority.sqlite");
    const prevUmask = process.umask(0o022);
    try {
      const store = new HardenedSqlite(dbPath, { profile: "authority" });
      try {
        store.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);");
        store.writeTransaction(() => {
          store.run("INSERT INTO kv (k, v) VALUES (?, ?)", "hello", "world");
        });

        assert.equal(
          String((store.get<{ journal_mode: string }>("PRAGMA journal_mode;") ?? {}).journal_mode).toLowerCase(),
          "wal",
        );
        assert.equal((store.get<{ synchronous: number }>("PRAGMA synchronous;") ?? {}).synchronous, 2);
        assert.equal((store.get<{ temp_store: number }>("PRAGMA temp_store;") ?? {}).temp_store, 2);
        assert.equal(
          (store.get<{ journal_size_limit: number }>("PRAGMA journal_size_limit;") ?? {}).journal_size_limit,
          64 * 1024 * 1024,
        );
        assert.equal(
          (store.get<{ checkpoint_fullfsync: number }>("PRAGMA checkpoint_fullfsync;") ?? {}).checkpoint_fullfsync,
          1,
        );
        assert.equal((store.get<{ foreign_keys: number }>("PRAGMA foreign_keys;") ?? {}).foreign_keys, 1);

        if (process.platform !== "win32") {
          for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
            const mode = statSync(candidate).mode & 0o777;
            assert.equal(mode, 0o600, `${candidate} mode was 0o${mode.toString(8)}`);
          }

          // Deliberately loosen permissions and verify next writeTransaction restores 0o600.
          chmodSync(dbPath, 0o644);
          chmodSync(`${dbPath}-wal`, 0o644);
          store.writeTransaction(() => {
            store.run("INSERT INTO kv (k, v) VALUES (?, ?)", "k2", "v2");
          });
          assert.equal(statSync(dbPath).mode & 0o777, 0o600);
          assert.equal(statSync(`${dbPath}-wal`).mode & 0o777, 0o600);
        }
      } finally {
        store.close();
      }
    } finally {
      process.umask(prevUmask);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies large-blob profile page_size=32768 and auto_vacuum=INCREMENTAL on new DB", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "blobs.sqlite");
    try {
      const store = new HardenedSqlite(dbPath, { profile: "large-blob" });
      try {
        store.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, body BLOB);");
        assert.equal((store.get<{ page_size: number }>("PRAGMA page_size;") ?? {}).page_size, 32_768);
        assert.equal((store.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum;") ?? {}).auto_vacuum, 2);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces OS-level readOnly + query_only on probe-readonly profile", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "ro.sqlite");
    try {
      const writer = new HardenedSqlite(dbPath, { profile: "workbench" });
      writer.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT);");
      writer.run("INSERT INTO items (v) VALUES (?)", "seed");
      writer.close();

      const reader = new HardenedSqlite(dbPath, { profile: "probe-readonly" });
      try {
        assert.equal((reader.get<{ query_only: number }>("PRAGMA query_only;") ?? {}).query_only, 1);
        assert.equal((reader.get<{ timeout: number }>("PRAGMA busy_timeout;") ?? {}).timeout, 0);
        assert.equal((reader.get<{ v: string }>("SELECT v FROM items WHERE id = 1") ?? {}).v, "seed");

        // Even after attempting PRAGMA query_only = OFF, OS readOnly flag blocks writes.
        reader.exec("PRAGMA query_only = OFF;");
        assert.throws(() => {
          reader.run("INSERT INTO items (v) VALUES (?)", "illegal");
        });
      } finally {
        reader.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bypasses statement cache for payloads > 64 KiB and maintains LRU capacity", () => {
    const store = new HardenedSqlite(":memory:", {
      profile: "workbench",
      maxCachedStatements: 2,
      maxCachedBindBytes: 64 * 1024,
    });
    try {
      store.exec("CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT);");
      store.run("INSERT INTO docs (body) VALUES (?)", "small-1");
      store.run("INSERT INTO docs (body) VALUES (?)", "small-2");
      const huge = "x".repeat(80 * 1024);
      assert.ok(estimateBindBytes([huge]) > 64 * 1024);
      store.run("INSERT INTO docs (body) VALUES (?)", huge);
      // Eviction check with 2 more distinct SQL queries.
      store.get("SELECT COUNT(*) AS c FROM docs");
      store.get("SELECT MAX(id) AS m FROM docs");

      const stats = store.statementStats();
      assert.equal(stats.cacheHits, 1);
      assert.equal(stats.oversizeBypasses, 1);
      assert.equal(stats.evictions, 1);
      assert.equal(stats.cachedSize, 2);
    } finally {
      store.close();
    }
  });

  it("supports re-entrant SAVEPOINT rollback without aborting outer transaction", () => {
    const store = new HardenedSqlite(":memory:", { profile: "authority" });
    try {
      store.exec("CREATE TABLE log (id INTEGER PRIMARY KEY, msg TEXT NOT NULL);");
      store.writeTransaction(() => {
        store.run("INSERT INTO log (msg) VALUES (?)", "outer-1");
        assert.throws(() => {
          store.writeTransaction(() => {
            store.run("INSERT INTO log (msg) VALUES (?)", "inner-rolled-back");
            throw new Error("boom");
          });
        }, /boom/);
        store.run("INSERT INTO log (msg) VALUES (?)", "outer-2");
      });

      const rows = store.all<{ msg: string }>("SELECT msg FROM log ORDER BY id");
      assert.deepEqual(
        rows.map((r) => r.msg),
        ["outer-1", "outer-2"],
      );
    } finally {
      store.close();
    }
  });

  it("throws AmbiguousCommitError when COMMIT itself fails", () => {
    const store = new HardenedSqlite(":memory:", { profile: "authority" });
    try {
      store.exec(`
        CREATE TABLE parent (id INTEGER PRIMARY KEY);
        CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
      `);
      assert.throws(() => {
        store.writeTransaction(() => {
          // Deferred FK violation triggers ONLY at COMMIT time.
          store.run("INSERT INTO child (id, pid) VALUES (1, 999)");
        });
      }, AmbiguousCommitError);
    } finally {
      store.close();
    }
  });

  it("refuses catastrophic empty sweeps while permitting valid non-empty or empty-to-empty syncs", () => {
    assert.throws(() => guardAgainstEmptySweep(0, 5, "sessions"), EmptySweepRefusedError);
    assert.doesNotThrow(() => guardAgainstEmptySweep(0, 0, "sessions"));
    assert.doesNotThrow(() => guardAgainstEmptySweep(3, 5, "sessions"));
  });
});
