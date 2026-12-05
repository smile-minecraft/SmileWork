# 文件索引

`docs/` 只放使用者文件與公開規格。研究筆記、spike 與臨時文件放在 `.ultrawork/research/`，不進版控。

## 使用者文件

- [宿主設定](hosts/README.md)：共同環境變數、profile 與兩層設定檔。
- [Claude Code](hosts/claude-code.md)
- [OpenCode](hosts/opencode.md)
- [Codex](hosts/codex.md)
- [Pi](hosts/pi.md)
- [WorkBee](hosts/workbee.md)
- [整理代理](hosts/curator.md)
- [驗證合約](verify-contracts.md)：`.smilework/verify-contracts.json` v1 的路徑連動驗證設定、白名單與豁免。

## 公開規格

- [SmileWork 匯出格式 v1](export-format-v1.md)：`smilework-export` v1 的套件結構、欄位、JSON Schema 與版本升級規則。JSON Schema 位於 [`schemas/export-v1/export-v1.schema.json`](../schemas/export-v1/export-v1.schema.json)。

## 其他文件

- LLM 專案摘要：[llms.txt](../llms.txt)
- 專案說明與開發指令：[README.md](../README.md)
- 版本變更：[CHANGELOG.md](../CHANGELOG.md)
