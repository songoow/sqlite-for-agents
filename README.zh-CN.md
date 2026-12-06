# sqlite-for-agents

[English README](./README.md) · [架构选型蓝图](./docs/architecture-playbook.md) · [`node:sqlite` 硬化指南](./docs/node-sqlite-hardening.md) · [坏库抢救与迁移指南](./docs/recovery-and-migration.md) · [实测报告](./results/BENCHMARK_REPORT.md)

**面向本地优先 AI / Code Agent 的生产级 SQLite 架构蓝图、零依赖硬化配方库，以及可复现压测与混沌证明套件。**

> 零 `npm install`，零 C++ 原生编译（`node-gyp`）。基于 **Node.js `>= 22.18` / `24+`** 内置 `node:sqlite`、原生 TypeScript 运行与 `node --test`，克隆即跑。

---

## 为什么做这个项目？

对比当前主流 AI / Code Agent 框架的存储架构——从坚持零 SQLite 的纯文件 CLI（`Claude Code`、`Kimi Code`、`Pi Core`），到把嵌入式 SQLite 压榨到极限的多库/多 Worker 状态机（`OpenAI Codex`、`LoopX`、`t3code`、`Agent-Deck`、`PiClaw`、`EverOS`、`Hermes`）——工程实践虽然看似两极分化，但踩的坑高度一致：

1. **每次 CLI 调用开关连接**：关闭最后一个句柄会触发 `sqlite3WalClose`（全量 checkpoint + `fsync` + unlink），实测造成 **3×–231× 写放大**。
2. **每个 LLM token delta 开一次事务**：强持久模式下吞吐暴跌至 `485 events/s`，窗口批合并后可达 **`24,101 events/s`（49.7× 提速）**。
3. **高频日志与控制面状态挤在同一个库**：后台日志写锁直接拖垮控制面状态写（总耗时 `2.79 s` → 物理分库 **`0.29 s`，9.77× 提速**），且一个未关闭的慢读事务就能把 `-wal` 钉死在磁盘上无法截断。
4. **`node:sqlite` 与 POSIX 隐蔽坑**：SQLite `< 3.51.3` 的 WAL-reset 静默损坏风险、`< 3.51.0` 上 `wal_checkpoint(NOOP)` 静默退化为 `PASSIVE`、`0o022` umask 导致 `-wal`/`-shm` 权限泄露为 `0o644`、同进程 `open()`/`close()` 破坏 POSIX `fcntl` 锁、`> 64 KiB` 绑定参数钉死语句缓存、以及 `COMMIT` 阶段失败的 `ambiguous` 状态误判。
5. **坏页无自救预案**：磁盘坏掉哪怕 1–3 个 4 KiB B-tree 页，常规 `SELECT *` 与 `VACUUM INTO` 就会直接报错退出，哪怕库里 **99.8%** 的行完好无损。

本项目将 **决策树与工程清单**、**可直接复制进生产的零依赖 TypeScript 配方**、以及 **一键可复现的压测与混沌证明** 收拢进一个干净仓库。

---

## Code Agent 存储演进阶梯（L0–L5）

```mermaid
flowchart LR
    L0["L0 零 SQLite<br/>(JSONL / Markdown / 文件锁)<br/>单 Agent 无守护 CLI"]
    L1["L1 极窄工具化 SQLite<br/>(OS 锁 / 非阻塞去重微缓存)<br/>busy_timeout=0 · GC 索引"]
    L2["L2 可重建派生索引<br/>(Markdown/JSONL 为真相源)<br/>领域分库 WAL + FTS5"]
    L3["L3 混合局部权威<br/>(单写者 Daemon + JSONL)<br/>桌面端 / 多 Agent 协调"]
    L4["L4 单机全权威状态机<br/>(哈希链 / Outbox / 多 Worker)<br/>强 CAS · 显式 ambiguous"]
    L5["L5 多机云端权威<br/>(PostgreSQL + Redis / OLAP)<br/>多机 HA / 团队多租户"]

    L0 -->|"跨进程互斥 / O(1) 缓存"| L1
    L1 -->|"跨会话检索 / 增量投影"| L2
    L2 -->|"桌面产品态 / 多 Agent 事务"| L3
    L3 -->|"事件溯源 / Outbox / 强 CAS"| L4
    L4 -->|"多机抢占 / 团队多租户"| L5
```

**行业收敛共识（混合双轨范式）**：
- **控制面 / 租约 / Outbox / 检索索引** → 本地单写者 **SQLite**（多机 HA 时切 PostgreSQL）；
- **原始对话轨迹 / 流式 Delta / 人类可编辑记忆 / 代码工作区** → **JSONL / Markdown / Blob 文件 / Git Worktree**；
- **明文凭据 / API Key** → **坚决不进 SQLite 与 `-wal`**（走 OS Keychain / 内存 / 加密信封）。

---

## 本机 Linux 实测数据（`linux/x64`，Node `v22.23.3`，SQLite `3.51.3`）

以下全部数据由 `npm run bench` 实时生成（详见 [results/BENCHMARK_REPORT.md](./results/BENCHMARK_REPORT.md) 与 [results/linux-x64.json](./results/linux-x64.json)）：

| 压测 / 混沌实验 | 朴素基线 | 硬化方案 | 实测提升 / 结果 |
| --- | ---: | ---: | ---: |
| **W1** 短连接开关库 vs 常驻 WAL 句柄（`FULL`，120 写） | `792.88 ms`（`6.61 ms/op`） | `258.95 ms`（`2.16 ms/op`） | **3.06× 提速** |
| **W1** 短连接开关库 vs 常驻 WAL 句柄（`NORMAL`，120 写） | `754.19 ms`（`6.29 ms/op`） | `3.26 ms`（`0.027 ms/op`） | **231.28× 提速** |
| **W2** 逐 token 事务 vs `CommitBatcher`（`authority` FULL，300 条） | `618.63 ms`（`485/s`） | `12.45 ms`（`24,101/s`，5 事务） | **49.7× 提速** |
| **W2** 逐 token 事务 vs `CommitBatcher`（`workbench` NORMAL，600 条） | `14.88 ms`（`40,335/s`） | `5.12 ms`（`117,076/s`，10 事务） | **2.90× 提速** |
| **W3** 单库写竞争 vs 领域物理分库（后台高频日志并发） | `2,790.92 ms`（`p99 8.32 ms`） | `285.69 ms`（`p99 4.54 ms`） | **总耗时 9.77× 提速 / p99 降 1.83×** |
| **W3** 慢读者钉死 WAL（`TRUNCATE` 阻塞 `busy=1`） | WAL 涨至 `5.94 MiB` | 释放读者后 → `0 B` | **100% 回收** |
| **W4** 600 × 16 KiB 持续覆盖写：不封顶 vs `autocheckpoint` + `journal_size_limit` | `24.30 MiB` WAL | `3.96 MiB`（64 MiB 限）/ `845 KiB`（1 MiB 限） | **WAL 缩小 6.1×–29.4×** |
| **X1** 12 进程并发冷启动建库风暴 | **6 / 12 失败**（`busy_timeout=0`） | **0 / 12 失败**（`busy_timeout=5000` + 退避重试） | **100% 启动成功** |
| **X2** `0o022` umask 下侧车文件 `0o600` 权限 | 默认泄露 `0o644` | `.sqlite` / `-wal` / `-shm` 全部 **`0o600`** | **严格 `0o600`** |
| **X3** 物理破坏 3 个 4 KiB 页（5.88 MiB 库）二分 `rowid` 抢救 | 常规 `SELECT` 直接报错 | **`93.96 ms` 救回 11,976 / 12,000 行（99.8%）** | **99.8% 抢救率，`integrity_check=ok`** |

> 在 macOS（例如 Apple Silicon Mac mini）上拉取本仓库后直接执行 `npm run bench`，即可自动生成 `results/darwin-arm64.json` 与同口径对比报告，方便直接对比 Linux 与 macOS（APFS `F_FULLFSYNC`）实测差异。

---

## 快速上手

仅需 **Node.js `>= 22.18`**（推荐内置 SQLite `>= 3.51.3`）：

```bash
# 运行全部 14 项单元、属性与真实坏页抢救测试（约 0.3 秒）
npm test

# 运行完整 W1–W4 性能压测 + X1–X3 混沌证明（约 4 秒）
npm run bench

# 单独运行或快速模式
npm run bench:quick
npm run bench:w1
npm run bench:chaos
```

## 开源协议

[MIT](./LICENSE)
