# WorkBee

WorkBee 是執行端的蜂群調度器。它自己提供 MCP 伺服器（`workbee mcp`），負責一次派出多隻工蜂、建立各自的 worktree 與分支，並把 session 對話與執行遙測寫回資料目錄。SmileWork 不代理 `bee_*` 工具，只負責工單、驗收證據、索引與報表；兩邊靠共用的 `workId`、`sessionId` 與同一個資料目錄對接。

## 與 SmileWork 的分工

| 責任 | WorkBee | SmileWork |
| --- | --- | --- |
| 工單生命週期 | 依帶入的 `workId` 執行 | 建立、認領、送審、結案 |
| 併發調度 | `bee_spawn`／`bee_status` 管理工蜂與 worktree | `work_ready` 提供互不衝突的待辦單 |
| 驗收 | 回報結果與分支 | `verify_run` 取得證據、檢查 diff 與 `scopePaths` |
| 資料落地 | 寫 `<workbeeDataDir>/transcripts/` 與 `telemetry.jsonl` | 唯讀索引 transcript，規劃中匯入 telemetry |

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
- `telemetry.jsonl`：每個 run 的遙測紀錄，匯入指令規劃中。

`smilework doctor` 會檢查這個目錄，目錄不存在時只列警告（advisory），不會讓指令失敗。

## 外接碟未掛載時

外接硬碟沒插上、掛載點不存在時，SmileWork 的行為是：

- `smilework transcripts index` 照常成功：跳過 `workbee` 來源，其他來源（Claude Code、Codex、OpenCode、Pi）不受影響，`errors` 維持空陣列。
- 不會建立 `<workbeeDataDir>` 或 `transcripts/`，也不會嘗試寫入。
- 先前索引過的 WorkBee 內容仍留在索引裡，只是這次不增量更新；重新掛載後再跑一次 `transcripts index` 就會補齊。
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

1. 主代理呼叫 SmileWork `work_ready`，取得多張待辦單。規劃中的 `disjointBatch: true` 會一次挑出 `scopePaths` 互不重疊、也不會撞上現有 `in_progress` 的整批任務，並附上租約已過期的 `expiredLeases`。
2. 主代理呼叫 WorkBee `bee_spawn`，帶入 `projectId`、`workId`、`scopePaths`、`profile: "editor"`、`keepWorktree: true`，取回每筆任務的 `sessionId`、`worktreePath` 與 `branchName`。
3. 主代理對每張單呼叫 SmileWork `work_update`，把狀態改成 `in_progress` 並綁定 `worktreePath`、`branchName`。規劃中的 `workerSessionId` 與 `leaseTtlSeconds`（建議 300 秒）會一併寫入租約，讓逾時的工作可以帶 `takeover: true` 被接手，不會永久鎖住範圍。
4. 主代理用 WorkBee `bee_status`（規劃中的 `wait: true`、`waitMode: "any"`）等工蜂完工，接著呼叫 SmileWork `verify_run` 取得驗收證據；通過後合併分支並 `work_complete` 結案。
5. WorkBee 在結案時寫入 `<workbeeDataDir>/telemetry.jsonl`，必要時同步寫 `<workbeeDataDir>/transcripts/<sessionId>.jsonl`。Transcript 由 `smilework transcripts index` 增量納入；telemetry 的匯入與評分見下一節。

第 1、3、4 步標成「規劃中」的參數目前尚未提供，現階段請用既有的 `work_ready`、`work_update`（含 `takeover`）與 `verify_run`；本節列的是對接時要對齊的目標介面，不是已經可以呼叫的欄位。

## 遙測與評分（規劃中）

以下兩個指令**規劃中，尚未提供**，目前執行會得到未知子命令的錯誤：

```sh
# 匯入外接碟或預設目錄的 WorkBee 遙測
smilework telemetry ingest --json

# 檢視子代理評分表（依 harness / model / profile / promptPrefixHash）
smilework score --role worker --project . --since 7d --group-by harness,model,profile
```

規劃中的行為是：`telemetry ingest` 以 `run_id` 冪等匯入 `run_telemetry`，缺 `projectId` 時依 `workId`、`projectRoot` 反查；`score` 以確定性 SQL 統計出 Worker 視角（驗收品質、快取與成本、執行健康度）與 Orchestrator 視角（派工一次通過率、規格穩定度、範圍切分準度、計畫單位成本）兩張表，不呼叫模型。在那之前，`transcript_search` 與 `transcript_read` 是查 WorkBee 對話的唯一入口。

## 確認連線

先跑一次 `smilework doctor`，確認「WorkBee 資料目錄」顯示的路徑是外接碟掛載點；外接碟沒插上時只會是提示，不算失敗。接著在 WorkBee 端用 `workbee mcp` 註冊它自己的伺服器，`bee_*` 工具由 WorkBee 提供，SmileWork 不需要、也不會轉發。

要確認 transcript 這一側通了，先在資料目錄放一份 v1 session，執行 `smilework transcripts index` 後用 `smilework transcripts status` 看 `workbee` 來源的筆數；再用 `transcript_search` 帶 `source: "workbee"` 搜尋關鍵字，確認 `sessionRef` 是 `workbee:<sessionId>`。
