# Benchmark & Chaos Proof Report (linux/x64)

- **Platform**: `linux/x64` (4 vCPU, AMD EPYC 7K62 48-Core Processor)
- **Runtime**: Node `v22.23.3` / built-in `node:sqlite` (SQLite `3.51.3`)
- **Mode**: `full` (2026-12-06)

## W1 — Ephemeral Open/Close vs. Persistent WAL Handle

| Sync Mode | Writes | Ephemeral (ms) | Persistent Pool (ms) | Speedup |
| --- | ---: | ---: | ---: | ---: |
| `FULL` | 120 | 792.88 (6.607 ms/op) | 258.95 (2.158 ms/op) | **3.06x** |
| `NORMAL` | 120 | 754.19 (6.285 ms/op) | 3.26 (0.027 ms/op) | **231.28x** |

## W2 — Per-Token Delta Transactions vs. `CommitBatcher` (64 events/tx)

| Profile | Events | Per-Event Tx (ms) | Batched (ms, txs) | Speedup |
| --- | ---: | ---: | ---: | ---: |
| `workbench` | 600 | 14.88 (40335/s) | 5.12 (10 txs, 117076/s) | **2.9x** |
| `authority` | 300 | 618.63 (485/s) | 12.45 (5 txs, 24101/s) | **49.7x** |

## W3 — Single Contended DB vs. Domain Sharding & Slow-Reader WAL Pinning

| Topology (120 state writes under noisy log worker) | p50 (ms) | p99 (ms) | Total (ms) |
| --- | ---: | ---: | ---: |
| Shared single DB (`state + logs`) | 1.874 | 8.318 | 2790.92 |
| Domain-sharded DBs (`state.sqlite` + `logs.sqlite`) | 2.267 | 4.537 | 285.69 |

- **p99 tail-latency reduction via sharding**: **1.83x**
- **Slow-reader WAL pin proof**: WAL grew to **5.94 MiB** with `TRUNCATE` blocked (`busy=1`); after releasing the reader and checkpointing, WAL shrank to **0 B**.

## W4 — Sustained Overwrites: Uncapped vs. `wal_autocheckpoint` + `journal_size_limit`

| Variant (600 x 16 KiB overwrites) | Total (ms) | Peak WAL | Final WAL |
| --- | ---: | ---: | ---: |
| `uncapped_no_autocheckpoint` | 42.23 | 24.30 MiB | 24.30 MiB |
| `native_autocheckpoint_64MiB_cap` | 123.14 | 3.96 MiB | 3.96 MiB |
| `tight_autocheckpoint_1MiB_cap` | 389.17 | 845.0 KiB | 845.0 KiB |

## X1–X3 — Chaos & Recovery Proofs

- **X1 Cold-Start Storm (12 concurrent processes on fresh DB)**:
  - Naive (`busy_timeout=0`, no retry): **6/12 failed**
  - Hardened (`busy_timeout=5000` + jittered retry): **0/12 failed**
- **X2 POSIX `0o600` Sidecar Permissions (under `0o022` umask)**:
  - `.sqlite`: `0o600`, `-wal`: `0o600`, `-shm`: `0o600` (all strict 0600: `true`)
- **X3 Corrupt B-Tree Binary-Search `rowid` Salvage**:
  - Source DB: **5.88 MiB** (12000 rows), **3 x 4 KiB pages physically corrupted**
  - Naive full-table query failed: `true`
  - Binary-search salvage recovered **11976/12000 rows (99.8%)** in **93.96 ms** (`integrity_check=ok`: `true`)
