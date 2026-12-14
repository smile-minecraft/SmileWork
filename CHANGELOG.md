# 變更紀錄

## 0.6.0 - 2026-12-15

這個版本全面對齊 WorkBee v0.4.0+ 遙測、逐字稿與評分契約，補齊全 21 個 MCP 工具的 `ToolAnnotations`，並完成核心驗證閘門、工作生命週期／租約、Git Hooks／Relink、匯出匯入與知識一致性、逐字稿索引，以及 SmileWork Studio 前後端的 P0／P1／P2 缺陷修復。

### 新增

- WorkBee v0.4.0+ 遙測契約與 migration 0007（`#33`）：`telemetry ingest` 同時支援巢狀物件與舊版扁平欄位，支援 `maxSteps = 0`（無上限），補齊 `telemetry.jsonl.1..N` 多檔輪替、linked worktree 反查主專案、`~/.config/workbee/config.toml` 的 `data_dir` 解析，以及從 `raw_json` 自動回填既有歸零指標。
- 全 21 個 MCP 工具補齊 `ToolAnnotations`（`#32`）：為每個工具加上 `readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint` 與載入期防護；透過精簡 `worker` schema 敘述維持 12 個工具與 3,000 `o200k_base` token 硬上限。
- WorkBee 逐字稿契約升級與專案歸屬（`#37`）：放寬 `workId`／`toolName` 為選填、解析 `user` 訊息首部 worktree 標頭並交叉比對 `run_telemetry` 與專案登記表，並以 state contract 版本自動重播補回先前被跳過的對話。
- 文件同步（`#39`）：更新 `docs/hosts/workbee.md` 與 `docs/hosts/README.md`，補齊 WorkBee v0.4.0+ 遙測、逐字稿、MCP Annotations 與 ACP 調度說明。

### 變更

- 評分引擎與 Scorecard 升級（`#35`）：識別 `stalled`／`context_exhausted` 中止狀態、`maxSteps = 0` 排除出 `stepEfficiency` 分母並在 Scorecard 顯示 `steps <n>/∞`、`cacheHitRate` 上界夾緊至 `1`，Orchestrator 無遙測時 `planCostRaw`／`planCostMedian` 改為 `null`。
- `knowledge_read` 回傳的 `entry` 補上樂觀鎖欄位 `version` 與 `scopePaths`（`#44`）；`work_complete` 與 `work_review` 統一經由 `requireWorkProject` 解析專案（`#44`）。

### 修正

- 驗證閘門、工作生命週期與租約安全（`#31`、`#40`、`#44`）：修補 `scanUnifiedDiff` hunk 行號追蹤、合約 `cwd` 端到端串接、以 NFA 狀態機實作 `scopePatternsOverlap`、非 git 與長窗迴圈熔斷、`resolveWorkRoot` 同專案歸屬與相對／`~/` 路徑解析、主代理代續期與過期租約換 session 接手、低風險 `bugfix` 通過後新鮮度檢查、`contractOverrideRecord` 稽核判定、交易內 `refreshBaseCommit`、`diff-hygiene` untracked 檔案歸屬，以及雙程序併發 `ALTER TABLE` 升級保護。
- Git 環境隔離、Hooks 與專案 Relink（`#34`）：呼叫 git 子程序前清除 `GIT_*` 環境變數、修正 `prepare-commit-msg` trailer 位置與空訊息保護、`hooks check` 提高 `maxBuffer` 至 64 MiB 並加上 `--no-ext-diff` 與 `core.quotepath=off`、修正 `project relink` 旗標解析與他專案衝突防護並同步 rebase `work_items.worktree_path`。
- 匯出匯入與知識一致性（`#36`、`#44`）：修正 `exportCurrent` 由 `knowledge-store/` 解析快照並防路徑逃逸、`importPackage` 改存相對快照路徑且不再將 `current_version` 倒退、`knowledge_promote` 保留 `scopePaths`、`knowledge_revert` 阻擋 `retired` 項目、`health.ts` 僅計入 `read`/`brief_hit` 並以 `IS NULL` 正確統計全域命中。
- MCP 環境隔離與 Studio 前後端（`#38`、`#42`、`#43`）：`ToolContext` 透傳 `env`/`cwd` 至 `status`/`transcript_*`/`verify_run`；Studio 知識 CRUD 改走內容檢查與檔案落地、`KNOWLEDGE_ENTRY_NOT_FOUND` 回 404、`RealtimeHub` 透傳 `env` 並補齊 `run_telemetry` 水印與超過 100 筆事件分批讀取；修正前端 `TranscriptsWorkspace` 回應契約崩潰、`WorkInspector` 移除誤傳 `takeover` 並補上 `handoff`/`rulings` 與最新 3 筆證據、`LiveAgents` 已結案工作不掛過期租約警示、`ScorecardWorkspace` 跨專案反查，以及 CLI 旗標與 `/api/signals` 邊界驗證。
- 逐字稿索引與讀取邊界（`#41`）：清理孤兒 `sessions` 紀錄、`readFromOffset` 迴圈補讀完整資料、保留 OpenCode v1 損壞 part 的回合、修正 `transcript_read` `nextTurn` 與 `transcript_search` `hasMore` 判斷。

### 已知限制

- 延續 0.5.0 的匯出與看板結構限制：`smilework-export` v1 尚未包含知識 `scopePaths` 與工作 `baseCommit` 獨立欄位；SmileWork Studio（`apps/web`）仍從原始碼啟動且只綁定 loopback；`workbeeDataDir` 僅以唯讀方式存取，外接硬碟未掛載時不建立目錄也不更新遙測與對話。

## 0.5.0 - 2026-12-05

這個版本加入多路工蜂（Swarm）租約調度、綁定 worktree 驗證與 WorkBee 遙測／評分體系，補齊 WorkBee 對話索引、選配 `SmileWork-Id` commit trailer hook，以及 SmileWork Studio 的 Swarm Live 與評分總覽工作區，並新增 `llms.txt` 與 SEO 強化。

### 新增

- Swarm 租約與不重疊整批派發（`#16`、`#20`）：migration 0006 在 `work_items` 新增 `worker_session_id`、`lease_expires_at` 與 `completed_commit`；`work_update` 支援 `workerSessionId` 與 `leaseTtlSeconds`（`1`–`86400` 秒）並於接手過期租約時寫入 `lease_expired` 事件；`work_ready` 回傳 `expiredLeases` 並支援 `disjointBatch: true` 貪婪挑選 `scopePaths` 互不重疊的整批工作。
- WorkBee 遙測匯入與確定性評分卡（`#16`、`#19`、`#22`）：migration 0006 新增 `run_telemetry` 資料表與四層解析 `workbeeDataDir`；新增 `smilework telemetry ingest [--json]` 以 `inode`＋位元組 `offset` 游標唯讀冪等匯入 `telemetry.jsonl`（支援 `.1` 輪替補讀與截斷重讀）；新增 `smilework score --role worker|orchestrator` 計算 Worker（`Outcome` 50%／`Context & Cache` 30%／`Execution` 20%）與 Orchestrator（`Delegation Yield` 40%／`Spec Stability` 25%／`Scope Hygiene` 20%／`Plan Cost Efficiency` 15%）評分表，支援 `--project`、`--since`、`--group-by`、`--compare-prefix` A/B 前綴對照與低樣本警示。
- WorkBee 對話索引（`#17`）：`transcripts` 新增唯讀 `workbee` 來源配接器，驗證 `<workbeeDataDir>/transcripts/<sessionId>.jsonl` v1 契約並以 `[work=… run=… step=…]` 前置標記保留可搜尋脈絡；外接硬碟未掛載時安靜跳過，不影響其他來源；`doctor` 在資料目錄不存在時列為非致命提示。
- 綁定 worktree 驗證與完成 commit 追蹤（`#23`）：工作綁定 `worktreePath` 後，`verify_run`、送審與結案皆以該 worktree 為執行根目錄（遺失時以 `INVALID_CWD` fail closed），`work_complete` 會把目標 git HEAD 寫入 `completedCommit`（非 git 專案為 null）。
- 選配 `prepare-commit-msg` trailer hook（`#18`）：`smilework hooks install --prepare-commit-msg`（選用、預設關閉）可在單一 `in_progress` 工作分支的提交自動附上 `SmileWork-Id: <workId>` trailer；`smilework hooks status` 同時顯示 `pre-commit` 與 `prepare-commit-msg` 安裝狀態。
- SmileWork Studio Swarm Live 與評分總覽（`#27`、`#28`）：Web API 暴露租約明細、`score` 與 `run_telemetry` 查詢，並在瀏覽器連線時背景監聽增量匯入 `telemetry.jsonl`；前端 `LiveAgents` 支援展開多路工蜂狀態與即時租約倒數，新增「評分總覽（Scorecard）」工作區供切片下鑽問題工作 ID、執行明細與對話紀錄。
- 文件與可發現性（`#17`、`#29`）：新增並更新 `docs/hosts/workbee.md`，同步三語 `README`、`docs/README.md` 與 `docs/hosts/README.md`；新增專案根目錄 `llms.txt`（納入 npm `files` 清單）並優化 `package.json` 與 `README` SEO 敘述與關鍵字。

### 變更

- `worker` profile 維持 12 個工具與 3,000 `o200k_base` token 預算上限（`#21`、`#26`）：精簡 `work_ready`／`work_update` 描述與重複的 Zod 範圍說明（domain 層仍維持嚴格邊界驗證），測試改直接依賴 `gpt-tokenizer` 精確計算，移除 chars/4 靜默回退。
- 統一訊號計數來源（`#15`）：`consolidate` prompt 改由 `src/signal/store.ts` 的共用儲存狀態映射讀取未處理訊號數，確保與 `signal_list status=new` 一致。

### 修正

- `isPathInScope` 支援 glob 形式 `scopePaths` 比對（`#24`），避免合法範圍內檔案在送審或結案時誤判越界。
- `prepare-commit-msg` trailer hook 改於 `git commit -v` 的 scissors 分隔線上方插入與檢測（`#25`），避免 trailer 連同 diff 預覽一起被 git 捨棄。

### 已知限制

- 延續 0.4.1／0.4.0 的匯出與看板結構限制：`smilework-export` v1 尚未包含知識 `scopePaths` 與工作 `baseCommit` 獨立欄位；SmileWork Studio（`apps/web`）仍從原始碼啟動且只綁定 loopback；`workbeeDataDir` 僅以唯讀方式存取，外接硬碟未掛載時不建立目錄也不更新遙測與對話。

## 0.4.1 - 2026-11-30

這個版本補上審查基準同步機制：功能分支 rebase 或 merge 到新上游後，可由伺服器把工作的 `baseCommit` 前進到受信任上游與 HEAD 的 merge-base，避免上游帶入的改動卡住送審與結案。

### 新增

- `work_update` 新增 `refreshBaseCommit: true`：由伺服器以受信任 remote-tracking 上游（`refs/remotes/*` 的預設分支）與目前 HEAD 的 merge-base 前進審查基準，不接受呼叫端指定 commit；基準變更時會寫入 `base_commit_refreshed` 事件並增加工作版本。
- 送審與結案階段若所有阻擋的 scope 或 diff 衛生問題都只來自上游，回傳 `BASE_BEHIND_UPSTREAM` 並附上新舊基準、上游 ref 與受影響檔案，提示先同步基準。

### 變更

- `work_update` 改為嚴格輸入 schema，傳入未知欄位（包含直接傳 `baseCommit`）時回傳 `VALIDATION_ERROR`，不再默默忽略。
- 宿主文件補充平行代理的獨立 worktree 規則，以及大型 Swift 專案驗證的 timeout、暖編譯與 `--filter` 用法。

### 已知限制

- `refreshBaseCommit` 只接受 `refs/remotes/*` 的受信任預設分支（`origin/HEAD`、`main`、`master`）；沒有可用 remote-tracking ref 的 repo 會回傳 `UPSTREAM_NOT_FOUND`。
- 基準刷新只會前進：候選基準早於目前 `baseCommit` 時回傳 `BASE_COMMIT_NOT_FORWARD`，不會把審查範圍往後退。

## 0.4.0 - 2026-11-29

這個版本把驗證閘門延伸到重現鏈、驗收條件與路徑合約，加入本機看板 SmileWork Studio，並讓工作綁定 worktree／分支、知識累積命中與老化訊號。

### 新增

- Red-Green 重現鏈：`work_create` 與 `work_update` 新增 `workType`、`requireRepro`、`maxVerifyAttempts`，`workType: "bugfix"` 建立時預設開啟 `requireRepro`。開啟後，送審與結案要求同一條驗證指令先有伺服器簽發的失敗證據，程式碼改過後再通過，且 git 工作區指紋必須不同；`repro-override` ruling 可豁免。
- 驗證迴圈熔斷：`verify_run` 把失敗輸出的重點正規化後算出 `errorSignature`。同一工作連續 3 次失敗且簽章相同、期間工作區指紋有變，或連續／累計失敗達到 `maxVerifyAttempts` 時，`verify_run` 會把 `in_progress` 工作轉成 `blocked`，回傳 `loopBreaker` 資訊並寫入稽核事件。
- 路徑連動驗證合約：專案根目錄的 `.smilework/verify-contracts.json`（version 1）宣告路徑與必要的白名單驗證。改動檔案或 `scopePaths` 命中時，送審與結案（含低風險）要求在目前工作區指紋上有對應 runner／script／args 的伺服器通過證據；設定檔會先以 schema 與既有 runner 白名單檢查，壞檔 fail closed；`contract-override` ruling 可豁免並留下稽核事件。
- SmileWork Studio 本機看板：`apps/web` 提供以 Bun 與 React 寫成的本機 Web App，`bun run ui` 建置後啟動只綁定 `127.0.0.1` 的伺服器，透過 WebSocket 即時推播工作、知識、訊號與對話索引。跨專案顯示 30 分鐘內有異動的代理與工作，可直接跳到該工作；知識支援安全 Markdown 編輯、工具列與分割預覽，手機與平板有對應版面，未儲存的編輯會先確認，知識版本衝突不會蓋掉草稿。
- 工作與 git worktree 綁定：`work_update` 可記錄 `worktreePath` 與 `branchName`，`work_get`、`work_list`、`work_ready` 會帶出綁定資訊。
- `work_ready` 範圍衝突提示：每個可開始的工作附上與同專案進行中工作 `scopePaths` 的交集（`scopeConflicts`）；`excludeConflicting` 可濾掉衝突候選，並以 `excludedConflicts` 回報被排除的數量。
- 知識命中與健康候選：`work_get` 產生 brief 時，把帶出的知識寫成 `brief_hit` 使用事件（寫入失敗不影響讀取）。`status` 提供輕量的 `knowledgeHealth` 摘要，整理提示列出超過 30 天未命中的過時知識，以及帶入工作後仍被 reject／concerns 或新增訊號的低效規則候選，只揭露給整理代理，不會自動退役。

### 變更

- 驗收條件在工作離開 `open` 後凍結；變更需在同一次 `work_update` 附上含 `acceptance-change` 的 ruling，並記錄 `acceptance_changed` 事件，否則回 `ACCEPTANCE_FROZEN`。
- `verify_run` 的失敗證據附上 `errorSignature`，並在熔斷時回傳 `loopBreaker`；`work_get` 的 brief 會列出工作類型與重現鏈要求。
- `work_update` 的 `worktreePath`、`branchName` 可設為 null 清除；brief 會列出目前綁定的 worktree 與分支。
- `work_ready` 啟用 `excludeConflicting` 時，衝突候選不會先佔用 `limit` 名額，過濾後才套用上限。
- `worker` profile 的工具數與 token 預算不變（12 個工具，`tools/list` 仍在 3,000 token 以內），三個 profile 維持 12／15／21。

### 已知限制

- 驗證合約只讀專案根目錄的固定路徑 `.smilework/verify-contracts.json`，不支援多檔合併或繼承；也不是 CI 的替代品。
- 重現鏈在非 git 專案只比對指令與先後順序，沒有工作區指紋可以確認程式碼真的改過。
- 知識健康只提供候選與計數，不會自動退役、改寫或排程背景整理。
- `work_ready` 的衝突偵測只看同專案進行中工作與非空 `scopePaths`；範圍留空的工作不會互相阻擋。
- SmileWork Studio 目前從原始碼啟動，npm 套件的 `files` 不含 `apps/web`；伺服器只綁定 loopback，沒有遠端存取。

## 0.3.0 - 2026-11-23

這個版本把送審與結案的證據閘門收緊，讓改動可追查，並降低多代理同時操作時的資料庫爭用。

### 新增

- MCP stdio 的 stdout guard：`startMcpServer` 把 `console.log/info/debug/warn/dir/trace` 導到 stderr，避免散落輸出破壞 JSON-RPC framing。
- `verify_run` 記錄工作區指紋：`gitHead`、`workingTreeClean`，以及涵蓋 HEAD、status、staged／unstaged diff 與 untracked 檔案的 `treeFingerprint`；驗證期間工作區被改動時標為 `treeChangedDuringRun`。
- 伺服器端 diff 衛生與 `scopePaths` 閘門：掃描新增行的規則繞過／跳過測試寫法（`@ts-ignore`、`@ts-expect-error`、`@ts-nocheck`、`eslint-disable`、`biome-ignore`、coverage ignore、`test/it/describe.skip|todo`、`@Disabled`、`@pytest.mark.skip`、`#[ignore]`、`#[allow(...)]`、`# noqa`、`# type: ignore`）與範圍外改動；必要的例外可用 ruling 寫出規則名稱、`diff-hygiene` 或 `scope-override`。
- `verify_run` 的專案 `script` runner：只執行正規、可執行、非 symlink 的 `scripts/{verify,check,test}.sh`，不接受額外參數，也不經過 shell。
- 多程序 black-box stdio E2E 測試（3 個並行 `smilework mcp` 子程序）與統一的 `scripts/verify.sh`（`bun run verify`）。

### 變更

- 每個伺服器共用一條 lazy SQLite 連線，`registerProject()` 加入 60 秒寫入鎖 fast path，`gitLocationFor()` 加入 5 秒 TTL cache（`gitHeadFor()` 不快取），降低多代理同時寫入的爭用。
- 送審與結案閘門：`work_update` 的 `in_progress → review` 是中高風險工作的送審步驟，需要目前工作區上成功的伺服器證據，並通過 diff 衛生與 `scopePaths` 檢查；同一呼叫降低風險不能繞過。`work_complete` 對中高風險工作套用相同的新鮮證據與 diff 衛生檢查（低風險維持輕量，沒有 `treeFingerprint` 的舊證據仍相容）。
- 認領保護：`open → in_progress` 把 `owner` 設為呼叫者；更新他人 `in_progress` 工作會回 `WORK_ALREADY_CLAIMED`，除非帶 `takeover: true` 或 `handoff` 證據。
- 防冒名審查：`work_review` 只要呼叫方就是 owner，便以 `REVIEWER_IS_OWNER` 拒絕 `approve`，不看 `reviewer` 參數。
- 精簡工具回應：`verify_run` 的完整輸出留在 `outputPath`，回應只帶 2 KB 的 `stdout`／`stderr` 尾端、`outputTail`、`errorHighlights` 與 `responseTruncated`；`work_update` 把回應中的證據 `output` 截到 500 字並標 `outputTruncated`，`work_get` 仍回傳全文。
- 精簡 `worker` profile 的工具描述，序列化後的 `tools/list` 維持在 2,886 `o200k_base` token（3,000 token 預算內）。

### 修正

- `src/work/crud.ts` 的 `loadEvidence` 改按 `created_at, rowid` 排序，同一次呼叫新增的多筆證據會維持寫入順序。
- `verify_run` 的證據寫入改在 `withImmediateTransaction` 內執行。

### 已知限制

- `work_review` 仍可直接把 `in_progress` 工作改成 `review`；完整的證據、diff 衛生與範圍檢查由 `work_complete` 落實。
- 測試若留下未被忽略的 untracked 檔案，需要再跑一次乾淨的驗證，工作區指紋才會相符。
- `script` runner 會檢查正規檔案、非 symlink、可執行與路徑範圍，但不會阻止代理修改 `scripts/verify.sh` 本身；改動會出現在 diff 與 scope 檢查。

## 0.2.1 - 2026-11-11

這個版本讓非高風險工作可以直接結案，並改善驗收比對與 Swift 驗證的診斷。

### 修正

- 驗收結果的比對改用 NFKC、收合連續空白並去掉前後空白，資料庫與回傳仍保留工作定義的原始字串。真的不一致時，`ACCEPTANCE_INCOMPLETE` 的 `data.suggestions` 提供 `missing`、`reported` 與 `distance`，訊息最多列出 3 條缺少，其餘以「另有 N 條缺少」表示。
- `verify_run` 在 macOS 上使用實際的 Swift 工具鏈：PATH 的 `swift` 若是 `/usr/bin/swift` 系統 stub，會以 `/usr/bin/xcrun --find swift` 依 `DEVELOPER_DIR` 或 `xcode-select` 的設定解析；xcrun 失敗時退回 PATH 的 `swift`。Swift 失敗且輸出出現 `Invalid manifest`，或同時出現 `Undefined symbols` 與 `PackageDescription` 時，結果附上 `hint`，並寫進 evidence details、輸出檔與 summary。單獨出現 `PackageDescription` 或 `Undefined symbols` 不會誤報。
- 結案寫入的 `acceptanceResults.items[].criterion` 保留工作定義的原始字串（包含前後空白），修正匯入後的工作在匯出時出現 `DATABASE_ACCEPTANCE_MISMATCH` 的回歸。

### 變更

- `work_complete` 允許非高風險工作從 `in_progress` 直接結案，條件是驗收、證據與依賴都通過。高風險工作仍須在 `review` 狀態、由非 owner 的審查者 `approve`，並至少有一筆成功且未逾時的伺服器證據。`open` 與 `blocked` 仍須先轉到 `in_progress`。目前版本記錄的 `reject` 會擋下非高風險的直接結案；工作改版後，那筆 `reject` 視為舊版本。
- `work_update` 回傳新增的 `addedEvidence`，只包含本次新增的一般證據（`handoff` 與 `ruling` 不算），沒有新增時是空陣列。`data.evidence` 仍保留完整清單。

### 已知限制

- `worker` 的 `tools/list` 是 2993／3000 token（o200k），只剩 7 token；後續新增工具描述前要先量測。
- `work_update` 目前可以把 `risk` 從 `high` 改成 `low` 再直接結案。這是既有行為，沒有在 0.2.1 修正，後續要處理。
- `verify_run` 的 Swift 提示只說明工具鏈的選擇；實際能不能執行 SwiftPM 仍取決於機器上的 Xcode 或 Command Line Tools。

## 0.2.0 - 2026-11-09

這個版本讓多個代理在同一份工作與知識上接得下去，也修掉實際使用時卡住的專案解析、migration 與匯出問題。未單獨發佈，內容包含在 0.2.1。

### 新增

- 非 git 資料夾的專案身分：以正規化絕對路徑雜湊出 `projectId`；有舊 `.ultrawork/tasks.json` 時優先接回匯入時的 projectId。`Test-Server-Folia` 等資料夾可以直接使用工作類工具。
- 工作建立時記錄 `baseCommit`（git HEAD）。`work_get` 的 brief 與審查提示會列出可直接執行的 `git diff <baseCommit>`；非 git 專案為 null。
- 跨代理交接：`work_update` 的 `evidence` 新增 `kind: handoff`，用 `details` 記錄目前狀態、做過的決定、下一步與還沒驗證的事。`work_get` 預設帶出最新一份，brief、審查與結案回傳都看得到。
- 決定紀錄：`work_update` 的 `evidence` 新增 `kind: ruling`，記錄決定、理由與錯了會怎樣。審查與結案回傳會帶上所有 rulings。
- 知識的 `scopePaths`：`knowledge_write` 可以標註專案內相對路徑 glob。`work_get` 產生 brief 時，會把與工作 `scopePaths` 對得上的 decision／pitfall 列在「相關知識」，附 ID 與一句摘要。
- Pi 宿主支援：`smilework link` 會連結 `~/.pi/agent/skills` 與 `<repo>/.pi/skills`，`doctor` 會檢查 Pi 技能連結；對話索引支援 `~/.pi/agent/sessions/--<slug>--/*.jsonl`。
- migration 內容雜湊：`schema_migrations` 記錄每個 migration 的 sha256。已套用的檔案被修改、改名或刪除時，啟動會以 `MIGRATION_HASH_MISMATCH`、`MIGRATION_RENAMED` 或 `MIGRATION_FILE_MISSING` 停止。

### 修正

- `export-v3` 在 `--project` 與 `--global` 指向同一個 `.ultrawork` 時，只讀一次並以 project 層匯出，不再產生重複的知識、訊號與 raw 檔。
- `import` 在套用階段失敗時，CLI 回非零結束碼；補上回歸測試。
- 非 git 的路徑專案會接回已登記的上層資料夾，先在 `X` 建工作、之後從 `X/plugins` 開啟時不會變成另一個專案。`/` 與系統暫存根目錄不建立路徑專案。
- `work_update` 的 `output` 證據缺少 `path` 時，下一步會說明改用 `kind: note` 或 `verify_run`。
- `work_complete` 在非 `review` 狀態被呼叫時，下一步會給出實際的 `work_review` 與 `work_complete` 版本號指令。
- 資料庫 JSON 欄位損壞、冪等鍵快取回放內容不完整時，回 `INTERNAL_ERROR` 並附實體與欄位，不再假裝成功或回空值。
- 高風險結案要求至少一筆成功且未逾時的伺服器證據；失敗或 details 損壞的證據不再能讓工作通關。

### 變更

- `doctor` 與 `status` 顯示設定檔解析後的 profile，並接受 `config.jsonc`、`.smilework.jsonc` 的設定。
- `disabledTools` 包含未知工具名稱時會留下警告，不再默默忽略。
- `smilework link` 預設處理 Claude Code；偵測到 `~/.pi` 或專案 `.pi` 時一併處理 Pi。新增 `--host all|claude|pi`。

### 已知限制

- `smilework-export` v1 尚未包含知識的 `scopePaths`，匯出再匯入後會是空陣列。
- `baseCommit` 存在 `work_items` 與建立事件中，但匯出格式的 work 記錄沒有獨立欄位。
- Pi 的 session 資料夾 slug 在路徑含連字號時無法無損還原；索引優先使用 session 紀錄裡的 `cwd`，slug 只在缺少 `cwd` 時當備援。
- `work_update` 的 `handoff`／`ruling` 內容放在 `details`，格式由工具描述與執行時的驗證約定，不是獨立的巢狀 schema（為了讓 worker 的 tools/list 維持在 3000 token 以內）。

## 0.1.1 - 2026-11-07

發佈流程改由 GitHub Actions 執行。這個版本沒有功能變更。

### 修正

- npm 頁面的 README 更新為目前的安裝說明與預設 `worker` profile。

### 變更

- 新增 tag 觸發的發佈 workflow，以 npm Trusted Publishing（OIDC）發佈並產生 provenance。
- `package.json` 加入 `publishConfig.access: public`。

## 0.1.0 - 2026-11-07

第一版。已發佈到 npm（`smilework@0.1.0`）與 GitHub Release（`v0.1.0`）。

### 新增

- MCP stdio 伺服器，提供 21 個工具、3 個資源與 3 個提示。
- 三種工具 profile：`worker`（12）、`curator`（15）、`full`（21），可用環境變數或使用者層設定選擇，專案層設定只能停用工具。
- 工作流程：建立、讀取、列表、可開始清單、更新、依賴、審查與結案。支援樂觀鎖、冪等鍵與事件紀錄。
- 結案閘門：驗收結果、證據、依賴、高風險審查與伺服器證據；不符合時回傳固定錯誤碼與下一步。
- `verify_run`：以白名單 runner 執行驗證，限制 script、參數與工作目錄，輸出寫成伺服器簽發的證據。
- 知識：寫入前靜態檢查、版本、歷史、還原、退役、升級、搜尋與讀取。
- 訊號：記錄糾正、失敗、修好、審查退回、教訓與其他訊號，支援標記與處理理由。
- 對話：Claude Code、Codex 與 OpenCode 的對話紀錄索引、搜尋與讀取。
- 匯出與匯入：`smilework-export` v1 格式與 JSON Schema、從本機資料庫匯出、舊版 `.ultrawork/` 匯出、匯入與 dry-run。
- CLI：`mcp`、`project`、`doctor`、`hooks`、`transcripts`、`link`、`usage`、`export`、`export-v3`、`import`。
- SQLite migration、WAL、`busy_timeout` 與交易輔助，支援多個程序共用同一個資料庫。
- 宿主設定文件：Claude Code、OpenCode、Codex 與整理代理。

### 已知限制

- 只提供 stdio 傳輸，沒有 HTTP 常駐程式。
- 不在伺服器內呼叫 LLM，也不做雲端同步。
