export {
  AmbiguousCommitError,
  EmptySweepRefusedError,
  HardenedSqlite,
  SQLITE_PROFILES,
  UnsupportedSqliteRuntimeError,
  estimateBindBytes,
  guardAgainstEmptySweep,
  hasSqliteWalResetFix,
  parseSqliteVersion,
  precreatePrivateDatabaseFile,
  supportsWalCheckpointNoop,
  tightenSidecarPermissions,
  verifySqliteRuntime,
  type HardenedSqliteOptions,
  type ProfileSpec,
  type SqliteProfile,
  type StatementStats,
} from "./hardened-sqlite.ts";

export {
  CommitBatcher,
  type BatcherMetrics,
  type CommitBatcherOptions,
} from "./commit-batcher.ts";

export {
  salvageCorruptDatabase,
  type SalvageOptions,
  type SalvageReport,
  type TableSalvageReport,
} from "./rowid-salvage.ts";
