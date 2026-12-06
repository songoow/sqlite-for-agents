# Hardening `node:sqlite` for Production Agents

Node.js's built-in `node:sqlite` (`DatabaseSync`) removes native C++ compilation (`better-sqlite3` / `node-gyp`) across Linux, macOS, and Windows, but ships several sharp edges that must be wrapped before trusting it with durable agent state. Every guardrail below is implemented and tested in [`recipes/hardened-sqlite.ts`](../recipes/hardened-sqlite.ts).

## 1. Runtime Version Gate (`>= 3.51.3`) and `wal_checkpoint(NOOP)` Trap

- **WAL-reset corruption fix**: Verify `SELECT sqlite_version()` in an `:memory:` probe before touching live data. Accept `>= 3.51.3` (or backported branches `3.50.7+` and `3.44.6+`), rejecting vulnerable older builds via `hasSqliteWalResetFix()`.
- **Do NOT blindly call `PRAGMA wal_checkpoint(NOOP)` on backported `< 3.51.0` builds**: SQLite introduced `NOOP` mode in `3.51.0`. Earlier releases silently treat unrecognized checkpoint mode names as `PASSIVE`, turning a cheap inspection probe into synchronous disk I/O! Always gate `NOOP` behind `supportsWalCheckpointNoop(version)` (`>= 3.51.0`) — or rely on SQLite's built-in `wal_autocheckpoint` + `journal_size_limit` for zero extra thread overhead.
- **Close-invalidation check**: Verify during startup probing that calling `.get()` on a prepared statement throws immediately after `db.close()`.

## 2. The POSIX `fcntl` Lock-Drop Hazard (Pre-Open `0o600` Correctly)

SQLite relies on POSIX `fcntl` byte-range advisory locks on Unix/Linux/macOS. **A notorious POSIX rule**: closing *any* file descriptor referring to an open inode drops **all** `fcntl` locks held by the entire process on that inode—even if the closed fd was opened independently!

- **Broken pattern**: Opening a live `.sqlite` file with `fs.openSync` / `fs.readFileSync` / `fs.fchmodSync` + `fs.closeSync` while `DatabaseSync` holds it open silently destroys SQLite's locks and invites database corruption under concurrent access.
- **Safe pattern (implemented in `precreatePrivateDatabaseFile` + `tightenSidecarPermissions`)**:
  1. **Before** calling `new DatabaseSync(filePath)`, create the parent dir (`0o700`), create the file with `openSync(filePath, O_CREAT | O_RDWR, 0o600)`, and **immediately `closeSync(fd)`**.
  2. Open `new DatabaseSync(filePath, { allowExtension: false })` only after the pre-create fd is closed.
  3. After WAL initialization and after `COMMIT`, tighten `.sqlite`, `.sqlite-wal`, and `.sqlite-shm` using **path-level `chmodSync` only** (never `open`/`close`), wrapped in best-effort error handling **outside** the `COMMIT` try/catch block so a filesystem permission quirk never misclassifies a committed transaction as `AmbiguousCommitError`.

## 3. Oversized Binding Cache Bypass (`> 64 KiB`)

Caching prepared statements (`Map` LRU up to 200 entries) eliminates repeated SQL parsing on hot paths. However, binding a multi-megabyte tool output or conversation snapshot to a long-lived cached `StatementSync` can retain large internal parameter buffers across subsequent calls.

`HardenedSqlite` measures bound string/buffer payload bytes (`estimateBindBytes`) and routes any call exceeding `64 KiB` (`maxCachedBindBytes`) through an uncached one-shot statement, keeping resident heap flat while preserving cache hits for normal queries.

## 4. `BEGIN IMMEDIATE`, Nested `SAVEPOINT`, and `AmbiguousCommitError`

- Plain `BEGIN` (`DEFERRED`) starts a read transaction and upgrades to a write lock only on the first DML statement. If another writer committed in between, SQLite fails **immediately** with `SQLITE_BUSY_SNAPSHOT`, **completely ignoring `PRAGMA busy_timeout`**.
- `writeTransaction()` always opens top-level write transactions with `BEGIN IMMEDIATE` (respecting `busy_timeout`) and switches nested re-entrant calls to `SAVEPOINT sp_N` so helper composition never deadlocks.
- Immediately before `COMMIT`, `HardenedSqlite` sets `committing = true`. If `COMMIT` itself throws (for example, I/O error or deferred constraint violation), it raises `AmbiguousCommitError` instead of a generic error—signaling upper layers to perform an idempotent readback check rather than replaying side effects.

## 5. `node:sqlite` Null-Prototype Row Quirk

Rows returned by `node:sqlite`'s `StatementSync.get()` / `.all()` are created with `Object.create(null)` (`[Object: null prototype]`). Keep this in mind when using strict deep-equality assertions (`assert.deepStrictEqual`) or libraries that call `row.hasOwnProperty(...)` directly—use `Object.hasOwn(row, key)` or spread `{ ...row }` when plain-object prototypes are required.
