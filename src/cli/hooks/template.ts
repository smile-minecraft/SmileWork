/**
 * hook 的內容產生與辨識。
 * hook 由 smilework 建立，因此用固定的 marker 判斷所有權，避免覆蓋或誤刪別人的 hook。
 */

export const HOOK_MARKER = "smilework-managed-hook";
export const PRE_COMMIT_NAME = "pre-commit";
export const PREPARE_COMMIT_MSG_NAME = "prepare-commit-msg";

export const HOOK_NAMES = [PRE_COMMIT_NAME, PREPARE_COMMIT_MSG_NAME] as const;

export type HookName = (typeof HOOK_NAMES)[number];

/** 實際要執行的程式；第一個元素是執行檔，其餘是參數。 */
export interface HookCommand {
  readonly file: string;
  readonly args: readonly string[];
}

/** POSIX shell 的單引號跳脫；路徑含空白或引號時仍可執行。 */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function invocation(command: HookCommand): string {
  return [command.file, ...command.args].map(shellQuote).join(" ");
}

export function renderPreCommitHook(command: HookCommand): string {
  return [
    "#!/bin/sh",
    `# ${HOOK_MARKER}: ${PRE_COMMIT_NAME}`,
    "# 這個檔案由 smilework hooks install 建立，用 smilework hooks uninstall 移除。",
    "# 提交前比對已登記的工作與計畫 ID，避免把內部識別碼寫進專案內容。",
    `exec ${invocation(command)} hooks check --staged --quiet`,
    "",
  ].join("\n");
}

/**
 * prepare-commit-msg：分支綁定到進行中的工作時，在訊息尾端附加 SmileWork-Id trailer。
 * 這裡刻意不用 exec：exec 失敗（例如執行檔不存在）會以 127 結束並讓 git 中止提交，
 * 所以改成一般呼叫、吞掉輸出並固定以 0 結束，讓提交永遠繼續。
 */
export function renderPrepareCommitMsgHook(command: HookCommand): string {
  return [
    "#!/bin/sh",
    `# ${HOOK_MARKER}: ${PREPARE_COMMIT_MSG_NAME}`,
    "# 這個檔案由 smilework hooks install 建立，用 smilework hooks uninstall 移除。",
    "# 依目前分支附加進行中工作的 ID；任何失敗都放行，不阻擋提交。",
    `${invocation(command)} hooks trailer "$1" "$2" >/dev/null 2>&1 || true`,
    "exit 0",
    "",
  ].join("\n");
}

export function renderHook(name: HookName, command: HookCommand): string {
  return name === PRE_COMMIT_NAME
    ? renderPreCommitHook(command)
    : renderPrepareCommitMsgHook(command);
}

export function isManagedHook(content: string): boolean {
  return content.includes(HOOK_MARKER);
}
