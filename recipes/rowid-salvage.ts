import { existsSync, rmSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { precreatePrivateDatabaseFile, tightenSidecarPermissions } from "./hardened-sqlite.ts";

export interface TableSalvageReport {
  readonly table: string;
  readonly rowsRecovered: number;
  readonly corruptRangesSplit: number;
  readonly corruptRowsSkipped: number;
}

export interface SalvageReport {
  readonly strategy: "vacuum-into" | "binary-rowid-salvage";
  readonly tables: TableSalvageReport[];
  readonly totalRowsRecovered: number;
  readonly totalCorruptRowsSkipped: number;
  readonly targetIntegrityOk: boolean;
  readonly elapsedMs: number;
}

export interface SalvageOptions {
  /** Minimum chunk size before switching to single-rowid probing (default: 16). */
  readonly minChunkSize?: number;
  /** Skip the `VACUUM INTO` fast path and go straight to binary-search rowid salvage. */
  readonly forceBinarySalvage?: boolean;
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function isCorruptionError(err: unknown): boolean {
  const msg = String((err as { message?: string })?.message ?? err).toLowerCase();
  return (
    msg.includes("malformed") ||
    msg.includes("corrupt") ||
    msg.includes("not a database") ||
    msg.includes("file is not a database") ||
    msg.includes("disk i/o error")
  );
}

interface TableMeta {
  readonly name: string;
  readonly sql: string;
  readonly columns: string[];
  readonly hasRowid: boolean;
  readonly hasRowidAliasColumn: boolean;
}

function discoverTables(src: DatabaseSync): TableMeta[] {
  const rows = src
    .prepare(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
       ORDER BY name`,
    )
    .all() as Array<{ name: string; sql: string }>;

  const tables: TableMeta[] = [];
  for (const row of rows) {
    const info = src.prepare(`PRAGMA table_info(${quoteIdent(row.name)})`).all() as Array<{
      name: string;
      type: string;
      pk: number;
    }>;
    const columns = info.map((c) => c.name);
    if (columns.length === 0) continue;
    const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(row.sql);
    const pkCols = info.filter((c) => Number(c.pk) > 0);
    const hasIntegerPrimaryKey =
      !withoutRowid &&
      pkCols.length === 1 &&
      String(pkCols[0].type ?? "").trim().toUpperCase() === "INTEGER";
    const hasExplicitRowidName = columns.some((c) => c.toLowerCase() === "rowid");
    tables.push({
      name: row.name,
      sql: row.sql,
      columns,
      hasRowid: !withoutRowid,
      hasRowidAliasColumn: hasIntegerPrimaryKey || hasExplicitRowidName,
    });
  }
  return tables;
}

function probeRowidBounds(src: DatabaseSync, table: string): [number, number] | null {
  const q = quoteIdent(table);
  // Separate ASC/DESC LIMIT 1 queries walk only the leftmost and rightmost
  // B-tree paths in O(log N), avoiding corrupted interior/middle leaf pages
  // that break combined `SELECT MIN(rowid), MAX(rowid)` full scans.
  let lo: number | null = null;
  let hi: number | null = null;

  try {
    const first = src
      .prepare(`SELECT rowid AS __rid FROM ${q} ORDER BY rowid ASC LIMIT 1`)
      .get() as { __rid?: number | bigint } | undefined;
    if (first?.__rid !== undefined) lo = Number(first.__rid);
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
  }

  try {
    const last = src
      .prepare(`SELECT rowid AS __rid FROM ${q} ORDER BY rowid DESC LIMIT 1`)
      .get() as { __rid?: number | bigint } | undefined;
    if (last?.__rid !== undefined) hi = Number(last.__rid);
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
  }

  if (lo !== null && hi !== null) {
    return [lo, hi];
  }

  // Fallback when even an extreme edge page is damaged: exponential probe with explicit alias.
  let probe = lo ?? 1;
  let maxSeen = hi ?? lo ?? 0;
  let foundAny = lo !== null || hi !== null;
  while (probe < 1_000_000_000) {
    try {
      const hit = src
        .prepare(`SELECT rowid AS __rid FROM ${q} WHERE rowid >= ? LIMIT 1`)
        .get(probe) as { __rid?: number | bigint } | undefined;
      if (!hit || hit.__rid === undefined) break;
      const rid = Number(hit.__rid);
      foundAny = true;
      if (lo === null || rid < lo) lo = rid;
      if (rid > maxSeen) maxSeen = rid;
      probe = Math.max(probe * 2, rid + 1);
    } catch (err) {
      if (!isCorruptionError(err)) throw err;
      probe *= 2;
    }
  }
  return foundAny ? [lo ?? 1, Math.max(maxSeen, probe)] : null;
}

/**
 * Clean-room binary-search `[min(rowid), max(rowid)]` SQLite salvage engine.
 *
 * When a SQLite database suffers B-tree page corruption (disk glitch, bad sector,
 * interrupted sync), standard `SELECT *` or `VACUUM INTO` aborts on the first
 * damaged page. This routine recursively bisects the `rowid` space down to
 * `minChunkSize` (default 16) and probes leaf cells individually, recovering
 * every intact row outside the damaged B-tree pages into a clean target database.
 */
export function salvageCorruptDatabase(
  corruptPath: string,
  targetPath: string,
  options: SalvageOptions = {},
): SalvageReport {
  const startMs = performance.now();
  const minChunkSize = Math.max(1, options.minChunkSize ?? 16);

  if (existsSync(targetPath)) {
    rmSync(targetPath, { force: true });
    rmSync(`${targetPath}-wal`, { force: true });
    rmSync(`${targetPath}-shm`, { force: true });
  }

  // Fast path: try `VACUUM INTO` first unless caller explicitly demands binary salvage.
  if (!options.forceBinarySalvage) {
    const quickSrc = new DatabaseSync(corruptPath, { readOnly: true, allowExtension: false });
    try {
      const check = quickSrc.prepare("PRAGMA quick_check(1)").get() as Record<string, string>;
      if (Object.values(check)[0] === "ok") {
        precreatePrivateDatabaseFile(targetPath);
        quickSrc.prepare("VACUUM INTO ?").run(targetPath);
        tightenSidecarPermissions(targetPath);
        const verify = new DatabaseSync(targetPath, { readOnly: true, allowExtension: false });
        try {
          const tables = discoverTables(verify);
          const reports: TableSalvageReport[] = tables.map((t) => {
            const c = verify.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(t.name)}`).get() as {
              n: number;
            };
            return {
              table: t.name,
              rowsRecovered: Number(c.n),
              corruptRangesSplit: 0,
              corruptRowsSkipped: 0,
            };
          });
          const totalRowsRecovered = reports.reduce((acc, r) => acc + r.rowsRecovered, 0);
          return {
            strategy: "vacuum-into",
            tables: reports,
            totalRowsRecovered,
            totalCorruptRowsSkipped: 0,
            targetIntegrityOk: true,
            elapsedMs: performance.now() - startMs,
          };
        } finally {
          verify.close();
        }
      }
    } catch {
      // Fall through to binary-search rowid salvage.
      rmSync(targetPath, { force: true });
    } finally {
      quickSrc.close();
    }
  }

  // Binary-search rowid salvage path.
  const src = new DatabaseSync(corruptPath, { readOnly: true, allowExtension: false });
  precreatePrivateDatabaseFile(targetPath);
  const dst = new DatabaseSync(targetPath, { allowExtension: false });
  try {
    dst.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = OFF;");

    const tables = discoverTables(src);
    const tableReports: TableSalvageReport[] = [];

    for (const table of tables) {
      dst.exec(table.sql);
      const qTable = quoteIdent(table.name);
      const colList = table.columns.map(quoteIdent).join(", ");
      const placeholders = table.columns.map(() => "?").join(", ");

      let rowsRecovered = 0;
      let corruptRangesSplit = 0;
      let corruptRowsSkipped = 0;

      if (!table.hasRowid) {
        // WITHOUT ROWID tables have no implicit rowid; attempt single full scan.
        try {
          const rows = src.prepare(`SELECT ${colList} FROM ${qTable}`).all() as Array<
            Record<string, SQLInputValue>
          >;
          const insert = dst.prepare(`INSERT OR IGNORE INTO ${qTable} (${colList}) VALUES (${placeholders})`);
          dst.exec("BEGIN IMMEDIATE;");
          try {
            for (const row of rows) {
              insert.run(...table.columns.map((c) => row[c] ?? null));
              rowsRecovered += 1;
            }
            dst.exec("COMMIT;");
          } catch (e) {
            dst.exec("ROLLBACK;");
            throw e;
          }
        } catch (err) {
          if (!isCorruptionError(err)) throw err;
          corruptRowsSkipped += 1;
        }
        tableReports.push({ table: table.name, rowsRecovered, corruptRangesSplit, corruptRowsSkipped });
        continue;
      }

      const bounds = probeRowidBounds(src, table.name);
      if (!bounds) {
        tableReports.push({ table: table.name, rowsRecovered: 0, corruptRangesSplit: 0, corruptRowsSkipped: 0 });
        continue;
      }

      const selectRange = src.prepare(
        `SELECT rowid AS __salvage_rowid, ${colList} FROM ${qTable} WHERE rowid BETWEEN ? AND ?`,
      );
      const selectOne = src.prepare(
        `SELECT rowid AS __salvage_rowid, ${colList} FROM ${qTable} WHERE rowid = ?`,
      );
      const hasExplicitRowidCol = table.hasRowidAliasColumn;
      const insertSql = hasExplicitRowidCol
        ? `INSERT OR IGNORE INTO ${qTable} (${colList}) VALUES (${placeholders})`
        : `INSERT OR IGNORE INTO ${qTable} (rowid, ${colList}) VALUES (?, ${placeholders})`;
      const insertStmt = dst.prepare(insertSql);

      const writeRows = (rows: Array<Record<string, SQLInputValue>>): void => {
        if (rows.length === 0) return;
        dst.exec("BEGIN IMMEDIATE;");
        try {
          for (const row of rows) {
            const vals = table.columns.map((c) => row[c] ?? null);
            if (hasExplicitRowidCol) {
              insertStmt.run(...vals);
            } else {
              insertStmt.run(row.__salvage_rowid ?? null, ...vals);
            }
            rowsRecovered += 1;
          }
          dst.exec("COMMIT;");
        } catch (err) {
          dst.exec("ROLLBACK;");
          throw err;
        }
      };

      const salvageRange = (lo: number, hi: number): void => {
        if (lo > hi) return;
        try {
          const rows = selectRange.all(lo, hi) as Array<Record<string, SQLInputValue>>;
          writeRows(rows);
          return;
        } catch (err) {
          if (!isCorruptionError(err)) throw err;
        }

        const span = hi - lo + 1;
        if (span > minChunkSize) {
          corruptRangesSplit += 1;
          const mid = Math.floor((lo + hi) / 2);
          salvageRange(lo, mid);
          salvageRange(mid + 1, hi);
          return;
        }

        // Leaf range: probe individual rowids to save every intact neighbor cell.
        const recoveredLeaf: Array<Record<string, SQLInputValue>> = [];
        for (let rid = lo; rid <= hi; rid += 1) {
          try {
            const row = selectOne.get(rid) as Record<string, SQLInputValue> | undefined;
            if (row) recoveredLeaf.push(row);
          } catch (err) {
            if (!isCorruptionError(err)) throw err;
            corruptRowsSkipped += 1;
          }
        }
        writeRows(recoveredLeaf);
      };

      salvageRange(bounds[0], bounds[1]);
      tableReports.push({ table: table.name, rowsRecovered, corruptRangesSplit, corruptRowsSkipped });
    }

    // Re-create secondary indexes and triggers cleanly after rows are loaded.
    const secondaryObjects = src
      .prepare(
        `SELECT sql FROM sqlite_master
         WHERE type IN ('index', 'trigger', 'view') AND sql IS NOT NULL
         ORDER BY type, name`,
      )
      .all() as Array<{ sql: string }>;
    for (const obj of secondaryObjects) {
      try {
        dst.exec(obj.sql);
      } catch {
        // Skip broken or incompatible index/trigger definitions best-effort.
      }
    }

    const integrityRow = dst.prepare("PRAGMA integrity_check;").get() as Record<string, string>;
    const targetIntegrityOk = Object.values(integrityRow)[0] === "ok";
    tightenSidecarPermissions(targetPath);

    return {
      strategy: "binary-rowid-salvage",
      tables: tableReports,
      totalRowsRecovered: tableReports.reduce((acc, r) => acc + r.rowsRecovered, 0),
      totalCorruptRowsSkipped: tableReports.reduce((acc, r) => acc + r.corruptRowsSkipped, 0),
      targetIntegrityOk,
      elapsedMs: performance.now() - startMs,
    };
  } finally {
    src.close();
    dst.close();
  }
}
