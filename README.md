# sqlite-for-agents

[中文文档 (README.zh-CN.md)](./README.zh-CN.md) · [Architecture Playbook](./docs/architecture-playbook.md) · [Node SQLite Hardening](./docs/node-sqlite-hardening.md) · [Recovery & Migration](./docs/recovery-and-migration.md) · [Benchmark Report](./results/BENCHMARK_REPORT.md)

**Production SQLite architecture playbook, zero-dependency hardened `node:sqlite` recipes, and reproducible benchmarks & chaos proofs for local-first AI and Code Agents.**

> Zero `npm install`. Zero native C++ compilation (`node-gyp`). Runs directly on **Node.js `>= 22.18` / `24+`** using built-in `node:sqlite`, native TypeScript type-stripping, and `node --test`.

---

## Why This Project Exists

Across local-first AI and Code Agent architectures—from zero-DB CLI tools (`Claude Code`, `Kimi Code`, `Pi Core`) to multi-DB Rust/TS runtimes (`OpenAI Codex`, `LoopX`, `t3code`, `Agent-Deck`, `PiClaw`, `EverOS`, `Hermes`)—embedded SQLite usage swings from "never touch it" to "multi-worker transactional state machine".

Most production failures in agent storage come from the same small set of traps:

1. **Closing the last WAL handle on every CLI call** triggers `sqlite3WalClose` (full checkpoint + `fsync` + unlink), causing **3×–230× write amplification**.
2. **Writing one transaction per LLM token delta** stalls durable control planes (`485 events/s` vs **`24,101 events/s`** with bounded batch coalescing).
3. **Mixing noisy trace logs and control-plane state in one SQLite file** creates severe write-lock contention (`2.79 s` vs **`0.29 s`** with domain sharding) and lets slow readers pin unbounded `-wal` growth.
4. **Ignoring subtle `node:sqlite` & POSIX hazards**: SQLite `< 3.51.3` WAL-reset corruption, `wal_checkpoint(NOOP)` silently running `PASSIVE` on `< 3.51.0`, `0o644` `-wal`/`-shm` permission leaks under default `0o022` umask, same-process `open()`/`close()` destroying POSIX `fcntl` advisory locks, oversized (`> 64 KiB`) cached bindings, and unguarded `COMMIT` errors.
5. **No recovery plan for corrupt B-tree pages**: a single bad 4 KiB sector aborts `SELECT *` and `VACUUM INTO`, even when **99.8%** of rows are intact.

This repository packages the **decision framework**, **copy-pasteable hardened TypeScript recipes**, and **executable proofs** in one clean, zero-dependency codebase.

---

## The L0–L5 Agent Storage Ladder

```mermaid
flowchart LR
    L0["L0 Zero SQLite<br/>(JSONL / Markdown / File Locks)<br/>Single-agent stateless CLI"]
    L1["L1 Narrow Utility SQLite<br/>(OS Lock / Non-blocking Cache)<br/>busy_timeout=0 · GC index"]
    L2["L2 Rebuildable Derived Index<br/>(Markdown/JSONL = SoT)<br/>Domain-sharded WAL + FTS5"]
    L3["L3 Hybrid Local Authority<br/>(Daemon Single-Writer + JSONL)<br/>Desktop / Multi-Agent Coord"]
    L4["L4 Full Local State Machine<br/>(Hash-chain / Outbox / Workers)<br/>Strict CAS · Ambiguous Commit"]
    L5["L5 Multi-Host Cloud Authority<br/>(PostgreSQL + Redis / OLAP)<br/>Multi-tenant HA"]

    L0 -->|"Cross-process mutex / O(1) lookup"| L1
    L1 -->|"Multi-session search / projection"| L2
    L2 -->|"Desktop state / multi-agent tx"| L3
    L3 -->|"Event sourcing / outbox / strong CAS"| L4
    L4 -->|"Multi-node HA / team multi-tenancy"| L5
```

**Core industry convergence (the Hybrid Rule):**
- **Control plane / leases / outbox / search index** → Local single-writer **SQLite** (or PostgreSQL for multi-node HA).
- **Raw transcripts / streaming deltas / human-editable memory / workspaces** → **JSONL / Markdown / Blobs / Git worktrees**.
- **Plaintext credentials / API keys** → **Never in SQLite or `-wal`** (OS keychain / memory / encrypted envelope).

---

## Live Reproducible Benchmarks (`linux/x64`, Node `v22.23.3`, SQLite `3.51.3`)

Every number below is generated directly by `npm run bench` (see [results/BENCHMARK_REPORT.md](./results/BENCHMARK_REPORT.md) and [results/linux-x64.json](./results/linux-x64.json)):

| Benchmark / Chaos Proof | Baseline (Naive) | Hardened Pattern | Measured Impact |
| --- | ---: | ---: | ---: |
| **W1** Ephemeral open/close vs. persistent WAL (`FULL`, 120 writes) | `792.88 ms` (`6.61 ms/op`) | `258.95 ms` (`2.16 ms/op`) | **3.06× faster** |
| **W1** Ephemeral open/close vs. persistent WAL (`NORMAL`, 120 writes) | `754.19 ms` (`6.29 ms/op`) | `3.26 ms` (`0.027 ms/op`) | **231.28× faster** |
| **W2** Per-token tx vs. `CommitBatcher` (`authority` FULL, 300 deltas) | `618.63 ms` (`485/s`) | `12.45 ms` (`24,101/s`, 5 txs) | **49.7× faster** |
| **W2** Per-token tx vs. `CommitBatcher` (`workbench` NORMAL, 600 deltas) | `14.88 ms` (`40,335/s`) | `5.12 ms` (`117,076/s`, 10 txs) | **2.90× faster** |
| **W3** Shared single DB vs. domain sharding (120 state writes under log worker) | `2,790.92 ms` (`p99 8.32 ms`) | `285.69 ms` (`p99 4.54 ms`) | **9.77× faster total / 1.83× lower p99** |
| **W3** Slow reader pinning WAL (`TRUNCATE` blocked `busy=1`) | `5.94 MiB` pinned | Released → `0 B` | **100% WAL reclaimed** |
| **W4** 600 × 16 KiB overwrites: uncapped vs. `autocheckpoint` + `journal_size_limit` | `24.30 MiB` WAL | `3.96 MiB` (64 MiB cap) / `845 KiB` (1 MiB cap) | **6.1×–29.4× smaller WAL** |
| **X1** Cold-start storm (12 concurrent OS processes on fresh DB) | **6 / 12 failed** (`busy_timeout=0`) | **0 / 12 failed** (`busy_timeout=5000` + retry) | **100% startup success** |
| **X2** POSIX `0o600` sidecar permissions under `0o022` umask | Default leaks `0o644` | `.sqlite` / `-wal` / `-shm` all **`0o600`** | **Strict `0o600` enforced** |
| **X3** Corrupt B-tree salvage (5.88 MiB DB, 3 × 4 KiB pages wiped) | Naive `SELECT` crashes | **11,976 / 12,000 rows (`99.8%`)** in `93.96 ms` | **`99.8%` recovery, `integrity_check=ok`** |

> Want a **macOS (Apple Silicon) vs. Linux** comparison? Clone this repo on your Mac and run `npm run bench` — it writes `results/darwin-arm64.json` and updates `results/BENCHMARK_REPORT.md` automatically without storing hostnames or local paths.

---

## Four Production PRAGMA Profiles

Provided out-of-the-box by [`recipes/hardened-sqlite.ts`](./recipes/hardened-sqlite.ts):

| PRAGMA / Option | `workbench` (Desktop / UI) | `authority` (State Machine) | `large-blob` (Per-Session DB) | `probe-readonly` (Sidecar) |
| --- | --- | --- | --- | --- |
| `journal_mode` | `WAL` | `WAL` | `WAL` | Read-only (no mutation) |
| `synchronous` | `NORMAL` | **`FULL`** | `NORMAL` | N/A |
| `checkpoint_fullfsync` | `ON` | `ON` | `ON` | N/A |
| `busy_timeout` | `5000` ms | `5000` ms | `5000` ms | **`0` ms** (non-blocking) |
| `foreign_keys` | `ON` | `ON` | `ON` | N/A |
| `temp_store` | `MEMORY` | `MEMORY` | `MEMORY` | `MEMORY` |
| `journal_size_limit` | `128 MiB` | `64 MiB` | `64 MiB` | N/A |
| `auto_vacuum` | `INCREMENTAL` | `INCREMENTAL` | `INCREMENTAL` | N/A |
| `page_size` | `4096` | `4096` | **`32768`** | N/A |
| Open flags | `allowExtension: false` | `allowExtension: false` + `>=3.51.3` probe | `allowExtension: false` | `{ readOnly: true }`, `query_only=ON` |

---

## Quick Start

Requires **Node.js `>= 22.18`** (with built-in `node:sqlite`, SQLite `>= 3.51.3` recommended):

```bash
# 1. Run all 14 unit, property, and physical B-tree corruption tests (~0.3s)
npm test

# 2. Run the full W1–W4 + X1–X3 benchmark & chaos suite (~4s)
npm run bench

# Or run quick mode / individual benchmarks:
npm run bench:quick
npm run bench:w1
npm run bench:chaos
```

### Using the Zero-Dependency Recipes Directly

```ts
import {
  CommitBatcher,
  HardenedSqlite,
  guardAgainstEmptySweep,
  salvageCorruptDatabase,
} from "./recipes/index.ts";

// 1. Open a hardened authority database (WAL + FULL + 0o600 + >=3.51.3 gate + >64 KiB cache bypass)
const db = new HardenedSqlite("./agent-state.sqlite", { profile: "authority" });
db.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, body TEXT NOT NULL);");

// 2. Coalesce streaming deltas into bounded BEGIN IMMEDIATE transactions with per-event SAVEPOINT isolation
const batcher = new CommitBatcher<{ body: string }>(db, {
  maxEvents: 64,
  maxBytes: 1024 * 1024,
  maxDelayMs: 50,
  applyEvent: (conn, ev) => conn.run("INSERT INTO events (body) VALUES (?)", ev.body),
});

batcher.enqueue({ body: "step-1" });
batcher.flush();
db.close();

// 3. Rescue intact rows from a physically corrupted SQLite file via binary-search rowid bisection
const report = salvageCorruptDatabase("./corrupt.sqlite", "./recovered.sqlite");
console.log(report.totalRowsRecovered, report.targetIntegrityOk);
```

---

## Repository Structure

```text
sqlite-for-agents/
├── README.md                              # English overview & benchmark summary
├── README.zh-CN.md                        # Chinese overview & benchmark summary
├── docs/
│   ├── architecture-playbook.md           # L0–L5 decision tree, hybrid SoT rules, 12-item checklist
│   ├── node-sqlite-hardening.md           # WAL-reset gate, POSIX fcntl lock trap, 0o600, >64 KiB bypass
│   └── recovery-and-migration.md          # VACUUM INTO, binary-search rowid salvage, JSONL cutover
├── recipes/
│   ├── index.ts                           # Public barrel exports
│   ├── hardened-sqlite.ts                 # 4-profile hardened node:sqlite wrapper
│   ├── commit-batcher.ts                  # Streaming delta coalescer with SAVEPOINT isolation
│   └── rowid-salvage.ts                   # Binary-search [min(rowid), max(rowid)] page salvage engine
├── tests/
│   ├── hardened-sqlite.test.ts            # Version gates, PRAGMAs, 0o600, readOnly, ambiguous commit, empty sweep
│   ├── commit-batcher.test.ts             # Coalescing, byte limits, SAVEPOINT poison-row isolation
│   └── rowid-salvage.test.ts              # Physical 3-page B-tree corruption & >95% recovery test
├── benchmarks/
│   ├── run-all.ts                         # Unified anonymized JSON + Markdown report generator
│   ├── w1-short-conn-vs-pool.ts           # W1: Ephemeral open/close vs persistent WAL handle
│   ├── w2-delta-vs-batch.ts               # W2: Per-token tx vs CommitBatcher
│   ├── w3-single-vs-sharded-and-wal.ts    # W3: Single DB contention vs sharding + slow-reader WAL pin
│   ├── w4-wal-cap-and-checkpoint.ts       # W4: Uncapped vs autocheckpoint + journal_size_limit
│   └── x1-x3-chaos-proofs.ts              # X1 cold-start storm, X2 0o600 sidecars, X3 3-page corrupt salvage
└── results/
    ├── BENCHMARK_REPORT.md                # Latest generated Markdown report
    └── linux-x64.json                     # Anonymized raw Linux benchmark dataset
```

## License

[MIT](./LICENSE)
