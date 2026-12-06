import { mkdirSync, writeFileSync } from "node:fs";
import { arch, cpus, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifySqliteRuntime } from "../recipes/hardened-sqlite.ts";
import { runW1 } from "./w1-short-conn-vs-pool.ts";
import { runW2 } from "./w2-delta-vs-batch.ts";
import { runW3 } from "./w3-single-vs-sharded-and-wal.ts";
import { runW4 } from "./w4-wal-cap-and-checkpoint.ts";
import { runChaos } from "./x1-x3-chaos-proofs.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

async function main(): Promise<void> {
  const quick = process.argv.includes("--quick");
  const sqliteVersion = verifySqliteRuntime().version;
  const cpuInfo = cpus();
  const env = {
    platform: platform(),
    arch: arch(),
    cpuModel: cpuInfo[0]?.model?.trim() ?? "unknown",
    cpuCores: cpuInfo.length,
    nodeVersion: process.version,
    sqliteVersion,
    quick,
    recordedAtUtc: new Date().toISOString().slice(0, 10),
  };

  console.log(`Running sqlite-for-agents suite (${env.platform}/${env.arch}, Node ${env.nodeVersion}, SQLite ${env.sqliteVersion})...`);
  const w1 = runW1({ quick });
  console.log("  [W1] done");
  const w2 = runW2({ quick });
  console.log("  [W2] done");
  const w3 = await runW3({ quick });
  console.log("  [W3] done");
  const w4 = runW4({ quick });
  console.log("  [W4] done");
  const chaos = await runChaos({ quick });
  console.log("  [X1-X3] done");

  const payload = { env, w1, w2, w3, w4, chaos };
  const resultsDir = join(ROOT, "results");
  mkdirSync(resultsDir, { recursive: true });
  const jsonName = `${env.platform}-${env.arch}.json`;
  writeFileSync(join(resultsDir, jsonName), `${JSON.stringify(payload, null, 2)}\n`, "utf8");

  const report = `# Benchmark & Chaos Proof Report (${env.platform}/${env.arch})

- **Platform**: \`${env.platform}/${env.arch}\` (${env.cpuCores} vCPU, ${env.cpuModel})
- **Runtime**: Node \`${env.nodeVersion}\` / built-in \`node:sqlite\` (SQLite \`${env.sqliteVersion}\`)
- **Mode**: \`${quick ? "quick" : "full"}\` (${env.recordedAtUtc})

## W1 — Ephemeral Open/Close vs. Persistent WAL Handle

| Sync Mode | Writes | Ephemeral (ms) | Persistent Pool (ms) | Speedup |
| --- | ---: | ---: | ---: | ---: |
${w1.modes
  .map(
    (m) =>
      `| \`${m.synchronous}\` | ${m.writes} | ${m.ephemeralTotalMs} (${m.ephemeralMsPerWrite} ms/op) | ${m.persistentTotalMs} (${m.persistentMsPerWrite} ms/op) | **${m.speedupX}x** |`,
  )
  .join("\n")}

## W2 — Per-Token Delta Transactions vs. \`CommitBatcher\` (64 events/tx)

| Profile | Events | Per-Event Tx (ms) | Batched (ms, txs) | Speedup |
| --- | ---: | ---: | ---: | ---: |
${w2.modes
  .map(
    (m) =>
      `| \`${m.profile}\` | ${m.events} | ${m.perEventTxMs} (${m.perEventThroughput}/s) | ${m.batchedMs} (${m.batchedTxCount} txs, ${m.batchedThroughput}/s) | **${m.speedupX}x** |`,
  )
  .join("\n")}

## W3 — Single Contended DB vs. Domain Sharding & Slow-Reader WAL Pinning

| Topology (${w3.contention.stateWrites} state writes under noisy log worker) | p50 (ms) | p99 (ms) | Total (ms) |
| --- | ---: | ---: | ---: |
| Shared single DB (\`state + logs\`) | ${w3.contention.sharedDbP50Ms} | ${w3.contention.sharedDbP99Ms} | ${w3.contention.sharedDbTotalMs} |
| Domain-sharded DBs (\`state.sqlite\` + \`logs.sqlite\`) | ${w3.contention.shardedDbP50Ms} | ${w3.contention.shardedDbP99Ms} | ${w3.contention.shardedDbTotalMs} |

- **p99 tail-latency reduction via sharding**: **${w3.contention.p99ReductionX}x**
- **Slow-reader WAL pin proof**: WAL grew to **${fmtBytes(w3.slowReaderWalPin.walBytesWhileReaderPinned)}** with \`TRUNCATE\` blocked (\`busy=${w3.slowReaderWalPin.truncateBlockedBusy}\`); after releasing the reader and checkpointing, WAL shrank to **${fmtBytes(w3.slowReaderWalPin.walBytesAfterReaderReleasedAndTruncated)}**.

## W4 — Sustained Overwrites: Uncapped vs. \`wal_autocheckpoint\` + \`journal_size_limit\`

| Variant (${w4.commits} x 16 KiB overwrites) | Total (ms) | Peak WAL | Final WAL |
| --- | ---: | ---: | ---: |
${w4.variants
  .map((v) => `| \`${v.label}\` | ${v.totalMs} | ${fmtBytes(v.peakWalBytes)} | ${fmtBytes(v.finalWalBytes)} |`)
  .join("\n")}

## X1–X3 — Chaos & Recovery Proofs

- **X1 Cold-Start Storm (${chaos.x1ColdStartStorm.processes} concurrent processes on fresh DB)**:
  - Naive (\`busy_timeout=0\`, no retry): **${chaos.x1ColdStartStorm.naiveFailures}/${chaos.x1ColdStartStorm.processes} failed**
  - Hardened (\`busy_timeout=5000\` + jittered retry): **${chaos.x1ColdStartStorm.hardenedFailures}/${chaos.x1ColdStartStorm.processes} failed**
- **X2 POSIX \`0o600\` Sidecar Permissions (under \`0o022\` umask)**:
  - \`.sqlite\`: \`${chaos.x2PrivateSidecarPermissions.dbModeOctal}\`, \`-wal\`: \`${chaos.x2PrivateSidecarPermissions.walModeOctal}\`, \`-shm\`: \`${chaos.x2PrivateSidecarPermissions.shmModeOctal}\` (all strict 0600: \`${chaos.x2PrivateSidecarPermissions.allStrict0600}\`)
- **X3 Corrupt B-Tree Binary-Search \`rowid\` Salvage**:
  - Source DB: **${fmtBytes(chaos.x3CorruptPageBinarySalvage.dbSizeBytes)}** (${chaos.x3CorruptPageBinarySalvage.totalRowsBeforeCorruption} rows), **${chaos.x3CorruptPageBinarySalvage.corruptedPagesInjected} x 4 KiB pages physically corrupted**
  - Naive full-table query failed: \`${chaos.x3CorruptPageBinarySalvage.naiveSelectFailed}\`
  - Binary-search salvage recovered **${chaos.x3CorruptPageBinarySalvage.rowsRecovered}/${chaos.x3CorruptPageBinarySalvage.totalRowsBeforeCorruption} rows (${chaos.x3CorruptPageBinarySalvage.recoveryRatePct}%)** in **${chaos.x3CorruptPageBinarySalvage.salvageMs} ms** (\`integrity_check=ok\`: \`${chaos.x3CorruptPageBinarySalvage.targetIntegrityOk}\`)
`;

  writeFileSync(join(resultsDir, "BENCHMARK_REPORT.md"), report, "utf8");
  console.log(`\nSaved results/${jsonName} and results/BENCHMARK_REPORT.md`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
