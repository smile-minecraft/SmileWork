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
4. WorkBee 自己設定檔的 `[storage] data_dir`：`$WORKBEE_CONFIG` 指定的檔案，否則 `$XDG_CONFIG_HOME/workbee/config.toml`，預設 `~/.config/workbee/config.toml`
5. 預設 `~/.workbee`

五層都只解析路徑，不會建立目錄；空字串視同未設定。第四層讀的是 WorkBee 的 TOML 設定，只認 `[storage]` 段的 `data_dir`（頂層寫成 `storage.data_dir` 也接受），註解與引號會一併處理；檔案不存在或沒寫這個鍵就往下走。要固定指向外接碟時，可以在使用者層設定寫死，讓 MCP 伺服器與 CLI 都吃到同一個值：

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
- `telemetry.jsonl`：每個 run 的遙測紀錄，可用 `smilework telemetry ingest` 增量匯入，或在啟動 Studio（`bun run ui`）時由背景自動監聽匯入；輪替後的舊檔 `telemetry.jsonl.1`、`.2`…一併補讀。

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
| `workId` | 否 | 對應的 SmileWork 工單。WorkBee 端是 `Option<String>`，ACP 與 CLI session 多半沒綁工單，值是 `null` 或整個鍵不存在都不影響索引。 |
| `step` | 是 | 該 session 內的步驟序號，數字或非空字串都可以。 |
| `role` | 是 | `user`、`assistant`、`tool` 或 `system`。 |
| `toolName` | 否 | 工具呼叫的工具名稱，會成為搜尋結果的 `toolName`；非工具訊息常見 `null`。 |
| `content` | 是 | 可搜尋的訊息文字。 |

一行長這樣：

```json
{"schemaVersion":1,"ts":"2026-11-05T09:00:03.000Z","sessionId":"wb-session-1","runId":"wb_run_1","workId":"work-alpha-1","step":3,"role":"tool","toolName":"read","content":"src/queue.ts: cache key ignores tenant id"}
```

沒有綁工單的 session 會是 `"workId":null` 或整行沒有這個鍵，兩者都照樣索引。

索引轉換的規則：

- 回合數從 `user` 訊息起算，同一個回合內的 `assistant`、`tool` 共用該回合。
- 時間用 `ts`，角色用 `role`，文字用 `content`，工具名稱用 `toolName`。
- `workId`、`runId` 與 `step` 目前沒有獨立欄位，會以 `[work=… run=… step=…]` 前置標記併進可搜尋的文字；沒有 `workId` 時縮成 `[run=… step=…]`。仍可用工單或 run 反查對話。
- 畸形 JSON 行、缺少必填欄位，或 `schemaVersion` 不是 `1`：只記一筆警告並跳過該行，同一份檔案的其餘訊息與其他來源照常索引。
- 內容為空白時直接略過，不記警告。

### 專案歸屬

WorkBee 的逐字稿沒有 cwd 欄位，專案只能從兩條線索回推：

1. **`user` 訊息首部的 `worktree: <path>` 標頭**：工蜂的第一則訊息常以環境標頭開頭，例如 `worktree: /Volumes/Smile-Data/t3-worktrees/... (branch fix/x)`。解析只看訊息開頭 12 行、遇到空行就停，鍵名接受 `worktree`、`worktree_path`、`project`、`project_root`、`repo`、`cwd` 等寫法；值必須像路徑（`/`、`~` 或磁碟機開頭），`worktree: linked` 這類字面值會被忽略，行尾的 `(branch …)` 註解與引號會先去掉。
2. **主資料庫 `run_telemetry` 的交叉比對**：同一個 `session_id` 的遙測紀錄依 `ended_at` 取最新 5 筆，用 `project_id`（換算成專案根目錄）、`project_root` 與 `worktree_path` 當候選；主資料庫還沒有 `run_telemetry` 時就當作沒有這條線索。

兩條線索拿到的通常是 linked worktree 的路徑，索引會再對回主專案根目錄：先查 `projects` 與 `project_worktrees` 的登記路徑（正規化路徑與 realpath 都比對），查不到才用 git 解出該 worktree 的主 worktree（`rev-parse --show-toplevel`、`rev-parse --git-common-dir`、`git worktree list --porcelain`）。因此 T3 Code 自己開的 worktree 也能歸到主專案，`transcript_search` 指定 `project` 時才對得上；兩條線索都認不出來時保留原路徑，完全沒有線索就不帶專案。

放寬 `workId`／`toolName` 之前建立的舊索引，下一次 `smilework transcripts index` 會把 WorkBee 的檔案整份重讀一次，先前被丟棄的訊息自動補回來，不需要手動 `--rebuild`。

讀取位置固定是 `<workbeeDataDir>/transcripts`，不需要個別設定；要換位置就改上面五層的 `workbeeDataDir`。關閉這個來源時設定：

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

## WorkBee v0.4.0+ 編排能力

以下由 WorkBee 端提供，SmileWork 不呼叫、不轉發也不解析；欄位與行為以 WorkBee 端實際版本為準，這裡只列主代理編排時用得到、以及與 SmileWork 資料落地對接的部分。

| 項目 | 用途 | SmileWork 端對接點 |
| --- | --- | --- |
| `batchId` | 一次派出的整批工蜂共用同一個批次識別，回報時可對照同一批任務。 | `work_ready` 的 `disjointBatch: true` 挑出的整批工作；每張單仍各自以 `work_update` 綁 `worktreePath` 與 `branchName`。 |
| `detail: "compact"` | WorkBee 工具的精簡回傳模式，只留必要欄位，省 orchestrator 的 context。 | 只影響工具回傳內容；SmileWork 讀的是資料目錄裡的檔案契約，`telemetry.jsonl` 與 `transcripts/*.jsonl` 的欄位解析不變。 |
| `mergeConflicts` | 回報分支合併時的衝突資訊。 | 有衝突先解掉再跑 `verify_run`，通過後才 `work_complete`；SmileWork 的 `scopePaths` 檢查仍以呼叫端 worktree 從 `baseCommit` 以來的整份 diff 為準。 |
| `dependencyNotes` | WorkBee 端對任務相依與建議順序的補充說明。 | 正式相依以 `work_create`／`work_update` 的 `dependsOn` 為準，`work_ready` 只回相依已完成的工作。 |
| `allowPublishPr` | 控制工蜂可否自行發布 PR。 | 允許時，工蜂發布前仍要先留下 `verify_run` 證據；PR 由工蜂開，主代理審核與合併。 |
| `confirm_publish_pr` | 發布 PR 前的明確確認動作。 | 確認通過才推送分支與開 PR；SmileWork 端不參與這個確認。 |
| `outputSchema` | WorkBee 工具（`bee_*`）宣告的結構化輸出 schema。 | SmileWork 這 21 個工具目前不宣告 `outputSchema`，回傳仍是一般的 tool result。 |
| `workbee bench` | WorkBee 的基準測試子指令，用來量測工蜂在不同模型／提示下的表現。 | SmileWork 端對應的報表是 `smilework score`（`--role worker` 或 `--role orchestrator`），只讀已匯入本地資料庫的 `run_telemetry`，不會呼叫 WorkBee 的子指令。 |

## T3 Code ACP 派遣的追蹤指令

主代理透過 T3 Code 以 ACP 派遣子代理時，WorkBee 不在那條派遣路徑上：沒有 `bee_spawn` 就沒有帶入的 `workId`／`projectId`，遙測與逐字稿的歸屬會缺。做法是把追蹤資訊以 HTML 註解寫在派遣 prompt 開頭：

```markdown
<!-- workbee: {"workId":"work-alpha-1","projectId":"d11eb8add94f81fc","scopePaths":["docs/hosts/workbee.md"],"branchName":"docs/sync-workbee-docs"} -->
```

- WorkBee 會解析這行註解並整段剝除，模型看不到；解析到的欄位會帶進該次執行的遙測與逐字稿，ACP session 因此和 `bee_spawn` 的 session 一樣有 `workId` 與 `projectId`。
- 註解內容是單行 JSON；`scopePaths` 與 `branchName` 只是和 `work_update` 的綁定對照。SmileWork 端不解析也不產生這個註解，只讀 WorkBee 寫出的 `transcripts/<sessionId>.jsonl` 與 `telemetry.jsonl`。
- 沒帶註解也能跑：`workId` 是選填，逐字稿照樣索引（標記縮成 `[run=… step=…]`），專案改由 `worktree:` 標頭與 `run_telemetry` 交叉比對回推；遙測少了 `projectId` 時也是用 `workId` 所屬專案或 `projectRoot` 補齊，只是沒有註解就得多繞幾步，還可能補不到。

## Managed MCP 工具權限分流

SmileWork 的 21 個工具全部標記 MCP `annotations`，四個欄位（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）都必須是布林值；registry 載入時就檢查，缺一個直接失敗，不會等到 `tools/list` 才出錯。`tools/list` 會把標記原樣帶回，`worker`、`curator`、`full` 三個 profile 一致，所有工具的 `openWorldHint` 都是 `false`（不連外網）。

Managed MCP 依 `readOnlyHint` 與 `destructiveHint` 自動分類，只有 `readOnlyHint: true` 且 `destructiveHint: false` 才算唯讀。WorkBee 的 `scout`（唯讀探索）與 `verifier`（驗收）工蜂只看得到這 10 個唯讀工具（`readOnlyHint: true`、`destructiveHint: false`、`idempotentHint: true`）：

`work_get`、`work_list`、`work_ready`、`status`、`signal_list`、`knowledge_search`、`knowledge_read`、`knowledge_history`、`transcript_search`、`transcript_read`。

其餘 11 個寫入型工具（`work_create`、`work_update`、`work_review`、`work_complete`、`verify_run`、`signal_note`、`signal_mark`、`knowledge_write`、`knowledge_retire`、`knowledge_promote`、`knowledge_revert`）都是 `readOnlyHint: false`，不會暴露給唯讀工蜂；其中 `work_update`、`work_complete` 與 `knowledge_write` 另標 `destructiveHint: true`（覆寫既有欄位／不可逆結案／覆寫落地檔並刪除未列出的附檔）。

## 遙測與評分

以下兩個 CLI 指令皆已提供：

```sh
# 增量匯入外接碟或預設目錄的 WorkBee 遙測
smilework telemetry ingest [--json]

# 檢視 Worker 或 Orchestrator 評分表
smilework score --role worker --project . --since 7d --group-by harness,model,profile
smilework score --role orchestrator --project . --since 7d --group-by createdBy
```

- **`smilework telemetry ingest [--json]`**：依上述五層 `workbeeDataDir` 路徑以唯讀方式增量讀取 `telemetry.jsonl`，以 `run_id` 冪等寫入 `run_telemetry`，並以 `inode` 與位元組 `offset` 追蹤游標（支援多檔輪替補讀與截斷重讀）。資料目錄或檔案不存在時回傳非致命警告並正常結束，不建目錄也不動游標。`--json` 的報告含 `dataDir`、`sourcePath`、`warnings`、`inserted`、`duplicates`、`skipped`、`skippedReasons`、`offset`、`inode`、`rotated`、`rotatedFile` 與 `truncated`。
- **`smilework score --role worker|orchestrator [--project <路徑>] [--since <時間>] [--group-by <欄位>] [--compare-prefix <A> <B>] [--json]`**：以確定性 SQL 聚合本地資料庫（0–100 分，四捨五入至小數一位），不呼叫模型、不連網：
  - **`--role worker`**：聚合 `run_telemetry`，從 `Outcome`（50%：一次通過率、非中止比例）、`Context & Cache`（30%：加權快取命中率、前綴穩定度、輸出溢流控制）與 `Execution`（20%：Preflight 通過率、沙箱乾淨率、步數效率）三個維度評分，並計算通過工作的平均 uncached input tokens。支援 `--group-by`（`harness`、`model`、`profile`、`promptPrefixHash`，預設 `harness,model,profile`）與 `--compare-prefix <A> <B>`（兩個 `promptPrefixHash` 的 A/B 切片對照）。
  - **`--role orchestrator`**：聚合工作、事件、證據與 `run_telemetry`，從 `Delegation Yield`（40%：派工一次通過率）、`Spec Stability`（25%：規格穩定度）、`Scope Hygiene`（20%：範圍切分準度）與 `Plan Cost Efficiency`（15%：依專案中位數標準化的計畫單位成本）四個維度評分。支援 `--group-by`（`createdBy`、`createdByModel`、`planId`，預設 `createdBy`）。
  - **`--project` 與 `--since`**：省略 `--project` 時跨專案聚合；`--since` 支援 ISO 8601 時間或相對時間（`7d`／`24h`／`30m`），`worker` 比對 `ended_at`、`orchestrator` 比對 `created_at`。樣本數小於 5 的切片會標註低樣本警示，並列出每個切片的問題工作 ID 供下鑽追查。

### WorkBee v0.4.0+ 遙測契約

WorkBee v0.4.0 把計數器收進巢狀群組，SmileWork 兩種寫法都吃：巢狀的值優先，缺席時退回同名扁平欄位，最後補上資料庫預設值（`maxSteps` 省略時是 16，其餘計數為 0）。

| 巢狀群組 | 讀進 `run_telemetry` 的欄位 |
| --- | --- |
| `tokens` | `input`→`inputTokens`、`cacheRead`→`cacheReadTokens`、`cacheWrite`→`cacheWriteTokens`、`output`→`outputTokens` |
| `cache` | `brokerCacheHits`、`brokerCacheMisses`、`brokerCacheRejections`、`prefixDriftCount`（同名對應） |
| `codeMode` | `searchCalls`→`codemodeSearchCalls`、`execCalls`→`codemodeExecCalls`、`hostCalls`／`toolCalls`→`codemodeHostCalls` |
| `guardrails` | `preflightRejects`、`sandboxOomKills`、`sandboxTimeouts`、`outputSpillCount`、`policyDenies`、`loopBreakerTrips`、`compactionCount`、`execQueueWaitMs`、`ramThrottleMs`（同名對應） |
| `tags` | 只在頂層缺 `workId`／`projectId` 時用來補齊歸屬；整個物件另以 canonical JSON 收進 `tags_json`，原始內容不流失 |

其他對齊項目：

- **`maxSteps: 0` 代表不限步數**（WorkBee 端的 unlimited）：`max_steps` 的 CHECK 已放寬成 `>= 0`，只有整個欄位省略時才沿用預設 16。
- **新的停止原因**：`stopReason` 除了原有的 `completed`、`max_steps`、`timeout`、`loop_breaker`、`cancelled`、`policy_denied`、`failed`，另接受 `stalled` 與 `context_exhausted`；列舉外的字串整行視為無效跳過。
- **`baseCommit`／`completedCommit`**：兩個欄位原樣存進 `run_telemetry`，Scorecard 的執行明細也看得到 `completedCommit`。
- **必填欄位**：`runId`、`sessionId`、`harness`、`model`、`startedAt`、`endedAt`、`durationMs`、`stopReason` 缺任一個，該行記一筆 `skippedReasons` 並跳過，不中斷整批匯入。
- **多檔輪替補讀**：WorkBee 輪替後，舊檔是 `telemetry.jsonl.1`、`.2`…`.N`（數字越大越舊）。游標記錄的 inode 被往後推時，SmileWork 由 `.1` 往上掃到第一個不存在的編號（最多 32 個），找到同 inode 的檔案後從已知偏移量續讀，再依時間順序補讀比它新的輪替檔；`--json` 報告的 `rotatedFile` 指出補讀命中的檔案。
- **專案歸屬反查**：缺少 `projectId`（或它對不到已登記的專案）時，依序看 `workId` 所屬專案與 `projectRoot`。`projectRoot` 先比對 `projects.root_path` 與已登記的 `project_worktrees`；對不到時用 `gitLocationFor` 解出 common dir 與主 worktree（`--show-toplevel`、`--git-common-dir`、`git worktree list`），再回查 `projects.common_dir` 與已登記根目錄，因此 T3 Code 之類自己開的 linked worktree 也能歸到主專案。

一行 WorkBee v0.4.0 的巢狀遙測長這樣：

```json
{"runId":"wb_run_1","sessionId":"wb-session-1","harness":"workbee","model":"gpt-5-codex","startedAt":"2026-11-05T09:00:00.000Z","endedAt":"2026-11-05T09:04:12.000Z","durationMs":252000,"stopReason":"stalled","steps":18,"maxSteps":0,"baseCommit":"c5e63df25c488406a434624b75cfc6016f4fbf48","completedCommit":"9f2ab41a7bd0c3f2a1f5b2c0f8e9d1a3b4c5d6e7","tokens":{"input":18400,"cacheRead":96000,"cacheWrite":2100,"output":3200},"cache":{"brokerCacheHits":12,"brokerCacheMisses":3,"brokerCacheRejections":0,"prefixDriftCount":1},"codeMode":{"searchCalls":4,"execCalls":9,"hostCalls":17},"guardrails":{"preflightRejects":1,"sandboxOomKills":0,"sandboxTimeouts":0,"outputSpillCount":2,"policyDenies":0,"loopBreakerTrips":0,"compactionCount":1,"execQueueWaitMs":120,"ramThrottleMs":0},"tags":{"workId":"work-alpha-1","projectId":"d11eb8add94f81fc","profile":"editor"}}
```

## SmileWork Studio 監控與評分分析

從原始碼執行 `bun run ui` 啟動 SmileWork Studio 後，可直接在網頁介面檢視多路工蜂狀態與評分報表：

- **自動監聽遙測**：只要有瀏覽器連線，Studio 後端就會自動監聽並背景增量匯入 `<workbeeDataDir>/telemetry.jsonl`（同時搭配定時輪詢補底），匯入新紀錄後透過 WebSocket 即時推播更新；外接硬碟未掛載或資料目錄不存在時會安靜跳過，不建立目錄也不拋錯，待掛載後自動接上。
- **Swarm Live 多路展開面板**：看板頂部的即時代理動態列（`LiveAgents`）可展開檢視每位代理同時執行的多路工蜂任務，逐筆顯示 `workerSessionId`（`session: ...`）、精簡 `worktreePath` 與即時租約倒數狀態（如 `剩餘 Xm Ys` 或 `租約已過期` 警示）。
- **評分總覽（Scorecard）**：切換至「評分總覽」分頁可切換 `Worker 子代理` 與 `Orchestrator 主代理` 雙視角，依時間區間（全部／`24h`／`7d`／`30d`）、專案範圍（僅目前專案／全部專案）、分組欄位勾選及 Worker A/B 前綴對照篩選切片。點選任一切片可下鑽列出問題工作 ID（最多 50 筆），再點選工作 ID 即可檢視對應的 `run_telemetry` 執行明細（`runId`、`sessionId`、`harness`、`model`、`steps`、`uncached` tokens、`duration` 與 `completedCommit`），並可直接開啟工作詳情或跳轉對話紀錄。

## 確認連線

先跑一次 `smilework doctor`，確認「WorkBee 資料目錄」顯示的路徑是外接碟掛載點；外接碟沒插上時只會是提示，不算失敗。接著在 WorkBee 端用 `workbee mcp` 註冊它自己的伺服器，`bee_*` 工具由 WorkBee 提供，SmileWork 不需要、也不會轉發。

要確認 transcript 這一側通了，先在資料目錄放一份 v1 session，執行 `smilework transcripts index` 後用 `smilework transcripts status` 看 `workbee` 來源的筆數；再用 `transcript_search` 帶 `source: "workbee"` 搜尋關鍵字，確認 `sessionRef` 是 `workbee:<sessionId>`。要確認遙測匯入通了，可執行 `smilework telemetry ingest --json` 檢視 `inserted` 與游標狀態，再用 `smilework score --role worker` 或在 Studio 的「評分總覽」分頁確認報表輸出。

要確認 ACP 派遣的追蹤註解生效，派遣時把它寫在 prompt 開頭，跑完後執行 `smilework telemetry ingest --json` 匯入，再用 `smilework transcripts index` 索引；`transcript_search` 能用工單號反查到該 session，或遙測紀錄帶著預期的 `workId`／`projectId`，就代表註解有被 WorkBee 解析。要確認 Managed MCP 的分流，看 `tools/list` 有沒有帶回 `annotations`：`readOnlyHint` 為 `true` 的 10 個唯讀工具，才是 WorkBee `scout`／`verifier` 會拿到的集合。
