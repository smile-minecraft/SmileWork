# 驗證合約

驗證合約讓專案用一個宣告式設定檔，把「改到哪些路徑之後，必須先跑過哪些驗證」固定下來。SmileWork 只在送審與結案時讀取設定檔、比對伺服器證據，不會執行設定檔裡的指令，也不會寫入專案。

## 檔案位置

合約放在專案根目錄的固定路徑：

```text
.smilework/verify-contracts.json
```

只讀取這一個檔案，不支援多檔合併或繼承。檔案必須是專案內的普通檔案，不能是 symbolic link，大小上限 256 KiB。設定檔不存在時代表專案沒有宣告合約。

## 格式

```json
{
  "version": 1,
  "contracts": [
    {
      "name": "server-core",
      "paths": ["src/**", "migrations/**"],
      "required": [
        { "runner": "bun", "script": "test" },
        { "runner": "bun", "script": "typecheck" }
      ]
    }
  ]
}
```

| 欄位 | 必填 | 說明 |
| --- | --- | --- |
| `version` | 是 | 固定為 `1`。 |
| `contracts` | 是 | 合約陣列，名稱在同一份設定檔內不可重複。 |
| `contracts[].name` | 是 | 合約名稱，用在錯誤訊息與稽核事件。 |
| `contracts[].paths` | 是 | 專案內相對路徑或 glob，至少 1 項。改動檔案或工作的 `scopePaths` 命中任一項就觸發。 |
| `contracts[].required` | 是 | 必要的驗證，至少 1 項。 |
| `required[].runner` | 是 | `bun`、`npm`、`pytest`、`cargo`、`gradle`、`swift` 或 `script`。 |
| `required[].script` | 否 | 依 runner 的白名單規則；套件 runner 必填，直接 runner 只能省略或填 `test`，`script` runner 填 `verify`、`check` 或 `test`。 |
| `required[].args` | 否 | 傳給 runner 的額外參數，最多 128 個，每個最多 512 字元，不能含 NUL。 |

`paths` 使用與知識 `scopePaths` 相同的 glob 比對。兩邊都是 glob 時（例如合約寫 `src/work/**`、工作範圍寫 `src/**`），會用靜態前綴判斷是否可能重疊，寧可多觸發也不漏掉。

### 白名單規則

`required` 沿用 `verify_run` 的白名單，不允許把任意命令寫進設定檔：

- `bun` 與 `npm`：`script` 必須是 `test`、`lint`、`typecheck`、`check`、`verify` 本體或帶 `:suffix` 的變體，或 `format:check`、`format:verify`。`args` 只允許選測試與調整輸出的讀取型旗標，以及位置參數。
- `pytest`、`cargo`、`swift`：`script` 省略或填 `test`，測試目標與旗標放進 `args`，只能使用各 runner 的白名單旗標。
- `gradle`：只執行 `test` task，額外參數只允許 `--rerun-tasks` 與 `--tests <pattern>`。
- `script`：只允許專案的 `scripts/verify.sh`、`scripts/check.sh`、`scripts/test.sh`，不接受 `args`。

不符合 schema 或含有白名單外指令時，設定檔視為損壞，閘門 fail closed 並回 `CONTRACT_VERIFICATION_REQUIRED`，訊息會列出可修正的位置。

## 觸發與證據比對

送審（`in_progress → review`）與結案（`work_complete`）時：

1. 以工作自 `baseCommit` 以來的改動檔案，加上工作的 `scopePaths`，找出命中的合約。非 git 專案只有 `scopePaths` 可以比對。
2. 對每個 `required`，尋找伺服器簽發、未逾時、結束碼 0，且工作區指紋與目前工作區相同的 `verify_run` 證據。
3. 證據的 runner、正規化後的 script 與實際傳入的 args 必須完全相符。

缺少驗證時會回 `CONTRACT_VERIFICATION_REQUIRED`，附上 `verifyRunSuggestions`，可直接把建議參數交給 `verify_run`。低風險工作的結案在專案宣告合約時也會套用合約檢查。

## 豁免

需要暫時跳過合約時，在同一次 `work_update` 附上 `kind: ruling` 證據，並在 `decision` 或 `rationale` 寫出 `contract-override` 與理由。豁免會寫入 `contract_override` 稽核事件，包含命中的合約、路徑與設定檔錯誤（若有）。設定檔本身損壞時也可以用同一個 ruling 豁免，但先修正設定檔是比較好的做法。

## 已知限制

- 只讀專案根目錄的固定路徑，沒有多檔合併、繼承或環境別設定。
- 合約只要求「目前工作區指紋上有通過證據」，不判斷驗證內容是否足以涵蓋風險；CI 仍是合併前的最後一道檢查。
- 路徑比對是 glob 與靜態前綴的近似判斷，可能比實際改動範圍更廣。
