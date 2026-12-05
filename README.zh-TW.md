# SmileWork

[![npm version](https://img.shields.io/npm/v/smilework)](https://www.npmjs.com/package/smilework)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Bun >= 1.3.0](https://img.shields.io/badge/bun-%3E%3D1.3.0-black)](https://bun.sh)
[![llms.txt](https://img.shields.io/badge/llms.txt-enabled-0f766e)](llms.txt)

[English](README.md) | 繁體中文 | [简体中文](README.zh-CN.md) | [llms.txt](llms.txt)

**專為多代理協作編程設計的本機 Model Context Protocol (MCP) 伺服器：整合 SQLite 工作閘門、伺服器驗證、工蜂租約調度、遙測評分卡、知識庫與對話索引。**

SmileWork 透過 stdio 連上 Claude Code、OpenCode、Codex、Pi 與 WorkBee 等 AI 編程宿主，讓同一個專案的工作、伺服器驗證證據、版本化知識、執行遙測與跨宿主對話索引由同一份 SQLite 資料庫管理（保存於 `~/.smilework/`）。伺服器本身不呼叫 LLM，也不連網。

目前版本是 0.5.0。用 `bun add -g smilework` 安裝後執行 `smilework`，也可以從原始碼執行。

## 提供什麼

- 21 個 MCP 工具，分成工作、驗證、狀態、訊號、知識與對話六個領域。
- 三種工具 profile：`worker` 12 個、`curator` 15 個、`full` 21 個。
- 工作流程：建立、認領、送審、結案。`in_progress → review` 是中高風險工作的送審步驟，要有目前工作區上成功的 `verify_run` 證據，並通過 diff 衛生與 `scopePaths` 檢查；`work_complete` 對中高風險工作套用相同的新鮮證據與 diff 檢查，低風險維持輕量。高風險仍要有非 owner 的 `approve`。認領後其他代理需 `takeover` 或 `handoff` 才能改寫進行中的工作。工作可以記錄 `worktreePath` 與 `branchName`；離開 `open` 後驗收條件凍結，變更要用 `acceptance-change` ruling。
- 重現鏈與熔斷：`workType: "bugfix"` 建立時預設開啟 `requireRepro`，送審與結案要有同一條指令先失敗、改過程式碼後再通過的伺服器證據；`repro-override` ruling 可豁免。`verify_run` 連續 3 次相同錯誤且期間改過檔案，或達到 `maxVerifyAttempts` 時，會把工作轉成 `blocked`。
- 並行派遣：`work_ready` 會標出每個可開始工作與同專案進行中工作 `scopePaths` 的交集（`scopeConflicts`），支援 `excludeConflicting` 與 `disjointBatch` 挑選互不重疊的整批工作，並列出租約已過期的 `expiredLeases`；`work_update` 可寫入 `workerSessionId` 與 `leaseTtlSeconds`（`1`–`86400` 秒）供 `takeover` 接手。
- 跨代理接續：建立工作時記下 git HEAD，brief 直接列出 `git diff <baseCommit>`；`work_update` 用 `evidence.kind=handoff` 留交接、`kind=ruling` 留決定，換代理接手時看得到。
- 非 git 專案：以正規化絕對路徑建立專案身分；有舊 `.ultrawork/tasks.json` 時接回原本的 projectId。先在 `X` 建工作後，從 `X/plugins` 開啟會接回同一個專案；`/` 與系統暫存根目錄不會建立路徑專案。`Test-Server-Folia` 這類資料夾不需要額外設定。
- 伺服器驗證：`verify_run` 只能執行白名單 runner（`bun`、`npm`、`pytest`、`cargo`、`gradle`、`swift`）或專案 `script` runner（`scripts/{verify,check,test}.sh`，不接受 args、不經過 shell）。完整輸出寫到 `outputPath`，回應只帶精簡尾端與錯誤重點；證據附上 git 工作區指紋，用來判斷驗證後是否又改了檔案。
- 驗證合約：專案可在 `.smilework/verify-contracts.json`（version 1）宣告路徑連動驗證。改動檔案或 `scopePaths` 命中時，送審與結案要有對應的伺服器通過證據；合約只能使用白名單 runner、script 與 args，設定檔壞掉時 fail closed，`contract-override` ruling 可豁免。格式見[驗證合約](docs/verify-contracts.md)。
- 知識：寫入前檢查、版本、歷史、還原、退役與升級。知識可以標註 `scopePaths`，`work_get` 產生 brief 時自動帶入相關的 decision／pitfall，並記錄 `brief_hit`。`status` 與整理提示會列出過時知識與低效規則候選，只供整理代理決定，不會自動退役。
- 訊號：記錄糾正、失敗、修好、審查退回與教訓。
- 對話：索引 Claude Code、Codex、OpenCode 與 Pi 的對話紀錄，支援搜尋與讀取。
- SmileWork Studio：從原始碼執行 `bun run ui` 啟動只綁定 `127.0.0.1` 的本機看板，以 WebSocket 即時更新工作、知識、訊號、遙測與對話索引。支援 Swarm Live 多路工蜂監控（顯示 `workerSessionId`、`worktreePath` 與即時租約倒數）、Worker／Orchestrator 雙視角 **Scorecard（評分總覽）** 下鑽分析、知識 Markdown 編輯與預覽，以及手機與平板版面。
- 匯出與匯入：舊版 `.ultrawork/` 匯出成 `smilework-export` v1，再匯入本機資料庫。
- MCP resources 與 prompts：工作看板、單一工作、知識索引，以及派工、審查、整理三個提示。

## 需求

- Bun 1.3 以上
- 一個專案資料夾（git repo 或一般資料夾都可以；工作會綁定專案根目錄）

## 安裝與檢查

從 npm 全域安裝：

```sh
bun add -g smilework
smilework --help
```

從原始碼開發時：

```sh
bun install
bun run typecheck
bun test
bun run build
```

查看 CLI 說明：

```sh
bun run src/cli/index.ts --help
```

檢查環境：

```sh
bun run src/cli/index.ts doctor --json
```

`doctor` 只讀取現有狀態。資料庫或對話索引尚未建立時，它會回報警告與下一步，不會自動寫入資料。

## 連上宿主

先設定共用環境變數：

```sh
export SMILEWORK_ACTOR=my-agent
export SMILEWORK_MODEL=my-model
export SMILEWORK_PROFILE=worker
```

`SMILEWORK_ACTOR` 與 `SMILEWORK_MODEL` 會寫進工作、證據與事件紀錄。`SMILEWORK_PROFILE` 選擇工具清單；未設定時預設 `worker`。`SMILEWORK_PROJECT` 可以指定專案根目錄；省略時從程序的工作目錄往上找 git 根目錄，不是 git repo 時則找 `.ultrawork/tasks.json`，都沒有就用目前資料夾的路徑。

### 設定範例

Claude Code 的專案 `.mcp.json`：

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

Pi 的 `~/.pi/agent/mcp.json`（專案層是 `.pi/mcp.json`）：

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

整理代理用同一個指令，把 `SMILEWORK_PROFILE` 改成 `curator`，並換一個伺服器名稱（例如 `smilework-curator`），避免和執行代理混在一起。四個宿主的完整範例：

- [Claude Code](docs/hosts/claude-code.md)
- [OpenCode](docs/hosts/opencode.md)
- [Codex](docs/hosts/codex.md)
- [Pi](docs/hosts/pi.md)
- [整理代理](docs/hosts/curator.md)
- [WorkBee](docs/hosts/workbee.md)
- [共同設定與 profile 說明](docs/hosts/README.md)

## 跑完一輪工作

連線成功後，請代理依序呼叫：

1. `work_create`：建立工作，填 `title`、`objective`、`acceptance` 與 `risk`。高風險工作要設 `risk: "high"`。`workType: "bugfix"` 建立時會預設開啟 `requireRepro`；也可以明確設定 `requireRepro` 與 `maxVerifyAttempts`。建立時會記下當時的 git HEAD；之後看 brief 就能用 `git diff <baseCommit>` 審查這次修改。分支前進到新上游後，用 `work_update` 的 `refreshBaseCommit: true` 由伺服器把基準前進到受信任上游的 merge-base，不接受任意 commit。
2. `work_update`：把 `status` 改成 `in_progress`，這一步會把 `owner` 設為呼叫者。人工證據可以在這裡用 `evidence` 一起寫入；`evidence.kind=handoff` 留交接（`details` 放 `currentState`、`decisions`、`nextSteps`、`unverified`），`kind=ruling` 留決定（`decision`、`rationale`、`costIfWrong`）。有專屬 worktree 時可填 `worktreePath` 與 `branchName`。離開 `open` 後驗收條件凍結，要調整需附含 `acceptance-change` 的 ruling。中高風險工作修改完成後，用 `work_update` 把 `status` 改成 `review` 送審，需有目前工作區上成功的伺服器證據，且通過 diff 衛生與 `scopePaths` 檢查。
3. `verify_run`：指定 `workId`、`runner` 與 `script`，由伺服器執行驗證並建立伺服器證據。例如 `runner: "bun"`、`script: "test"`；或用 `runner: "script"`、`script: "verify"` 執行專案的 `scripts/verify.sh`。完整輸出在 `outputPath`，回應只帶尾端與錯誤重點。專案宣告驗證合約時，命中合約的改動要先補跑缺少的驗證；需要先失敗後通過的工作，先留下失敗證據再修程式。
4. `work_review`：高風險工作或需要獨立審查時使用；由非 owner 的審查者記錄 `approve`、`concerns` 或 `reject`。高風險工作一定要有非 owner 的 `approve`，呼叫方是 owner 時無法以 `reviewer` 參數冒名。
5. `work_complete`：逐項回報驗收結果，`met: true` 的項目要附 `evidenceIds`。中高風險工作會再次檢查新鮮的伺服器證據與 diff 衛生；有驗證合約時也套用合約檢查。高風險要在 `review` 狀態、有非 owner 的 `approve`。低風險維持輕量，可以從 `in_progress` 直接結案。缺少驗收、證據或依賴時，結案會失敗並回報原因。

多個寫入型代理請各自使用獨立 worktree，並在該 worktree 完成驗證、送審與結案；共用 worktree 時不要把子工作分別送審。長時間驗證與 worktree 的完整規則見[宿主文件](docs/hosts/README.md#平行代理與-worktree)。

完成後用 `work_get` 讀回工作，確認狀態是 `done`、`resolution` 是 `completed`，而且證據都留下紀錄。

## CLI

下表用安裝後的 `smilework`。從原始碼執行時，把 `smilework` 換成 `bun run src/cli/index.ts`。

| 指令 | 用途 |
| --- | --- |
| `smilework mcp` | 啟動 MCP stdio 伺服器。 |
| `smilework doctor [--json]` | 檢查設定、資料庫、專案、actor、技能連結與對話索引。 |
| `smilework project list` | 列出已登記的專案；`--project` 可先登記指定路徑。 |
| `smilework project relink` | 專案搬移後，用 `--id` 或 `--from` 重新對應。 |
| `smilework hooks install [--project <path>] [--force] [--prepare-commit-msg]` | 安裝選配的 git `pre-commit` 檢查，擋下含已登記 ID 的提交。加上 `--prepare-commit-msg`（選用、**預設關閉**）會一併安裝把 `SmileWork-Id: <workId>` 附加到 commit message 的 hook。 |
| `smilework hooks uninstall` | 移除本工具建立的 hook（`pre-commit` 與 `prepare-commit-msg`），不動別人的 hook。 |
| `smilework hooks status` | 顯示 `pre-commit` 與 `prepare-commit-msg` 的安裝狀態。 |
| `smilework hooks check` | 檢查暫存變更是否含已登記 ID。 |
| `smilework transcripts status` | 顯示對話索引狀態。 |
| `smilework transcripts index` | 建立或增量更新索引；`--rebuild` 先清空再重建。 |
| `smilework telemetry ingest [--json]` | 以唯讀、冪等方式增量匯入 WorkBee 的 `telemetry.jsonl`。 |
| `smilework score --role worker\|orchestrator [...]` | 計算 Worker 或 Orchestrator 確定性評分表（支援 `--project`、`--since`、`--group-by`、`--compare-prefix`、`--json`）。 |
| `smilework link` | 把使用者層或專案層技能連到宿主技能資料夾；`--host all\|claude\|pi` 指定宿主。 |
| `smilework export` | 從本機資料庫輸出 `smilework-export` v1。 |
| `smilework export-v3` | 把舊版 `.ultrawork/` 資料輸出成 `smilework-export` v1。 |
| `smilework import` | 把 `smilework-export` v1 匯入本機資料庫；`--dry-run` 只檢查不寫入。 |
| `smilework usage record` | 記錄一次工具或知識使用事件。 |

每個子命令都支援 `--help`。

> **關於 `prepare-commit-msg` trailer hook**：`SmileWork-Id` commit trailer 為**選用功能且預設關閉**。只有在需要讓單一進行中工作分支的提交自動附上 `SmileWork-Id: <workId>` 時，才於 `smilework hooks install` 加上 `--prepare-commit-msg`。若專案或團隊規範禁止在 commit message 寫入工作 ID，請維持關閉（不要傳入 `--prepare-commit-msg`；若先前曾啟用，請執行 `smilework hooks uninstall` 後再重新安裝不含該旗標的 hook）。

## 本機看板

SmileWork Studio 目前從原始碼啟動：

```sh
bun run ui
```

預設在 `http://127.0.0.1:4173`，資料來自同一個 `~/.smilework/` 資料庫，`SMILEWORK_UI_PORT` 可以改埠號。`bun run ui:dev` 以 Vite 開發模式啟動（含 API 與 WebSocket 後端），`bun run ui:build` 只建置前端。伺服器只綁定 loopback，不會對外開放；npm 套件不含 `apps/web`。

本機看板包含以下能力：
- **Swarm Live 多路工蜂監控**：展開各代理的執行中任務，顯示 `workerSessionId`、精簡 `worktreePath` 與即時租約倒數／過期警示。
- **評分總覽（Scorecard）**：支援 Worker 與 Orchestrator 雙視角、時間區間／專案／分組／A/B 前綴篩選，以及切片下鑽檢視問題工作 ID、`run_telemetry` 明細與對話紀錄。
- **背景遙測監聽**：有瀏覽器連線時自動監聽並增量匯入 `<workbeeDataDir>/telemetry.jsonl`（外接硬碟或目錄未掛載時會安靜跳過）。

## 資料位置

| 路徑 | 內容 |
| --- | --- |
| `~/.smilework/smilework.db` | 專案、工作、事件、證據、訊號、知識與使用量。 |
| `~/.smilework/knowledge-store/` | 知識與技能的檔案快照。 |
| `~/.smilework/evidence/` | `verify_run` 的完整輸出。 |
| `~/.smilework/transcripts.db` | 對話索引。 |
| `~/.smilework/config.jsonc` | 使用者層 profile 與停用工具設定。 |

`SMILEWORK_HOME` 可以改掉整個資料目錄。多個宿主共用同一個資料庫時，SQLite 以 WAL 模式開啟，並設定 `busy_timeout`；同時大量寫入仍可能遇到忙碌，重試即可。

## 文件

- [LLM 專案摘要（llms.txt）](llms.txt)
- [文件索引](docs/README.md)
- [宿主設定](docs/hosts/README.md)
- [驗證合約](docs/verify-contracts.md)
- [匯出格式 v1](docs/export-format-v1.md)

## 開發

```sh
bun install
bun test
bun run typecheck
bun run build
```

- 測試使用 `bun test`，型別檢查使用 `tsc --noEmit`。
- `bun.lock` 要進版控，不要手動編輯。
- 研究筆記與 spike 放在 `.ultrawork/research/`，不進版控。

## 目前限制

- MCP 本身只提供 stdio 傳輸；SmileWork Studio 是本機 HTTP／WebSocket 看板，不作為 MCP transport。
- 三個 profile 的工具數量固定為 12、15、21；專案層設定只能停用工具，不能改 profile。`worker` 的 `tools/list` 維持在 3000 token 以內。
- 不做雲端同步，也不在伺服器內呼叫 LLM。
- `smilework-export` v1 尚未包含知識的 `scopePaths`；匯出再匯入後會是空陣列。
- `baseCommit` 存在資料庫與建立事件中，但匯出格式的 work 記錄沒有獨立欄位。
- Pi 的 session slug 在路徑含連字號時無法無損還原；索引優先使用 session 紀錄裡的 `cwd`。
- `script` runner 只執行固定的 `scripts/{verify,check,test}.sh`，不會阻止代理修改腳本本身；改動會進入 diff 與 scope 檢查。
- 測試留下的 untracked 檔案會影響 `treeFingerprint`，清理後重跑驗證才能讓證據對應目前工作區。
