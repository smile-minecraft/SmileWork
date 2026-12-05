# SmileWork

[![npm version](https://img.shields.io/npm/v/smilework)](https://www.npmjs.com/package/smilework)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Bun >= 1.3.0](https://img.shields.io/badge/bun-%3E%3D1.3.0-black)](https://bun.sh)
[![llms.txt](https://img.shields.io/badge/llms.txt-enabled-0f766e)](llms.txt)

[English](README.md) | [繁體中文](README.zh-TW.md) | 简体中文 | [llms.txt](llms.txt)

**专为多代理协作编程设计的本地 Model Context Protocol (MCP) 服务器：集成 SQLite 任务门控、服务器验证、蜂群租约调度、遥测评分卡、知识库与对话索引。**

SmileWork 通过 stdio 连接 Claude Code、OpenCode、Codex、Pi 与 WorkBee 等 AI 编程宿主，让同一个项目的工作、服务器验证证据、版本化知识、运行遥测与跨宿主对话索引由同一份 SQLite 数据库管理（保存在 `~/.smilework/`）。服务器本身不调用 LLM，也不联网。

当前版本为 0.5.0。使用 `bun add -g smilework` 安装后运行 `smilework`，也可以从源码运行。

## 提供什么

- 21 个 MCP 工具，分为工作、验证、状态、信号、知识与对话六个领域。
- 三种工具 profile：`worker` 12 个、`curator` 15 个、`full` 21 个。
- 工作流程：创建、认领、送审、结案。`in_progress → review` 是中高风险工作的送审步骤，需要当前工作区上通过的 `verify_run` 证据，并通过 diff 卫生与 `scopePaths` 检查；`work_complete` 对中高风险工作执行相同的新鲜证据与 diff 检查，低风险保持轻量。高风险仍须有非 owner 的 `approve`。认领后其他代理需使用 `takeover` 或 `handoff` 才能修改进行中的工作。工作可记录 `worktreePath` 与 `branchName`；离开 `open` 后验收条件冻结，变更需附含 `acceptance-change` 的 ruling。
- 复现链与熔断：`workType: "bugfix"` 创建时默认开启 `requireRepro`，送审与结案须提供同一条命令先失败、修改代码后再通过的服务器证据；`repro-override` ruling 可豁免。`verify_run` 在连续 3 次出现相同错误签名且期间改动过文件，或达到 `maxVerifyAttempts` 时，会将工作转为 `blocked`。
- 并行派发：`work_ready` 会标出每个可开始工作与同项目进行中工作 `scopePaths` 的交集（`scopeConflicts`），支持 `excludeConflicting` 与 `disjointBatch` 挑选互不重叠的整批工作，并列出租约已过期的 `expiredLeases`；`work_update` 可写入 `workerSessionId` 与 `leaseTtlSeconds`（`1`–`86400` 秒）供 `takeover` 接手。
- 跨代理交接：创建工作时记录 git HEAD，brief 直接列出 `git diff <baseCommit>`；`work_update` 可用 `evidence.kind=handoff` 记录交接、`kind=ruling` 记录决策，接手代理可直接查看。
- 非 git 项目：基于规范化绝对路径生成项目标识；存在旧版 `.ultrawork/tasks.json` 时沿用原有 projectId。先在 `X` 创建工作后，从 `X/plugins` 打开会关联回同一项目；`/` 与系统临时根目录不会创建路径项目。`Test-Server-Folia` 这类目录无需额外配置。
- 服务器验证：`verify_run` 仅允许运行白名单 runner（`bun`、`npm`、`pytest`、`cargo`、`gradle`、`swift`）或项目 `script` runner（`scripts/{verify,check,test}.sh`，不接受 args，不经由 shell）。完整输出写入 `outputPath`，响应只保留精简尾部与错误摘要；证据附带 git 工作区指纹，用于判断验证后是否再次改动文件。
- 验证契约：项目可在 `.smilework/verify-contracts.json`（version 1）中声明路径联动验证。改动文件或 `scopePaths` 命中时，送审与结案必须具备对应的服务器通过证据；契约只能使用白名单 runner、script 与 args，配置文件损坏时 fail closed，可通过 `contract-override` ruling 豁免。格式见[验证契约](docs/verify-contracts.md)。
- 知识：写入前检查、版本、历史、回滚、退役与升级。知识可标注 `scopePaths`，`work_get` 生成 brief 时会自动带入匹配的 decision／pitfall 并记录 `brief_hit`。`status` 与整理提示会列出过时知识与低效规则候选，仅供整理代理决策，不会自动退役。
- 信号：记录纠正、失败、修复、审查退回与教训。
- 对话：索引 Claude Code、Codex、OpenCode 与 Pi 的对话记录，支持搜索与读取。
- SmileWork Studio：从源码运行 `bun run ui` 启动仅绑定 `127.0.0.1` 的本地看板，通过 WebSocket 实时更新工作、知识、信号、遥测与对话索引。支持 Swarm Live 多路工蜂监控（显示 `workerSessionId`、`worktreePath` 与实时租约倒计时）、Worker／Orchestrator 双视角 **Scorecard（评分总览）** 下钻分析、知识 Markdown 编辑与预览，以及手机与平板布局。
- 导出与导入：将旧版 `.ultrawork/` 导出为 `smilework-export` v1，再导入本地数据库。
- MCP resources 与 prompts：工作看板、单个工作、知识索引，以及派工、审查、整理三个提示。

## 环境要求

- Bun 1.3 及以上
- 一个项目目录（git 仓库或普通目录均可；工作会绑定项目根目录）

## 安装与检查

从 npm 全局安装：

```sh
bun add -g smilework
smilework --help
```

从源码开发时：

```sh
bun install
bun run typecheck
bun test
bun run build
```

查看 CLI 说明：

```sh
bun run src/cli/index.ts --help
```

检查环境：

```sh
bun run src/cli/index.ts doctor --json
```

`doctor` 仅读取现有状态。数据库或对话索引尚未建立时，它会输出警告与下一步建议，不会自动写入数据。

## 连接宿主

先配置通用环境变量：

```sh
export SMILEWORK_ACTOR=my-agent
export SMILEWORK_MODEL=my-model
export SMILEWORK_PROFILE=worker
```

`SMILEWORK_ACTOR` 与 `SMILEWORK_MODEL` 会写入工作、证据与事件记录。`SMILEWORK_PROFILE` 选择工具清单，未设置时默认为 `worker`。`SMILEWORK_PROJECT` 可指定项目根目录；省略时会从进程工作目录向上查找 git 根目录，非 git 仓库则查找 `.ultrawork/tasks.json`，均不存在时使用当前目录路径。

### 配置示例

Claude Code 的项目 `.mcp.json`：

```json
{
  "mcpServers": {
    "smilework": {
      "command": "/Users/you/.bun/bin/bun",
      "args": ["/Users/you/src/SmileWork/src/cli/index.ts", "mcp"],
      "env": {
        "SMILEWORK_PROFILE": "worker",
        "SMILEWORK_ACTOR": "claude-code",
        "SMILEWORK_MODEL": "claude-sonnet-4-5",
        "SMILEWORK_PROJECT": "/Users/you/src/your-project"
      }
    }
  }
}
```

OpenCode 的 `opencode.json`：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "smilework": {
      "type": "local",
      "command": ["/Users/you/.bun/bin/bun", "/Users/you/src/SmileWork/src/cli/index.ts", "mcp"],
      "enabled": true,
      "environment": {
        "SMILEWORK_PROFILE": "worker",
        "SMILEWORK_ACTOR": "opencode",
        "SMILEWORK_MODEL": "your-model",
        "SMILEWORK_PROJECT": "/Users/you/src/your-project"
      }
    }
  }
}
```

Codex 的 `~/.codex/config.toml`：

```toml
[mcp_servers.smilework]
command = "/Users/you/.bun/bin/bun"
args = ["/Users/you/src/SmileWork/src/cli/index.ts", "mcp"]
cwd = "/Users/you/src/your-project"
env = { SMILEWORK_PROFILE = "worker", SMILEWORK_ACTOR = "codex", SMILEWORK_MODEL = "your-model", SMILEWORK_PROJECT = "/Users/you/src/your-project" }
```

Pi 的 `~/.pi/agent/mcp.json`（项目级为 `.pi/mcp.json`）：

```json
{
  "mcpServers": {
    "smilework": {
      "command": "/Users/you/.bun/bin/bun",
      "args": ["/Users/you/src/SmileWork/src/cli/index.ts", "mcp"],
      "env": {
        "SMILEWORK_PROFILE": "worker",
        "SMILEWORK_ACTOR": "pi",
        "SMILEWORK_MODEL": "your-model",
        "SMILEWORK_PROJECT": "/Users/you/src/your-project"
      }
    }
  }
}
```

整理代理使用同一命令，将 `SMILEWORK_PROFILE` 改为 `curator`，并更换服务器名称（例如 `smilework-curator`），避免与执行代理冲突。四个宿主的完整示例：

- [Claude Code](docs/hosts/claude-code.md)
- [OpenCode](docs/hosts/opencode.md)
- [Codex](docs/hosts/codex.md)
- [Pi](docs/hosts/pi.md)
- [整理代理](docs/hosts/curator.md)
- [WorkBee](docs/hosts/workbee.md)
- [通用配置与 profile 说明](docs/hosts/README.md)

## 工作流程

连接成功后，让代理按顺序调用：

1. `work_create`：创建工作，填写 `title`、`objective`、`acceptance` 与 `risk`。高风险工作需设为 `risk: "high"`。`workType: "bugfix"` 创建时会默认开启 `requireRepro`；也可显式设置 `requireRepro` 与 `maxVerifyAttempts`。创建时会记下当时的 git HEAD，之后查看 brief 即可用 `git diff <baseCommit>` 审查本次修改。分支推进到新上游后，使用 `work_update` 的 `refreshBaseCommit: true` 由服务器将基准前移到受信任上游的 merge-base，不接受任意 commit。
2. `work_update`：将 `status` 改为 `in_progress`，此步会把 `owner` 设为调用者。人工证据可在此通过 `evidence` 一并写入：`evidence.kind=handoff` 记录交接（`details` 包含 `currentState`、`decisions`、`nextSteps`、`unverified`），`kind=ruling` 记录决策（`decision`、`rationale`、`costIfWrong`）。使用独立 worktree 时可填写 `worktreePath` 与 `branchName`。离开 `open` 后验收条件冻结，调整须附含 `acceptance-change` 的 ruling。中高风险工作修改完成后，用 `work_update` 将 `status` 改为 `review` 送审，须具备当前工作区上通过的服务器证据，并通过 diff 卫生与 `scopePaths` 检查。
3. `verify_run`：指定 `workId`、`runner` 与 `script`，由服务器执行验证并生成服务器证据。例如 `runner: "bun"`、`script: "test"`；或用 `runner: "script"`、`script: "verify"` 运行项目的 `scripts/verify.sh`。完整输出保存在 `outputPath`，响应只返回尾部与错误摘要。项目声明验证契约时，命中契约的改动须先补齐缺失的验证；需要复现链的工作须先留下失败证据再修改代码。
4. `work_review`：用于高风险工作或需要独立审查时，由非 owner 的审查者记录 `approve`、`concerns` 或 `reject`。高风险工作必须有非 owner 的 `approve`，调用方为 owner 时无法通过 `reviewer` 参数冒名。
5. `work_complete`：逐项回报验收结果，`met: true` 的项目须附上 `evidenceIds`。中高风险工作会再次检查新鲜的服务器证据与 diff 卫生；声明验证契约时也会执行契约检查。高风险须处于 `review` 状态并具备非 owner 的 `approve`。低风险保持轻量，可直接从 `in_progress` 结案。缺少验收、证据或依赖时，结案会失败并返回原因。

多个写入型代理请各自使用独立 worktree，并在该 worktree 内完成验证、送审与结案；共用 worktree 时不要把子工作分别送审。长时间验证与 worktree 的完整规则见[宿主文档](docs/hosts/README.md#平行代理與-worktree)。

完成后用 `work_get` 读回工作，确认状态为 `done`、`resolution` 为 `completed`，且证据均已记录。

## CLI

下表使用全局安装后的 `smilework`。从源码运行时，将 `smilework` 替换为 `bun run src/cli/index.ts`。

| 命令 | 用途 |
| --- | --- |
| `smilework mcp` | 启动 MCP stdio 服务器。 |
| `smilework doctor [--json]` | 检查配置、数据库、项目、actor、技能链接与对话索引。 |
| `smilework project list` | 列出已注册项目；`--project` 可先注册指定路径。 |
| `smilework project relink` | 项目移动后，使用 `--id` 或 `--from` 重新关联。 |
| `smilework hooks install [--project <path>] [--force] [--prepare-commit-msg]` | 安装可选的 git `pre-commit` 检查，拦截包含已注册 ID 的提交。加上 `--prepare-commit-msg`（可选、**默认关闭**）会一并安装将 `SmileWork-Id: <workId>` 附加到 commit message 的 hook。 |
| `smilework hooks uninstall` | 移除本工具安装的 hook（`pre-commit` 与 `prepare-commit-msg`），不影响其他 hook。 |
| `smilework hooks status` | 显示 `pre-commit` 与 `prepare-commit-msg` 的安装状态。 |
| `smilework hooks check` | 检查暂存区变更是否包含已注册 ID。 |
| `smilework transcripts status` | 显示对话索引状态。 |
| `smilework transcripts index` | 建立或增量更新索引；`--rebuild` 先清空再重建。 |
| `smilework telemetry ingest [--json]` | 以只读、幂等方式增量导入 WorkBee 的 `telemetry.jsonl`。 |
| `smilework score --role worker\|orchestrator [...]` | 计算 Worker 或 Orchestrator 确定性评分表（支持 `--project`、`--since`、`--group-by`、`--compare-prefix`、`--json`）。 |
| `smilework link` | 将用户级或项目级技能链接到宿主技能目录；`--host all\|claude\|pi` 指定宿主。 |
| `smilework export` | 从本地数据库导出 `smilework-export` v1。 |
| `smilework export-v3` | 将旧版 `.ultrawork/` 数据导出为 `smilework-export` v1。 |
| `smilework import` | 将 `smilework-export` v1 导入本地数据库；`--dry-run` 仅检查不写入。 |
| `smilework usage record` | 记录一次工具或知识使用事件。 |

每个子命令都支持 `--help`。

> **关于 `prepare-commit-msg` trailer hook**：`SmileWork-Id` commit trailer 为**可选功能且默认关闭**。只有在需要让单个进行中工作分支的提交自动附加 `SmileWork-Id: <workId>` 时，才在 `smilework hooks install` 中传入 `--prepare-commit-msg`。若项目或团队规范禁止在 commit message 中写入工作 ID，请保持关闭（不要传入 `--prepare-commit-msg`；若此前已启用，请执行 `smilework hooks uninstall` 后重新安装不含该标志的 hook）。

## 本地看板

SmileWork Studio 目前从源码启动：

```sh
bun run ui
```

默认监听 `http://127.0.0.1:4173`，数据来自同一份 `~/.smilework/` 数据库，可通过 `SMILEWORK_UI_PORT` 修改端口。`bun run ui:dev` 以 Vite 开发模式启动（含 API 与 WebSocket 后端），`bun run ui:build` 仅构建前端。服务器只绑定 loopback，不对外开放；npm 包不包含 `apps/web`。

本地看板包含以下能力：
- **Swarm Live 多路工蜂监控**：展开各代理的进行中任务，显示 `workerSessionId`、精简 `worktreePath` 与实时租约倒计时／过期警示。
- **评分总览（Scorecard）**：支持 Worker 与 Orchestrator 双视角、时间区间／项目／分组／A/B 前缀筛选，以及切片下钻查看问题工作 ID、`run_telemetry` 明细与对话记录。
- **后台遥测监听**：有浏览器连接时自动监听并增量导入 `<workbeeDataDir>/telemetry.jsonl`（外接硬盘或目录未挂载时会静默跳过）。

## 数据位置

| 路径 | 内容 |
| --- | --- |
| `~/.smilework/smilework.db` | 项目、工作、事件、证据、信号、知识与用量。 |
| `~/.smilework/knowledge-store/` | 知识与技能的文件快照。 |
| `~/.smilework/evidence/` | `verify_run` 的完整输出。 |
| `~/.smilework/transcripts.db` | 对话索引。 |
| `~/.smilework/config.jsonc` | 用户级 profile 与禁用工具配置。 |

`SMILEWORK_HOME` 可更改整个数据目录。多个宿主共用同一个数据库时，SQLite 以 WAL 模式打开并设置 `busy_timeout`；高并发写入时仍可能遇到锁忙，重试即可。

## 文档

- [LLM 项目摘要（llms.txt）](llms.txt)
- [文档索引](docs/README.md)
- [宿主配置](docs/hosts/README.md)
- [验证契约](docs/verify-contracts.md)
- [导出格式 v1](docs/export-format-v1.md)

## 开发

```sh
bun install
bun test
bun run typecheck
bun run build
```

- 测试使用 `bun test`，类型检查使用 `tsc --noEmit`。
- `bun.lock` 须纳入版本控制，不要手动编辑。
- 研究笔记与 spike 放在 `.ultrawork/research/`，不纳入版本控制。

## 当前限制

- MCP 本身仅提供 stdio 传输；SmileWork Studio 是本地 HTTP／WebSocket 看板，不作为 MCP transport。
- 三个 profile 的工具数量固定为 12、15、21；项目级配置只能禁用工具，不能修改 profile。`worker` 的 `tools/list` 控制在 3000 token 以内。
- 不提供云端同步，也不在服务器内调用 LLM。
- `smilework-export` v1 尚未包含知识的 `scopePaths`；导出后再导入会变为空数组。
- `baseCommit` 保存在数据库与创建事件中，但导出格式的 work 记录没有独立字段。
- Pi 的 session slug 在路径包含连字符时无法无损还原；索引优先使用 session 记录中的 `cwd`。
- `script` runner 仅执行固定的 `scripts/{verify,check,test}.sh`，不会阻止代理修改脚本本身；修改会进入 diff 与 scope 检查。
- 测试留下的 untracked 文件会影响 `treeFingerprint`，清理后重跑验证才能使证据对应当前工作区。
