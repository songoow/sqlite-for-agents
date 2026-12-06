# SQLite Architecture Playbook for Local-First AI & Code Agents

This guide synthesizes recurring persistence patterns across modern Code Agent and local-first multi-agent systems into an actionable decision framework.

## 1. Decision Tree: Should Your Agent Use SQLite?

```mermaid
flowchart TD
    Q1{"Need multi-host active writers,<br/>cross-machine leases, or team multi-tenancy?"}
    Q1 -->|"Yes"| PG["L5: PostgreSQL (FOR UPDATE SKIP LOCKED / xid8)<br/>+ Redis CAS + OLAP store<br/>Keep local SQLite only as non-blocking cache (busy_timeout=0)"]
    Q1 -->|"No (single machine / local-first)"| Q2{"Single-agent linear/tree sessions only,<br/>no cross-session search, outbox, or multi-agent coordination?"}
    Q2 -->|"Yes"| ZERO["L0: Zero SQLite<br/>Append-only JSONL (fsync + torn-tail tolerant)<br/>+ atomic rename JSON + Markdown"]
    Q2 -->|"No"| Q3{"Need human-editable memory, git-diffable rules,<br/>or immutable audit transcripts?"}
    Q3 -->|"Yes"| HYB["L2 / L3: Hybrid Dual-Track (Recommended default)<br/>Markdown/JSONL for immutable evidence & human memory<br/>+ Domain-sharded WAL SQLite for control plane, leases, FTS5, outbox"]
    Q3 -->|"No (rich desktop UI or strict local state machine)"| AUTH["L4: Single-Writer Authoritative SQLite<br/>Daemon owns all writes + read-only pool + bounded commit batching"]
```

## 2. Three Orthogonal Variables That Decide Your Architecture

1. **Process topology**
   - *Stateless multi-instance CLI* (multiple terminals spawned independently): file locks and append-only JSONL avoid cross-process SQLite lock storms during cold start (see `X1` in our benchmark suite).
   - *Single-writer desktop/local daemon*: one daemon process owns the write handle; UIs, CLIs, and hooks talk to it over local IPC (UDS, Named Pipe, stdio, localhost HTTP).
   - *Multi-host cloud workers*: move authoritative coordination to PostgreSQL and demote local SQLite to a disposable, non-blocking read/dedup cache.
2. **State & coordination semantics**
   - Linear single-agent transcripts fit append-only JSONL cleanly.
   - Once you introduce **multi-agent task leases, CAS generation checks, transactional outbox, cross-session FTS5 search, or crash-idempotent settlement**, multi-file JSON + directory locks routinely suffer partial writes and split-brain races.
3. **Human readability vs. query latency**
   - Rules (`AGENTS.md`), curated memory (`MEMORY.md`), and raw audit traces belong in plain files so operators can inspect, diff, and version-control them.
   - Sub-millisecond filtering, atomic state transitions, and rebuildable indexes belong in SQLite.

## 3. Domain Sharding: Stop Putting Everything in One `.sqlite` File

Because SQLite allows **one active writer per database file**, mixing high-frequency noisy telemetry with latency-sensitive control-plane commits causes lock-wait amplification (demonstrated live in **W3**, where isolating `logs.sqlite` from `state.sqlite` cut total state-write wall-clock time by **9.77×** and p99 latency by **1.83×**).

At minimum, separate local databases by write profile and lifecycle:

1. **Control-plane / authority DB (`state.sqlite`)** — low-volume, high-value transactions (`synchronous=FULL` or `NORMAL`, `BEGIN IMMEDIATE`, strict schema & backups).
2. **High-frequency log / trace DB (`logs.sqlite`)** — append-heavy, bounded retention, `auto_vacuum=INCREMENTAL`, expendable on corruption.
3. **Derived / rebuildable cache DB (`index.sqlite`)** — FTS5 indexes, file hashes, scan caches; `quick_check` failure triggers wipe-and-rebuild without losing source truth.

For very large per-session payloads (e.g., serialized Protobuf/JSON turn snapshots), a **one-DB-per-session** topology paired with `page_size=32768` isolates write locks per conversation and cuts overflow pages, with a lightweight summary DB for sidebar listings.

## 4. Twelve Production-Verified Engineering Rules

1. **Enforce an engine version gate at startup**: require SQLite `>= 3.51.3` (or backported `3.50.7+` / `3.44.6+`) to avoid the WAL-reset corruption bug, and set `allowExtension: false` on every handle.
2. **Default to a single-writer daemon**: eliminate multi-process write contention instead of piling up retry loops; guard startup migrations with an external lock or dedicated lock DB (`BEGIN EXCLUSIVE`).
3. **Keep handles warm in a daemon**: never open and close the last WAL connection per write (**W1**: `3.06×` faster under `FULL`, `231×` faster under `NORMAL`).
4. **Always open write transactions with `BEGIN IMMEDIATE`**: prevents `DEFERRED` read-to-write upgrade deadlocks (`SQLITE_BUSY_SNAPSHOT`) that ignore `busy_timeout`. Never `await` network/LLM I/O inside a transaction.
5. **Coalesce high-frequency streaming deltas**: never commit per token (**W2**: `49.7×` speedup under `FULL` with 64-event `CommitBatcher` windows + per-event `SAVEPOINT` isolation).
6. **Transactional Outbox in one commit**: write the idempotency receipt, state transition, local projection, and outbox row inside a single `BEGIN IMMEDIATE` transaction; execute external side effects (LLM calls, webhooks, chat notifications) asynchronously from the outbox.
7. **Bound WAL growth and avoid slow pinned readers**: set `journal_size_limit` (`64–128 MiB`) and keep read transactions short (**W3** proves an idle open read snapshot pins `-wal` indefinitely and blocks `TRUNCATE`).
8. **Isolate read-only probes**: open sidecar readers with `{ readOnly: true }`, `PRAGMA query_only = ON`, and `PRAGMA busy_timeout = 0` so monitoring never stalls writers.
9. **Keep credentials out of SQLite and enforce `0o600`**: pre-create the `.sqlite` file as `0o600` before opening and tighten `.sqlite` / `-wal` / `-shm` via path-level `chmodSync` (**X2**).
10. **Treat `COMMIT` failure as `ambiguous`, never blindly retry**: distinguish pre-commit rollback errors from `COMMIT` failures (`AmbiguousCommitError`) and verify via readback on an idempotent operation ID.
11. **Guard against catastrophic empty sweeps**: refuse wholesale table clears when an upstream API/discovery call unexpectedly returns 0 items while persisted rows exist (`EmptySweepRefusedError`).
12. **Plan for recovery & clean cutovers**: back up with `VACUUM INTO`, keep a binary-search `rowid` salvage tool ready for corrupt B-tree pages (**X3**: `99.8%` recovery), and migrate from JSONL using *Dual-Read / Single-Write* rather than long-lived dual writes.
