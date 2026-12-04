import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isMissingPathError } from "./errors.ts";
import { resolveHookLocation } from "./git.ts";
import {
  isManagedHook,
  PREPARE_COMMIT_MSG_NAME,
  PRE_COMMIT_NAME,
  renderHook,
  type HookCommand,
  type HookName,
} from "./template.ts";

export type HookInstallStatus = "installed" | "updated" | "unchanged" | "replaced" | "blocked";

export type HookUninstallStatus = "removed" | "absent" | "foreign";

export type HookState = "installed" | "absent" | "foreign";

export interface HookInstallResult {
  hookPath: string;
  status: HookInstallStatus;
}

export interface HookUninstallResult {
  hookPath: string;
  status: HookUninstallStatus;
}

export interface HookStatusResult {
  hookPath: string;
  state: HookState;
  managed: boolean;
}

export interface InstallHooksOptions {
  projectPath: string;
  /** 既有 hook 不是 smilework 建立時，是否覆蓋。 */
  force: boolean;
  command: HookCommand;
  /** 是否一併安裝把工作 ID 附加到 commit message 的 prepare-commit-msg。 */
  prepareCommitMsg: boolean;
}

export interface InstallHooksResult {
  /** pre-commit 的位置。 */
  hookPath: string;
  status: HookInstallStatus;
  /** 要求安裝 prepare-commit-msg 時的結果；沒要求時為 null。 */
  prepareCommitMsg: HookInstallResult | null;
  /** 被別人的 hook 佔用而沒有寫入的目標；有任何一項就整批不寫。 */
  blockedPaths: string[];
}

export interface UninstallHooksResult {
  hookPath: string;
  status: HookUninstallStatus;
  prepareCommitMsg: HookUninstallResult;
}

export interface HooksStatusResult {
  hookPath: string;
  state: HookState;
  managed: boolean;
  prepareCommitMsg: HookStatusResult;
}

type HookSnapshot =
  | { kind: "absent" }
  | { kind: "managed" | "foreign"; content: string; symlink: boolean };

/** symlink 一律視為別人的 hook；不讀寫它指向的檔案，避免意外改到 hooks 目錄外的內容。 */
function snapshot(path: string): HookSnapshot {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if (isMissingPathError(error)) return { kind: "absent" };
    throw error;
  }

  if (info.isSymbolicLink()) {
    let content = "";
    try {
      content = readFileSync(path, "utf8");
    } catch {
      // 斷鏈也維持 foreign，只讓訊息判斷用。
    }
    return { kind: "foreign", content, symlink: true };
  }

  const content = readFileSync(path, "utf8");
  return { kind: isManagedHook(content) ? "managed" : "foreign", content, symlink: false };
}

function writeHook(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

function installOne(
  name: HookName,
  hookPath: string,
  command: HookCommand,
  force: boolean,
): HookInstallResult {
  const content = renderHook(name, command);
  const existing = snapshot(hookPath);

  if (existing.kind === "foreign") {
    if (!force) return { hookPath, status: "blocked" };
    if (existing.symlink) rmSync(hookPath, { force: true });
    writeHook(hookPath, content);
    return { hookPath, status: "replaced" };
  }

  if (existing.kind === "managed" && existing.content === content) {
    return { hookPath, status: "unchanged" };
  }

  writeHook(hookPath, content);
  return { hookPath, status: existing.kind === "absent" ? "installed" : "updated" };
}

/**
 * 安裝 pre-commit，需要時一併安裝 prepare-commit-msg。
 * 任一目標被別人的 hook 佔用且沒有 force 時整批不寫，不會留下半套安裝。
 */
export function installHooks(options: InstallHooksOptions): InstallHooksResult {
  const { hooksDir } = resolveHookLocation(options.projectPath);
  const preCommitPath = resolve(hooksDir, PRE_COMMIT_NAME);
  const preparePath = options.prepareCommitMsg
    ? resolve(hooksDir, PREPARE_COMMIT_MSG_NAME)
    : null;

  if (!options.force) {
    const blockedPaths = [preCommitPath, preparePath]
      .filter((path): path is string => path !== null)
      .filter((path) => snapshot(path).kind === "foreign");
    if (blockedPaths.length > 0) {
      return { hookPath: preCommitPath, status: "blocked", prepareCommitMsg: null, blockedPaths };
    }
  }

  const installed = installOne(PRE_COMMIT_NAME, preCommitPath, options.command, options.force);
  const prepareInstalled =
    preparePath === null
      ? null
      : installOne(PREPARE_COMMIT_MSG_NAME, preparePath, options.command, options.force);

  return {
    hookPath: installed.hookPath,
    status: installed.status,
    prepareCommitMsg: prepareInstalled,
    blockedPaths: [],
  };
}

function uninstallOne(hookPath: string): HookUninstallResult {
  const existing = snapshot(hookPath);

  if (existing.kind === "absent") return { hookPath, status: "absent" };
  if (existing.kind === "foreign") return { hookPath, status: "foreign" };

  rmSync(hookPath, { force: true });
  return { hookPath, status: "removed" };
}

/** 只移除帶有 smilework 標記的 hook；別人的 hook 與 symlink 一律保留。 */
export function uninstallHooks(projectPath: string): UninstallHooksResult {
  const { hooksDir } = resolveHookLocation(projectPath);
  const preCommit = uninstallOne(resolve(hooksDir, PRE_COMMIT_NAME));
  return {
    hookPath: preCommit.hookPath,
    status: preCommit.status,
    prepareCommitMsg: uninstallOne(resolve(hooksDir, PREPARE_COMMIT_MSG_NAME)),
  };
}

function statusOne(hookPath: string): HookStatusResult {
  const existing = snapshot(hookPath);

  if (existing.kind === "absent") return { hookPath, state: "absent", managed: false };
  if (existing.kind === "managed") return { hookPath, state: "installed", managed: true };
  return { hookPath, state: "foreign", managed: false };
}

export function readHooksStatus(projectPath: string): HooksStatusResult {
  const { hooksDir } = resolveHookLocation(projectPath);
  const preCommit = statusOne(resolve(hooksDir, PRE_COMMIT_NAME));
  return {
    hookPath: preCommit.hookPath,
    state: preCommit.state,
    managed: preCommit.managed,
    prepareCommitMsg: statusOne(resolve(hooksDir, PREPARE_COMMIT_MSG_NAME)),
  };
}
