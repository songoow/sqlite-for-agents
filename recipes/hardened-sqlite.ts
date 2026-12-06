import { chmodSync, closeSync, constants as fsConstants, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

export type SqliteProfile = "workbench" | "authority" | "large-blob" | "probe-readonly";

export interface ProfileSpec {
  readonly readOnly: boolean;
  readonly journalMode?: "WAL";
  readonly synchronous?: "NORMAL" | "FULL";
  readonly checkpointFullfsync?: boolean;
  readonly busyTimeoutMs: number;
  readonly foreignKeys?: boolean;
  readonly tempStore: "MEMORY";
  readonly journalSizeLimitBytes?: number;
  readonly autoVacuum?: "INCREMENTAL";
  readonly pageSizeBytes?: number;
  readonly cacheSizeKiB?: number;
  readonly walAutocheckpointFrames?: number;
  readonly queryOnly?: boolean;
}

export const SQLITE_PROFILES: Readonly<Record<SqliteProfile, ProfileSpec>> = Object.freeze({
  workbench: Object.freeze({
    readOnly: false,
    journalMode: "WAL",
    synchronous: "NORMAL",
    checkpointFullfsync: true,
    busyTimeoutMs: 5_000,
    foreignKeys: true,
    tempStore: "MEMORY",
    journalSizeLimitBytes: 128 * 1024 * 1024,
    autoVacuum: "INCREMENTAL",
    cacheSizeKiB: 16_000,
    walAutocheckpointFrames: 1_000,
  }),
  authority: Object.freeze({
    readOnly: false,
    journalMode: "WAL",
    synchronous: "FULL",
    checkpointFullfsync: true,
    busyTimeoutMs: 5_000,
    foreignKeys: true,
    tempStore: "MEMORY",
    journalSizeLimitBytes: 64 * 1024 * 1024,
    autoVacuum: "INCREMENTAL",
    walAutocheckpointFrames: 1_000,
  }),
  "large-blob": Object.freeze({
    readOnly: false,
    journalMode: "WAL",
    synchronous: "NORMAL",
    checkpointFullfsync: true,
    busyTimeoutMs: 5_000,
    foreignKeys: true,
    tempStore: "MEMORY",
    journalSizeLimitBytes: 64 * 1024 * 1024,
    autoVacuum: "INCREMENTAL",
    pageSizeBytes: 32_768,
    cacheSizeKiB: 16_000,
    walAutocheckpointFrames: 1_000,
  }),
  "probe-readonly": Object.freeze({
    readOnly: true,
    busyTimeoutMs: 0,
    tempStore: "MEMORY",
    queryOnly: true,
  }),
});

export interface HardenedSqliteOptions {
  readonly profile?: SqliteProfile;
  readonly skipVersionGate?: boolean;
  readonly maxCachedStatements?: number;
  readonly maxCachedBindBytes?: number;
  readonly walAutocheckpointFrames?: number;
  readonly journalSizeLimitBytes?: number;
  readonly busyTimeoutMs?: number;
}

export class AmbiguousCommitError extends Error {
  readonly causeError: unknown;
  constructor(message: string, causeError: unknown) {
    super(message);
    this.name = "AmbiguousCommitError";
    this.causeError = causeError;
  }
}

export class EmptySweepRefusedError extends Error {
  readonly label: string;
  readonly existingCount: number;
  constructor(label: string, existingCount: number) {
    super(
      `Refusing empty sweep for "${label}": incoming set is empty while ${existingCount} persisted rows exist.`,
    );
    this.name = "EmptySweepRefusedError";
    this.label = label;
    this.existingCount = existingCount;
  }
}

export class UnsupportedSqliteRuntimeError extends Error {
  readonly sqliteVersion: string;
  constructor(sqliteVersion: string, detail: string) {
    super(`Unsupported SQLite runtime (${sqliteVersion}): ${detail}`);
    this.name = "UnsupportedSqliteRuntimeError";
    this.sqliteVersion = sqliteVersion;
  }
}

/**
 * Parse a SQLite version string (`X.Y.Z`) into a numeric triple.
 */
export function parseSqliteVersion(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Verify that SQLite includes the WAL-reset corruption fix:
 * - >= 3.51.3 (mainline fix)
 * - 3.50.x >= 3.50.7 (3.50 backport)
 * - 3.44.x >= 3.44.6 (3.44 LTS backport)
 */
export function hasSqliteWalResetFix(version: string): boolean {
  const parsed = parseSqliteVersion(version);
  if (!parsed) return false;
  const [major, minor, patch] = parsed;
  if (major > 3) return true;
  if (major < 3) return false;
  if (minor > 51) return true;
  if (minor === 51) return patch >= 3;
  if (minor === 50) return patch >= 7;
  if (minor === 44) return patch >= 6;
  return false;
}

/**
 * Returns true if SQLite supports `PRAGMA wal_checkpoint(NOOP)` (>= 3.51.0).
 * Older SQLite releases silently treat unrecognized modes such as `NOOP` as `PASSIVE`.
 */
export function supportsWalCheckpointNoop(version: string): boolean {
  const parsed = parseSqliteVersion(version);
  if (!parsed) return false;
  const [major, minor] = parsed;
  return major > 3 || (major === 3 && minor >= 51);
}

let cachedRuntimeCheck: { version: string } | null = null;

/**
 * Run a one-time in-memory probe verifying:
 * 1. SQLite version includes the WAL-reset fix, and
 * 2. Prepared statements fail immediately after `db.close()`.
 */
export function verifySqliteRuntime(): { version: string } {
  if (cachedRuntimeCheck) return cachedRuntimeCheck;
  const probe = new DatabaseSync(":memory:", { allowExtension: false });
  let version = "unknown";
  let stmt: StatementSync;
  try {
    const row = probe.prepare("SELECT sqlite_version() AS v").get() as { v: string };
    version = String(row?.v ?? "unknown");
    if (!hasSqliteWalResetFix(version)) {
      throw new UnsupportedSqliteRuntimeError(
        version,
        "requires SQLite >= 3.51.3 (or backport 3.50.7+ / 3.44.6+) for the WAL-reset fix.",
      );
    }
    stmt = probe.prepare("SELECT 1 AS ok");
  } finally {
    probe.close();
  }

  let rejectedAfterClose = false;
  try {
    stmt.get();
  } catch {
    rejectedAfterClose = true;
  }
  if (!rejectedAfterClose) {
    throw new UnsupportedSqliteRuntimeError(
      version,
      "prepared statements remained callable after DatabaseSync.close().",
    );
  }

  cachedRuntimeCheck = { version };
  return cachedRuntimeCheck;
}

/**
 * Pre-create the database file with 0o600 permissions BEFORE opening SQLite.
 * Strictly closes the pre-created fd BEFORE `new DatabaseSync()` so POSIX
 * fcntl advisory locks held by SQLite are never disturbed.
 */
export function precreatePrivateDatabaseFile(filePath: string): void {
  if (filePath === ":memory:" || process.platform === "win32") return;
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const fd = openSync(filePath, fsConstants.O_CREAT | fsConstants.O_RDWR, 0o600);
  closeSync(fd);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on filesystems without POSIX mode bits.
  }
}

/**
 * Tighten permissions on live `.sqlite`, `-wal`, and `-shm` files using
 * path-level `chmodSync` ONLY (never `open()`/`close()`, which would drop
 * POSIX `fcntl` advisory locks across the entire process).
 */
export function tightenSidecarPermissions(filePath: string): void {
  if (filePath === ":memory:" || process.platform === "win32") return;
  for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    try {
      chmodSync(candidate, 0o600);
    } catch {
      // Sidecar may not exist yet or filesystem may not support chmod.
    }
  }
}

/**
 * Refuse accidental catastrophic deletion when an upstream list call returns 0
 * items while persisted rows exist.
 */
export function guardAgainstEmptySweep(
  incomingCount: number,
  existingCount: number,
  label: string,
): void {
  if (incomingCount === 0 && existingCount > 0) {
    throw new EmptySweepRefusedError(label, existingCount);
  }
}

export function estimateBindBytes(params: readonly SQLInputValue[]): number {
  let total = 0;
  for (const val of params) {
    if (typeof val === "string") {
      total += Buffer.byteLength(val, "utf8");
    } else if (val instanceof Uint8Array || ArrayBuffer.isView(val)) {
      total += val.byteLength;
    } else if (val instanceof ArrayBuffer) {
      total += val.byteLength;
    }
  }
  return total;
}

export interface StatementStats {
  cacheHits: number;
  cacheMisses: number;
  oversizeBypasses: number;
  evictions: number;
  cachedSize: number;
}

export class HardenedSqlite {
  readonly filePath: string;
  readonly profile: SqliteProfile;
  readonly db: DatabaseSync;
  readonly sqliteVersion: string;
  private readonly maxCachedStatements: number;
  private readonly maxCachedBindBytes: number;
  private readonly stmtCache = new Map<string, StatementSync>();
  private txDepth = 0;
  private savepointSeq = 0;
  private closed = false;
  private stats = {
    cacheHits: 0,
    cacheMisses: 0,
    oversizeBypasses: 0,
    evictions: 0,
  };

  constructor(filePath: string, options: HardenedSqliteOptions = {}) {
    this.filePath = filePath;
    this.profile = options.profile ?? "authority";
    this.maxCachedStatements = options.maxCachedStatements ?? 200;
    this.maxCachedBindBytes = options.maxCachedBindBytes ?? 64 * 1024;

    if (!options.skipVersionGate) {
      this.sqliteVersion = verifySqliteRuntime().version;
    } else {
      this.sqliteVersion = "unchecked";
    }

    const spec = SQLITE_PROFILES[this.profile];
    if (!spec.readOnly) {
      precreatePrivateDatabaseFile(filePath);
    }

    this.db = new DatabaseSync(filePath, {
      readOnly: spec.readOnly,
      allowExtension: false,
    });

    try {
      if (this.sqliteVersion === "unchecked") {
        const row = this.db.prepare("SELECT sqlite_version() AS v").get() as { v: string };
        (this as { sqliteVersion: string }).sqliteVersion = String(row?.v ?? "unknown");
      }
      this.applyPragmas(spec, options);
      if (!spec.readOnly) {
        tightenSidecarPermissions(filePath);
      }
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private applyPragmas(spec: ProfileSpec, options: HardenedSqliteOptions): void {
    const busyTimeoutMs = options.busyTimeoutMs ?? spec.busyTimeoutMs;
    this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))};`);
    this.db.exec(`PRAGMA temp_store = ${spec.tempStore};`);

    if (spec.readOnly) {
      if (spec.queryOnly) {
        this.db.exec("PRAGMA query_only = ON;");
      }
      return;
    }

    // page_size and auto_vacuum take effect only on a freshly created empty database.
    const pageCountRow = this.db.prepare("PRAGMA page_count;").get() as { page_count: number };
    if (pageCountRow?.page_count === 0) {
      if (spec.pageSizeBytes) {
        this.db.exec(`PRAGMA page_size = ${spec.pageSizeBytes};`);
      }
      if (spec.autoVacuum) {
        this.db.exec(`PRAGMA auto_vacuum = ${spec.autoVacuum};`);
      }
    }

    if (spec.journalMode) {
      this.db.exec(`PRAGMA journal_mode = ${spec.journalMode};`);
    }
    if (spec.synchronous) {
      this.db.exec(`PRAGMA synchronous = ${spec.synchronous};`);
    }
    if (spec.checkpointFullfsync) {
      this.db.exec("PRAGMA checkpoint_fullfsync = ON;");
    }
    if (spec.foreignKeys) {
      this.db.exec("PRAGMA foreign_keys = ON;");
    }
    const journalSizeLimit = options.journalSizeLimitBytes ?? spec.journalSizeLimitBytes;
    if (journalSizeLimit !== undefined) {
      this.db.exec(`PRAGMA journal_size_limit = ${Math.trunc(journalSizeLimit)};`);
    }
    if (spec.cacheSizeKiB !== undefined) {
      this.db.exec(`PRAGMA cache_size = -${Math.abs(Math.trunc(spec.cacheSizeKiB))};`);
    }
    const autocheckpoint = options.walAutocheckpointFrames ?? spec.walAutocheckpointFrames;
    if (autocheckpoint !== undefined) {
      this.db.exec(`PRAGMA wal_autocheckpoint = ${Math.max(0, Math.trunc(autocheckpoint))};`);
    }
  }

  private acquireStatement(sql: string, params: readonly SQLInputValue[]): StatementSync {
    this.assertOpen();
    if (
      this.maxCachedStatements <= 0 ||
      estimateBindBytes(params) > this.maxCachedBindBytes
    ) {
      this.stats.oversizeBypasses += 1;
      return this.db.prepare(sql);
    }

    const existing = this.stmtCache.get(sql);
    if (existing) {
      // Refresh LRU order.
      this.stmtCache.delete(sql);
      this.stmtCache.set(sql, existing);
      this.stats.cacheHits += 1;
      return existing;
    }

    const stmt = this.db.prepare(sql);
    if (this.stmtCache.size >= this.maxCachedStatements) {
      const oldestKey = this.stmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.stmtCache.delete(oldestKey);
        this.stats.evictions += 1;
      }
    }
    this.stmtCache.set(sql, stmt);
    this.stats.cacheMisses += 1;
    return stmt;
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
    const stmt = this.acquireStatement(sql, params);
    return stmt.run(...params);
  }

  get<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T | undefined {
    const stmt = this.acquireStatement(sql, params);
    return stmt.get(...params) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T[] {
    const stmt = this.acquireStatement(sql, params);
    return stmt.all(...params) as T[];
  }

  exec(sql: string): void {
    this.assertOpen();
    this.db.exec(sql);
  }

  /**
   * Synchronous write transaction using `BEGIN IMMEDIATE` at depth 0 and
   * `SAVEPOINT` for nested re-entrant calls. Throws `AmbiguousCommitError` if
   * `COMMIT` itself fails so callers perform readback instead of blind replay.
   */
  writeTransaction<T>(fn: () => T): T {
    this.assertOpen();
    if (this.txDepth > 0) {
      const sp = `sp_${++this.savepointSeq}`;
      this.db.exec(`SAVEPOINT ${sp};`);
      this.txDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
        } catch {
          // Outer transaction rollback will clean up if SQLite aborted the tx.
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    this.db.exec("BEGIN IMMEDIATE;");
    this.txDepth = 1;
    let committing = false;
    try {
      const result = fn();
      committing = true;
      this.db.exec("COMMIT;");
      this.txDepth = 0;
      // Tighten sidecar permissions OUTSIDE commit handling so a filesystem
      // chmod quirk can never misclassify a committed transaction as ambiguous.
      tightenSidecarPermissions(this.filePath);
      return result;
    } catch (err) {
      if (committing) {
        this.txDepth = 0;
        try {
          this.db.exec("ROLLBACK;");
        } catch {
          // Transaction may already have committed or rolled back.
        }
        throw new AmbiguousCommitError(
          "SQLite COMMIT threw an error; transaction outcome is ambiguous. Verify via readback before retrying.",
          err,
        );
      }
      this.txDepth = 0;
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore secondary rollback error.
      }
      throw err;
    }
  }

  statementStats(): StatementStats {
    return {
      ...this.stats,
      cachedSize: this.stmtCache.size,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stmtCache.clear();
    this.db.close();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("HardenedSqlite instance is already closed.");
    }
  }
}
