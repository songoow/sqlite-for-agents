# Online Backup, Corrupt B-Tree Salvage, and Migration Patterns

Local-first agents run on laptops, desktops, and ephemeral containers where sleep/wake cycles, hard resets, full disks, and bad sectors happen in real life. Never assume a SQLite file is immune to corruption or bad upstream syncs.

## 1. Tiered Response to Database Corruption

Distinguish **derived/rebuildable caches** from **authoritative state**:

1. **Derived indexes / search caches (`L2`)**: Run `PRAGMA quick_check(1)` on startup. If it fails, move the broken files aside (`.corrupt.<ts>`) and rebuild cleanly from Markdown/JSONL source files.
2. **Authoritative local databases (`L3`/`L4`)**:
   - **Tier 1 (Healthy or minor logical issue)**: Create a clean compacted copy via `VACUUM INTO ?` (transactional, online-safe, never copies a half-written WAL frame).
   - **Tier 2 (Physical B-tree page corruption)**: When `VACUUM INTO` and `SELECT *` fail with `database disk image is malformed`, run **binary-search `[min(rowid), max(rowid)]` salvage** ([`recipes/rowid-salvage.ts`](../recipes/rowid-salvage.ts)).

## 2. How Binary-Search `rowid` Salvage Works (and Three Real Pitfalls)

When 1–3 pages in the middle of a multi-megabyte SQLite table are physically damaged, a full table scan aborts on the first corrupted page—losing 100% of remaining rows.

`salvageCorruptDatabase()` isolates the damaged B-tree pages in $O(k \log N)$ probes:

1. **O(log N) boundary discovery without full-table scan**:
   - *Pitfall #1*: `SELECT MIN(rowid), MAX(rowid) FROM t` runs a full table scan when combined and crashes immediately on *any* middle corrupt page!
   - *Fix*: Run two separate edge lookups: `SELECT rowid AS __rid FROM t ORDER BY rowid ASC LIMIT 1` and `ORDER BY rowid DESC LIMIT 1`, walking only the leftmost and rightmost B-tree paths (with exponential probing fallback if an edge page itself is damaged).
2. **Explicit `AS __rid` aliasing & `INTEGER PRIMARY KEY` column handling**:
   - *Pitfall #2*: In SQLite, if a table declares `id INTEGER PRIMARY KEY`, `SELECT rowid FROM t` returns the column key named **`id`**, not `rowid`! Reading `row.rowid` silently yields `undefined` → `NaN`. Always alias `SELECT rowid AS __rid`.
   - *Pitfall #3*: Inserting into `(rowid, id, ...)` when `id` is an `INTEGER PRIMARY KEY` alias fails with a duplicate column error. Detect single-column `INTEGER` primary keys via `PRAGMA table_info` and insert using the table's declared column list directly.
3. **Recursive range bisection down to `minChunkSize = 16`**:
   - Try bulk reading `WHERE rowid BETWEEN lo AND hi` and writing the chunk inside one target `BEGIN IMMEDIATE` transaction.
   - If SQLite throws a corruption error and `hi - lo + 1 > 16`, bisect at `mid = Math.floor((lo + hi) / 2)` and recurse on `[lo, mid]` and `[mid + 1, hi]`.
   - At leaf chunks (`<= 16`), probe each `rowid` individually so intact rows sitting immediately adjacent to a damaged cell are still rescued.
4. **Re-create secondary indexes & verify**: Reapply indexes/triggers/views from `sqlite_master`, tighten `0o600` permissions, and verify `PRAGMA integrity_check = ok`.

In our **X3 chaos proof**, physically wiping **3 × 4 KiB pages** across a **5.88 MiB / 12,000-row** database broke standard queries completely, while binary-search salvage recovered **11,976 / 12,000 rows (`99.8%`) in `93.96 ms`** into a clean database passing `PRAGMA integrity_check`.

## 3. Online Backup Rules (Before Destructive Migrations)

- Prefer **`VACUUM INTO ?`** over raw filesystem copy (`cp` / `fs.copyFileSync`): copying `.sqlite` without atomically snapshotting `-wal` produces torn backups, and opening a live DB file in the same process breaks POSIX `fcntl` locks.
- Verify the backup file with `PRAGMA integrity_check` before executing destructive `ALTER` / table-rebuild migrations.
- On Linux Btrfs filesystems, apply `chattr +C` (`No_COW`) on the database directory *before* creating the database file to avoid severe copy-on-write fragmentation under WAL churn.

## 4. Clean JSONL → SQLite Cutover (No Long-Lived Dual Writes)

When migrating an existing agent from JSONL files to SQLite, **do not keep live dual-writes running across both stores**: partial failures between file append and SQLite commit create permanent divergence.

Use a clean 3-step cutover:
1. **Immutable selector / cutover marker**: Record the cutover offset/epoch once.
2. **Dual-Read, Single-Write**: Read historical prefix from legacy JSONL (read-only) + read/write all new events exclusively in SQLite.
3. **One-time verified backfill**: Import legacy JSONL records idempotently into SQLite, verify row counts/digests, then archive the legacy JSONL out of the hot path.
