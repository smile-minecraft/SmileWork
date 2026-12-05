# WorkBee

WorkBee 是執行端的蜂群調度器。它自己提供 MCP 伺服器（`workbee mcp`），負責一次派出多隻工蜂、建立各自的 worktree 與分支，並把 session 對話與執行遙測寫回資料目錄。SmileWork 不代理 `bee_*` 工具，只負責工單、驗收證據、索引與報表；兩邊靠共用的 `workId`、`sessionId` 與同一個資料目錄對接。

## 與 SmileWork 的分工

| 責任 | WorkBee | SmileWork |
| --- | --- | --- |
| 工單生命週期 | 依帶入的 `workId` 執行 | 建立、認領、送審、結案 |
| 併發調度 | `bee_spawn`／`bee_status` 管理工蜂與 worktree | `work_ready` 提供互不衝突的待辦單 |
| 驗收 | 回報結果與分支 | `verify_run` 取得證據、檢查 diff 與 `scopePaths` |
| 資料落地 | 寫 `<workbeeDataDir>/transcripts/` 與 `telemetry.jsonl` | 唯讀索引 transcript，增量匯入 telemetry 並產出評分 |

SmileWork 對 WorkBee 資料目錄全程唯讀：不寫入、不搬移、也不建立目錄。

## 資料目錄與外接硬碟

WorkBee 的資料目錄預設在高頻寫入的外接硬碟上，解析順序是：

1. 環境變數 `SMILEWORK_WORKBEE_DATA_DIR`
2. 環境變數 `WORKBEE_DATA_DIR`
3. `~/.smilework/config.jsonc` 的全域鍵 `workbeeDataDir`
4. 預設 `~/.workbee`

四層都只解析路徑，不會建立目錄；空字串視同未設定。要固定指向外接碟時，可以在使用者層設定寫死，讓 MCP 伺服器與 CLI 都吃到同一個值：

```jsonc
{
  "profile": "worker",
  "workbeeDataDir": "/Volumes/WorkBee"
}
```

也可以只用環境變數，適合單次或 CI 執行：

```sh
export SMILEWORK_WORKBEE_DATA_DIR=/Volumes/WorkBee
```

路徑下的兩個位置由 SmileWork 讀取：

- `transcripts/<sessionId>.jsonl`：工蜂對話逐字稿，已知可用，見下一節。
- `telemetry.jsonl`：每個 run 的遙測紀錄，可用 `smilework telemetry ingest` 增量匯入，或在啟動 Studio（`bun run ui`）時由背景自動監聽匯入。

`smilework doctor` 會檢查這個目錄，目錄不存在時只列警告（advisory），不會讓指令失敗。

## 外接碟未掛載時

外接硬碟沒插上、掛載點不存在時，SmileWork 的行為是：

- `smilework transcripts index` 照常成功：跳過 `workbee` 來源，其他來源（Claude Code、Codex、OpenCode、Pi）不受影響，`errors` 維持空陣列。
- `smilework telemetry ingest` 與 Studio（`bun run ui`）的遙測監聽會安靜跳過（`ingest` 回傳提示警告），不會建立 `<workbeeDataDir>` 或拋出錯誤。
- 不會建立 `<workbeeDataDir>` 或 `transcripts/`，也不會嘗試寫入。
- 先前索引過的 WorkBee 對話與已匯入的遙測仍留在資料庫裡，只是這次不增量更新；重新掛載後再執行 `transcripts index`、`telemetry ingest`，或由連線中的 Studio 輪詢接上即可補齊。
- `smilework doctor` 把「WorkBee 資料目錄」列為未建立或無法檢查的提示，不會擋下其他檢查。

## 對話索引

WorkBee 把每個工蜂 session 寫成一份 `<workbeeDataDir>/transcripts/<sessionId>.jsonl`，一行一筆訊息，契約是 v1：

| 欄位 | 必填 | 說明 |
| --- | --- | --- |
| `schemaVersion` | 是 | 固定 `1`；其他版本整行跳過。 |
| `ts` | 是 | 訊息時間，ISO 8601 字串。 |
| `sessionId` | 是 | 工蜂 session 識別碼；索引後的 `sessionRef` 是 `workbee:<sessionId>`。 |
| `runId` | 是 | 遙測對照用的 run 識別碼。 |
| `workId` | 是 | 對應的 SmileWork 工單。 |
| `step` | 是 | 該 session 內的步驟序號。 |
| `role` | 是 | `user`、`assistant`、`tool` 或 `system`。 |
| `toolName` | 否 | 工具呼叫的工具名稱，會成為搜尋結果的 `toolName`。 |
| `content` | 是 | 可搜尋的訊息文字。 |

一行長這樣：

```json
{"schemaVersion":1,"ts":"2026-11-05T09:00:03.000Z","sessionId":"wb-session-1","runId":"wb_run_1","workId":"work-alpha-1","step":3,"role":"tool","toolName":"read","content":"src/queue.ts: cache key ignores tenant id"}
```

索引轉換的規則：

- 回合數從 `user` 訊息起算，同一個回合內的 `assistant`、`tool` 共用該回合。
- 時間用 `ts`，角色用 `role`，文字用 `content`，工具名稱用 `toolName`。
- `workId`、`runId` 與 `step` 目前沒有獨立欄位，會以 `[work=… run=… step=…]` 前置標記併進可搜尋的文字，因此仍可用工單或 run 反查對話。
- 畸形 JSON 行、缺少必填欄位，或 `schemaVersion` 不是 `1`：只記一筆警告並跳過該行，同一份檔案的其餘訊息與其他來源照常索引。
- 內容為空白時直接略過，不記警告。

讀取位置固定是 `<workbeeDataDir>/transcripts`，不需要個別設定；要換位置就改上面四層的 `workbeeDataDir`。關閉這個來源時設定：

```sh
export SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES=workbee
```

建立與檢查索引：

```sh
smilework transcripts index
smilework transcripts status
```

索引完成後，`curator` 與 `full` profile 的 `transcript_search` 可以指定 `source: "workbee"` 只搜 WorkBee 的對話，`transcript_read` 用 `sessionRef` 讀出完整 session。

## 標準蜂群編排流程

主代理（Orchestrator）、WorkBee MCP 與 SmileWork 的標準分工是五步：

1. 主代理呼叫 SmileWork `work_ready`（可傳 `disjointBatch: true` 或 `excludeConflicting: true`）。`disjointBatch: true` 會排除 `scopePaths` 為空的項目，一次挑出 `scopePaths` 互不重疊、也不會撞上未過期 `in_progress` 工作的整批任務，並在 `excludedConflicts` 回報排除筆數；回傳結果也會附上 `expiredLeases`，列出租約已過期的進行中工作（含 `workId`、`owner`、`workerSessionId`、`leaseExpiresAt`、`scopePaths`）。
2. 主代理呼叫 WorkBee `bee_spawn`，帶入 `projectId`、`workId`、`scopePaths`、`profile: "editor"`、`keepWorktree: true`，取回每筆任務的 `sessionId`、`worktreePath` 與 `branchName`。
3. 主代理對每張單呼叫 SmileWork `work_update`，把狀態改成 `in_progress` 並綁定 `worktreePath`、`branchName`，同時寫入 `workerSessionId` 與 `leaseTtlSeconds`（整數 `1`–`86400` 秒，建議 `300` 秒；同一個 `owner` 進行中再次傳入 `leaseTtlSeconds` 可續期）。租約逾時後，工作會出現在 `work_ready` 的 `expiredLeases` 中，供其他代理帶 `takeover: true` 接手，不會永久鎖住範圍。
4. 主代理透過 WorkBee 端的 `bee_status`（如 `wait: true`、`waitMode: "any"` 等等待機制依 WorkBee 端實際版本為準）等工蜂完工，接著呼叫 SmileWork `verify_run` 取得驗收證據；通過後合併分支並 `work_complete` 結案。
5. WorkBee 在結案時寫入 `<workbeeDataDir>/telemetry.jsonl`，必要時同步寫 `<workbeeDataDir>/transcripts/<sessionId>.jsonl`。Transcript 由 `smilework transcripts index` 增量納入；telemetry 的匯入與評分見下一節。

## 遙測與評分

以下兩個 CLI 指令皆已提供：

```sh
# 增量匯入外接碟或預設目錄的 WorkBee 遙測
smilework telemetry ingest [--json]

# 檢視 Worker 或 Orchestrator 評分表
smilework score --role worker --project . --since 7d --group-by harness,model,profile
smilework score --role orchestrator --project . --since 7d --group-by createdBy
```

- **`smilework telemetry ingest [--json]`**：依上述四層 `workbeeDataDir` 路徑以唯讀方式增量讀取 `telemetry.jsonl`，以 `run_id` 冪等寫入 `run_telemetry`，並以 `inode` 與位元組 `offset` 追蹤游標（支援 `.1` 輪替補讀與截斷重讀）。若遙測行缺少 `projectId`，會依 `workId` 所屬專案或 `projectRoot`（含已登記 worktree 路徑）自動補齊；資料目錄或檔案不存在時回傳非致命警告並正常結束。
- **`smilework score --role worker|orchestrator [--project <路徑>] [--since <時間>] [--group-by <欄位>] [--compare-prefix <A> <B>] [--json]`**：以確定性 SQL 聚合本地資料庫（0–100 分，四捨五入至小數一位），不呼叫模型、不連網：
  - **`--role worker`**：聚合 `run_telemetry`，從 `Outcome`（50%：一次通過率、非中止比例）、`Context & Cache`（30%：加權快取命中率、前綴穩定度、輸出溢流控制）與 `Execution`（20%：Preflight 通過率、沙箱乾淨率、步數效率）三個維度評分，並計算通過工作的平均 uncached input tokens。支援 `--group-by`（`harness`、`model`、`profile`、`promptPrefixHash`，預設 `harness,model,profile`）與 `--compare-prefix <A> <B>`（兩個 `promptPrefixHash` 的 A/B 切片對照）。
  - **`--role orchestrator`**：聚合工作、事件、證據與 `run_telemetry`，從 `Delegation Yield`（40%：派工一次通過率）、`Spec Stability`（25%：規格穩定度）、`Scope Hygiene`（20%：範圍切分準度）與 `Plan Cost Efficiency`（15%：依專案中位數標準化的計畫單位成本）四個維度評分。支援 `--group-by`（`createdBy`、`createdByModel`、`planId`，預設 `createdBy`）。
  - **`--project` 與 `--since`**：省略 `--project` 時跨專案聚合；`--since` 支援 ISO 8601 時間或相對時間（`7d`／`24h`／`30m`），`worker` 比對 `ended_at`、`orchestrator` 比對 `created_at`。樣本數小於 5 的切片會標註低樣本警示，並列出每個切片的問題工作 ID 供下鑽追查。

## SmileWork Studio 監控與評分分析

從原始碼執行 `bun run ui` 啟動 SmileWork Studio 後，可直接在網頁介面檢視多路工蜂狀態與評分報表：

- **自動監聽遙測**：只要有瀏覽器連線，Studio 後端就會自動監聽並背景增量匯入 `<workbeeDataDir>/telemetry.jsonl`（同時搭配定時輪詢補底），匯入新紀錄後透過 WebSocket 即時推播更新；外接硬碟未掛載或資料目錄不存在時會安靜跳過，不建立目錄也不拋錯，待掛載後自動接上。
- **Swarm Live 多路展開面板**：看板頂部的即時代理動態列（`LiveAgents`）可展開檢視每位代理同時執行的多路工蜂任務，逐筆顯示 `workerSessionId`（`session: ...`）、精簡 `worktreePath` 與即時租約倒數狀態（如 `剩餘 Xm Ys` 或 `租約已過期` 警示）。
- **評分總覽（Scorecard）**：切換至「評分總覽」分頁可切換 `Worker 子代理` 與 `Orchestrator 主代理` 雙視角，依時間區間（全部／`24h`／`7d`／`30d`）、專案範圍（僅目前專案／全部專案）、分組欄位勾選及 Worker A/B 前綴對照篩選切片。點選任一切片可下鑽列出問題工作 ID（最多 50 筆），再點選工作 ID 即可檢視對應的 `run_telemetry` 執行明細（`runId`、`sessionId`、`harness`、`model`、`steps`、`uncached` tokens、`duration` 與 `completedCommit`），並可直接開啟工作詳情或跳轉對話紀錄。

## 確認連線

先跑一次 `smilework doctor`，確認「WorkBee 資料目錄」顯示的路徑是外接碟掛載點；外接碟沒插上時只會是提示，不算失敗。接著在 WorkBee 端用 `workbee mcp` 註冊它自己的伺服器，`bee_*` 工具由 WorkBee 提供，SmileWork 不需要、也不會轉發。

要確認 transcript 這一側通了，先在資料目錄放一份 v1 session，執行 `smilework transcripts index` 後用 `smilework transcripts status` 看 `workbee` 來源的筆數；再用 `transcript_search` 帶 `source: "workbee"` 搜尋關鍵字，確認 `sessionRef` 是 `workbee:<sessionId>`。要確認遙測匯入通了，可執行 `smilework telemetry ingest --json` 檢視 `inserted` 與游標狀態，再用 `smilework score --role worker` 或在 Studio 的「評分總覽」分頁確認報表輸出。
