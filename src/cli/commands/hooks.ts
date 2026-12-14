import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ERROR_CODES, SmileworkError } from "../../shared/errors.ts";
import { failureFromError } from "../../shared/result.ts";
import type { Command } from "../command.ts";
import { checkStagedWorkIds, type StagedCheckResult } from "../hooks/check.ts";
import { isMissingPathError, messageOf } from "../hooks/errors.ts";
import {
  installHooks,
  readHooksStatus,
  uninstallHooks,
  type HookInstallResult,
  type HookStatusResult,
  type HookUninstallStatus,
} from "../hooks/install.ts";
import { applyWorkTrailer } from "../hooks/trailer.ts";
import type { HookCommand } from "../hooks/template.ts";

const USAGE = [
  "用法：smilework hooks <install|uninstall|status|check|trailer> [參數]",
  "",
  "子命令：",
  "  install    安裝 pre-commit 的 ID 檢查；--project <path>、--force 覆蓋既有 hook、",
  "             --prepare-commit-msg 一併安裝把工作 ID 附加到 commit message 的 hook",
  "  uninstall  移除本工具建立的 hook；別人的 hook 不會被動到",
  "  status     顯示 pre-commit 與 prepare-commit-msg 的安裝狀態",
  "  check      檢查暫存變更是否含已登記 ID；--staged、--quiet、--json",
  "  trailer    依目前分支把進行中工作的 ID 附加到 commit message；給 git hook 呼叫",
  "",
].join("\n");

interface ParsedArgs {
  readonly positionals: readonly string[];
  readonly values: ReadonlyMap<string, string>;
  readonly flags: ReadonlySet<string>;
}

/** 不接值的布林旗標；沒列出又沒帶 = 的 --選項才會吃下後面的值。 */
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "force",
  "json",
  "prepare-commit-msg",
  "staged",
  "quiet",
]);

function parseArgs(args: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const separator = body.indexOf("=");
    if (separator >= 0) {
      values.set(body.slice(0, separator), body.slice(separator + 1));
      continue;
    }
    // 布林旗標不能吃掉後面的位置參數，例如 hooks --json status --project <path>。
    if (BOOLEAN_FLAGS.has(body)) {
      flags.add(body);
      continue;
    }
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values.set(body, next);
      index += 1;
    } else {
      flags.add(body);
    }
  }

  return { positionals, values, flags };
}

/** 安裝 hook 時要寫進檔案的執行指令；原始碼執行與打包後都能找到入口。 */
function cliInvocation(): HookCommand {
  const moduleEntry = fileURLToPath(new URL("../index.ts", import.meta.url));
  if (existsSync(moduleEntry)) return { file: process.execPath, args: [moduleEntry] };

  const scriptEntry = process.argv[1];
  if (scriptEntry !== undefined && existsSync(scriptEntry)) {
    return { file: process.execPath, args: [scriptEntry] };
  }
  return { file: process.execPath, args: [] };
}

function projectPath(args: ParsedArgs): string {
  return args.values.get("project") ?? process.cwd();
}

function invalidArgs(message: string): SmileworkError {
  return new SmileworkError(
    ERROR_CODES.invalidInput,
    message,
    "修正參數後重新執行 smilework hooks <子命令>。",
  );
}

/** 每個子命令只接受自己的參數，打錯字或漏值時直接報錯。 */
function assertKnownArgs(
  args: ParsedArgs,
  valueOptions: ReadonlySet<string>,
  booleanOptions: ReadonlySet<string>,
): void {
  for (const key of args.values.keys()) {
    if (!valueOptions.has(key)) throw invalidArgs(`不支援的參數：--${key}`);
  }
  for (const flag of args.flags) {
    if (valueOptions.has(flag)) throw invalidArgs(`--${flag} 缺少值。`);
    if (!booleanOptions.has(flag)) throw invalidArgs(`不支援的參數：--${flag}`);
  }
  if (args.positionals.length > 0) {
    throw invalidArgs(`不支援的參數：${args.positionals.join("、")}`);
  }
}

const INSTALL_VALUES = new Set(["project"]);
const INSTALL_FLAGS = new Set(["force", "json", "prepare-commit-msg"]);
const UNINSTALL_VALUES = new Set(["project"]);
const UNINSTALL_FLAGS = new Set(["json"]);
const CHECK_VALUES = new Set(["project"]);
const CHECK_FLAGS = new Set(["staged", "quiet", "json"]);

function printFailure(error: unknown): void {
  const failure = failureFromError(error);
  console.error(`錯誤：${failure.message}`);
  console.error(`下一步：${failure.nextAction}`);
}

function reportHookInstall(label: string, result: HookInstallResult): void {
  if (result.status === "unchanged") {
    console.log(`${label} hook 已是最新：${result.hookPath}`);
  } else if (result.status === "replaced") {
    console.log(`已覆蓋既有 ${label} hook：${result.hookPath}`);
  } else {
    console.log(`已安裝 ${label} hook：${result.hookPath}`);
  }
}

function runInstall(args: ParsedArgs): number {
  assertKnownArgs(args, INSTALL_VALUES, INSTALL_FLAGS);
  const result = installHooks({
    projectPath: projectPath(args),
    force: args.flags.has("force"),
    command: cliInvocation(),
    prepareCommitMsg: args.flags.has("prepare-commit-msg"),
  });

  if (args.flags.has("json")) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (result.status === "blocked") {
    for (const path of result.blockedPaths) {
      console.error(`既有 hook 不是 smilework 建立，未覆蓋：${path}`);
    }
    console.error("下一步：確認既有 hook 的內容後，加上 --force 覆蓋，或先備份並移除它。");
  } else {
    reportHookInstall("pre-commit", { hookPath: result.hookPath, status: result.status });
    if (result.prepareCommitMsg !== null) {
      reportHookInstall("prepare-commit-msg", result.prepareCommitMsg);
    }
  }

  return result.status === "blocked" ? 1 : 0;
}

function reportHookUninstall(
  label: string,
  status: HookUninstallStatus,
  path: string,
): void {
  if (status === "removed") console.log(`已移除 ${label} hook：${path}`);
  else if (status === "absent") console.log(`沒有安裝 ${label} hook：${path}`);
  else console.log(`${label} hook 不是 smilework 建立，未移除：${path}`);
}

function runUninstall(args: ParsedArgs): number {
  assertKnownArgs(args, UNINSTALL_VALUES, UNINSTALL_FLAGS);
  const result = uninstallHooks(projectPath(args));
  if (args.flags.has("json")) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  }

  reportHookUninstall("pre-commit", result.status, result.hookPath);
  reportHookUninstall(
    "prepare-commit-msg",
    result.prepareCommitMsg.status,
    result.prepareCommitMsg.hookPath,
  );
  return 0;
}

function hookStatusPayload(result: HookStatusResult): {
  hookPath: string;
  installed: boolean;
  managed: boolean;
  foreign: boolean;
} {
  return {
    hookPath: result.hookPath,
    installed: result.state === "installed",
    managed: result.managed,
    foreign: result.state === "foreign",
  };
}

function reportHookStatus(label: string, result: HookStatusResult): void {
  if (result.state === "installed") console.log(`已安裝 ${label}：${result.hookPath}`);
  else if (result.state === "foreign") {
    console.log(`既有 ${label} 不是 smilework 建立：${result.hookPath}`);
  } else console.log(`未安裝 ${label}：${result.hookPath}`);
}

function runStatus(args: ParsedArgs): number {
  assertKnownArgs(args, UNINSTALL_VALUES, UNINSTALL_FLAGS);
  const result = readHooksStatus(projectPath(args));
  if (args.flags.has("json")) {
    process.stdout.write(
      `${JSON.stringify({
        ...hookStatusPayload(result),
        prepareCommitMsg: hookStatusPayload(result.prepareCommitMsg),
      })}\n`,
    );
    return 0;
  }

  reportHookStatus("pre-commit", result);
  reportHookStatus("prepare-commit-msg", result.prepareCommitMsg);
  return 0;
}

/**
 * prepare-commit-msg hook 呼叫的入口：任何狀況都靜默結束，永遠不讓提交失敗。
 * 除錯時設 SMILEWORK_HOOKS_DEBUG=1，會把略過的原因寫到 stderr。
 */
function runTrailer(positionals: readonly string[]): number {
  const [messageFile, source] = positionals;
  if (messageFile === undefined || messageFile === "") return 0;

  const debug = process.env.SMILEWORK_HOOKS_DEBUG === "1";
  try {
    const decision = applyWorkTrailer({
      projectPath: process.cwd(),
      messageFile,
      source: source ?? null,
      env: process.env,
    });
    if (debug) {
      const detail = decision.workId === null ? "" : `（${decision.workId}）`;
      console.error(`hooks trailer：${decision.reason}${detail}`);
    }
  } catch (error) {
    if (debug) console.error(`hooks trailer 略過：${messageOf(error)}`);
  }
  return 0;
}

function runCheck(args: ParsedArgs): number {
  assertKnownArgs(args, CHECK_VALUES, CHECK_FLAGS);
  let result: StagedCheckResult;
  try {
    result = checkStagedWorkIds({ projectPath: projectPath(args), env: process.env });
  } catch (error) {
    if (error instanceof SmileworkError) {
      printFailure(error);
      return 1;
    }
    // hook 是選配的檢查；讀不到資料庫或 diff 時只提示，不擋下提交。
    if (!isMissingPathError(error)) {
      console.error(`警告：ID 檢查略過：${messageOf(error)}`);
    }
    return 0;
  }

  if (args.flags.has("json")) {
    process.stdout.write(
      `${JSON.stringify({
        ok: result.findings.length === 0,
        registered: result.registered,
        findings: result.findings,
      })}\n`,
    );
  } else if (result.findings.length === 0) {
    if (!args.flags.has("quiet")) console.log("沒有發現已登記的工作或計畫 ID。");
  } else {
    console.error("提交內容含有已登記的工作或計畫 ID：");
    for (const finding of result.findings) {
      const where = finding.line === null ? finding.path : `${finding.path}:${finding.line}`;
      console.error(`  ${where}  ${finding.id}`);
    }
    console.error("下一步：移除內容裡的內部識別碼，改用功能或模組名稱描述。");
  }

  return result.findings.length === 0 ? 0 : 1;
}

export const command: Command = {
  description: "管理 git pre-commit 的 ID 檢查與 prepare-commit-msg trailer",
  run(args: readonly string[]): number {
    const [first] = args;
    // 只有第一個參數是 --help／-h 才是求助；--project -h 這類值不能被誤認。
    if (first === undefined || first === "--help" || first === "-h") {
      process.stdout.write(USAGE);
      return 0;
    }

    const parsed = parseArgs(args);
    const [subcommand] = parsed.positionals;
    const rest: ParsedArgs = { ...parsed, positionals: parsed.positionals.slice(1) };

    try {
      if (subcommand === "install") return runInstall(rest);
      if (subcommand === "uninstall") return runUninstall(rest);
      if (subcommand === "status") return runStatus(rest);
      if (subcommand === "check") return runCheck(rest);
      if (subcommand === "trailer") return runTrailer(rest.positionals);
    } catch (error) {
      printFailure(error);
      return 1;
    }

    process.stderr.write(`未知的 hooks 子命令：${subcommand}\n\n${USAGE}`);
    return 1;
  },
};
