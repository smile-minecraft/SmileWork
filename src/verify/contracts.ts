/**
 * 專案根目錄的宣告式驗證合約：唯讀解析 `.smilework/verify-contracts.json`。
 *
 * 合約只描述「哪些路徑改動之後，必須具備哪些白名單下游驗證的通過證據」，不執行
 * 任何指令、也不寫入專案。每個 required 驗證都先經過 runners.ts 既有的白名單檢查，
 * 設定檔格式或內容有問題時回傳錯誤，讓閘門 fail closed。
 */

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { scopePatternsOverlap } from "../shared/path-guard.ts";
import {
  isSupportedRunner,
  MAX_ARG_COUNT,
  MAX_ARG_LENGTH,
  normalizeScript,
  PROJECT_SCRIPTS,
  SUPPORTED_RUNNERS,
  validateExtraArgs,
  validateGradleArgs,
  type VerifyRunner,
} from "./runners.ts";

/** 相對於專案根目錄的設定檔路徑；只讀取這個位置。 */
export const CONTRACT_CONFIG_PATH = ".smilework/verify-contracts.json";

/** 寫在 ruling 的 decision 或 rationale 即可豁免合約檢查。 */
export const CONTRACT_OVERRIDE_EXEMPTION = "contract-override";

/** 設定檔大小上限；合約是宣告資料，不該是大型檔案。 */
export const MAX_CONTRACT_CONFIG_BYTES = 256 * 1024;

const requiredVerificationSchema = z.strictObject({
  runner: z.string().min(1).max(32),
  script: z.string().max(128).optional(),
  args: z.array(z.string().max(MAX_ARG_LENGTH)).max(MAX_ARG_COUNT).optional(),
  cwd: z.string().max(512).optional(),
});

const contractSchema = z.strictObject({
  name: z.string().trim().min(1).max(128),
  paths: z.array(z.string().trim().min(1).max(512)).min(1),
  required: z.array(requiredVerificationSchema).min(1),
});

const contractConfigSchema = z.strictObject({
  version: z.literal(1),
  contracts: z.array(contractSchema),
});

/** 正規化後的必要驗證：runner 與 script 都已對齊 verify_run 的實際輸入。 */
export interface RequiredVerification {
  runner: VerifyRunner;
  /** 正規化後的 script；直接 runner 省略時是 "test"，套件 runner 則是必填的 script 名稱。 */
  script: string;
  /** 傳給 runner 的額外參數；省略時為空陣列，代表跑完整驗證。 */
  args: string[];
  /** 相對於專案／worktree 根目錄的工作目錄；省略代表必須在根目錄執行。 */
  cwd?: string;
}

export interface VerificationContract {
  name: string;
  /** 命中其中任一路徑就觸發合約；支援 glob。 */
  paths: string[];
  required: RequiredVerification[];
}

export interface ContractsConfigError {
  configPath: string;
  /** 給人看的失敗原因。 */
  reason: string;
  /** 逐項可修正的位置與說明。 */
  issues: string[];
}

export type VerificationContractsState =
  | {
      ok: true;
      configPath: string;
      /** 設定檔是否存在；不存在代表專案沒有宣告合約。 */
      present: boolean;
      contracts: VerificationContract[];
    }
  | { ok: false; configPath: string; error: ContractsConfigError };

function configError(reason: string, issues: string[] = []): VerificationContractsState {
  return {
    ok: false,
    configPath: CONTRACT_CONFIG_PATH,
    error: { configPath: CONTRACT_CONFIG_PATH, reason, issues },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

function scriptHint(runner: VerifyRunner): string {
  if (runner === "bun" || runner === "npm") {
    return "套件 runner 的 script 只允許 test／lint／typecheck／check／verify family（可帶 :suffix），或 format:check／format:verify。";
  }
  if (runner === "script") {
    return `script runner 只允許 ${Object.keys(PROJECT_SCRIPTS).join("／")}。`;
  }
  return '直接 runner 的 script 只能省略或填 "test"；測試目標與旗標請放進 args。';
}

type NormalizedRequired =
  | { ok: true; value: RequiredVerification }
  | { ok: false; field: "whitelist" | "cwd"; message: string };

/**
 * required 的 cwd 只能是專案內的相對資料夾：不接受絕對路徑、`..` 或空字串，
 * 並把 `./a/b/` 正規化成 `a/b`；根目錄以省略 cwd 表示。
 */
function normalizeRequiredCwd(
  value: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const raw = value.trim().replace(/\\/g, "/");
  if (raw === "" || raw === "." || raw === "./") return { ok: true, value: "" };
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, message: `cwd 必須是專案內的相對資料夾，不能是絕對路徑：${value}` };
  }
  const segments: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      return { ok: false, message: `cwd 不能跳出專案根目錄：${value}` };
    }
    segments.push(segment);
  }
  return { ok: true, value: segments.join("/") };
}

/** 以 verify_run 的既有白名單檢查單一 required 驗證。 */
function normalizeRequiredVerification(input: {
  runner: string;
  script?: string;
  args?: string[];
  cwd?: string;
}): NormalizedRequired {
  const runnerName = input.runner.trim();
  if (!isSupportedRunner(runnerName)) {
    return {
      ok: false,
      field: "whitelist",
      message: `不支援的 runner：${runnerName || "（空白）"}。可用：${SUPPORTED_RUNNERS.join("、")}。`,
    };
  }

  const rawScript = input.script?.trim() ?? "";
  const script = normalizeScript(runnerName, rawScript);
  if (script === null) {
    return {
      ok: false,
      field: "whitelist",
      message: `${runnerName} 不接受 script「${rawScript || "（空白）"}」。${scriptHint(runnerName)}`,
    };
  }

  const cwd =
    input.cwd === undefined ? { ok: true as const, value: "" } : normalizeRequiredCwd(input.cwd);
  if (!cwd.ok) return { ok: false, field: "cwd", message: cwd.message };

  const args = [...(input.args ?? [])];
  if (args.length > MAX_ARG_COUNT) {
    return { ok: false, field: "whitelist", message: `args 最多 ${MAX_ARG_COUNT} 個。` };
  }
  if (args.some((arg) => arg.length > MAX_ARG_LENGTH || arg.includes("\u0000"))) {
    return {
      ok: false,
      field: "whitelist",
      message: `args 的單一參數不得超過 ${MAX_ARG_LENGTH} 字元，也不能包含 NUL。`,
    };
  }
  if (runnerName === "script" && args.length > 0) {
    return {
      ok: false,
      field: "whitelist",
      message: "script runner 不接受 args；驗證內容由專案自己的腳本決定。",
    };
  }
  if (runnerName === "gradle") {
    const validation = validateGradleArgs(args);
    if (!validation.ok) return { ok: false, field: "whitelist", message: validation.message };
  } else {
    const validation = validateExtraArgs(runnerName, args);
    if (!validation.ok) return { ok: false, field: "whitelist", message: validation.message };
  }

  return {
    ok: true,
    value: {
      runner: runnerName,
      script,
      args,
      ...(cwd.value === "" ? {} : { cwd: cwd.value }),
    },
  };
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length === 0 ? "(root)" : issue.path.join(".");
    return `${path}: ${issue.message}`;
  });
}

/**
 * 唯讀讀取並驗證專案的驗證合約。檔案不存在時回傳 present=false；
 * 讀不到、JSON 損壞、schema 不合或含白名單外指令時回傳 ok=false。
 */
export function loadVerificationContracts(projectRoot: string): VerificationContractsState {
  const absolutePath = join(projectRoot, ".smilework", "verify-contracts.json");

  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, configPath: CONTRACT_CONFIG_PATH, present: false, contracts: [] };
    }
    return configError(`讀取設定檔失敗：${errorMessage(error)}`);
  }

  if (stat.isSymbolicLink()) {
    return configError("設定檔不能是 symbolic link。", [
      `${CONTRACT_CONFIG_PATH}: 請把設定檔本身放進專案，不要用 symlink 指向其他位置。`,
    ]);
  }
  if (!stat.isFile()) {
    return configError("設定檔必須是普通檔案。", [
      `${CONTRACT_CONFIG_PATH}: 目前不是普通檔案。`,
    ]);
  }
  if (stat.size > MAX_CONTRACT_CONFIG_BYTES) {
    return configError(`設定檔過大（上限 ${MAX_CONTRACT_CONFIG_BYTES} bytes）。`, [
      `${CONTRACT_CONFIG_PATH}: 目前 ${stat.size} bytes。`,
    ]);
  }

  try {
    const realRoot = realpathSync(projectRoot);
    const realConfig = realpathSync(absolutePath);
    if (!isInsideRoot(realRoot, realConfig)) {
      return configError("設定檔的實際路徑在專案外。", [
        `${CONTRACT_CONFIG_PATH}: 解析後指向專案外的 ${realConfig}。`,
      ]);
    }
  } catch (error) {
    return configError(`無法解析設定檔路徑：${errorMessage(error)}`);
  }

  let text: string;
  try {
    text = readFileSync(absolutePath, "utf8");
  } catch (error) {
    return configError(`讀取設定檔失敗：${errorMessage(error)}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return configError("設定檔不是合法的 JSON。", [
      `${CONTRACT_CONFIG_PATH}: ${errorMessage(error)}`,
    ]);
  }

  const parsed = contractConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return configError(
      "設定檔格式不符合 version 1 的 schema。",
      formatZodIssues(parsed.error),
    );
  }

  const schemaIssues: string[] = [];
  const whitelistIssues: string[] = [];
  const cwdIssues: string[] = [];
  const contracts: VerificationContract[] = [];
  const seenNames = new Set<string>();

  for (const [contractIndex, contract] of parsed.data.contracts.entries()) {
    const name = contract.name.trim();
    if (seenNames.has(name)) {
      schemaIssues.push(`contracts.${contractIndex}.name: 合約名稱重複：${name}`);
    }
    seenNames.add(name);

    const paths = contract.paths.map((path) => path.trim());
    const required: RequiredVerification[] = [];
    for (const [requiredIndex, item] of contract.required.entries()) {
      const outcome = normalizeRequiredVerification(item);
      if (!outcome.ok) {
        const issue = `contracts.${contractIndex}.required[${requiredIndex}]: ${outcome.message}`;
        if (outcome.field === "cwd") cwdIssues.push(issue);
        else whitelistIssues.push(issue);
        continue;
      }
      required.push(outcome.value);
    }
    contracts.push({ name, paths, required });
  }

  if (schemaIssues.length > 0) {
    return configError("設定檔格式不符合 version 1 的 schema。", schemaIssues);
  }
  if (whitelistIssues.length > 0) {
    return configError("設定檔含有白名單外的驗證指令。", whitelistIssues);
  }
  if (cwdIssues.length > 0) {
    return configError("設定檔的 required cwd 不是專案內的相對資料夾。", cwdIssues);
  }

  return { ok: true, configPath: CONTRACT_CONFIG_PATH, present: true, contracts };
}

/** 路徑（實際改動檔案或 scopePaths）是否命中合約的任何一條 paths。 */
export function contractMatchesPath(
  contract: VerificationContract,
  path: string,
): boolean {
  return contract.paths.some((pattern) => pathMatches(pattern, path));
}

/**
 * 合約 paths 與改動檔案／scopePaths 的交集判定。scopePaths 本身也可能是 glob
 * （例如 `src/**`）或資料夾，交給共用 scopePatternsOverlap 處理 glob 對資料夾
 * 與 glob 對 glob 的情況。
 */
function pathMatches(pattern: string, path: string): boolean {
  return scopePatternsOverlap(pattern, path);
}

/** 回傳命中任一路徑的合約，順序與設定檔一致。 */
export function matchingContracts(
  contracts: readonly VerificationContract[],
  paths: readonly string[],
): VerificationContract[] {
  const candidates = [...new Set(paths.filter((path) => path.trim() !== ""))];
  if (candidates.length === 0) return [];
  return contracts.filter((contract) =>
    candidates.some((path) => contractMatchesPath(contract, path)),
  );
}

/** 閘門比對用的伺服器驗證證據；treeFingerprint 為執行時的工作區指紋。 */
export interface ContractVerificationEvidence {
  evidenceId: string;
  serverIssued: boolean;
  passed: boolean;
  treeFingerprint?: string | null;
  runner: string | null;
  script: string | null;
  /** verify_run 實際傳入 runner 的額外參數；無法判定時為 null。 */
  args: string[] | null;
  /** verify_run 執行時的工作目錄；舊證據沒有記錄時為 undefined 或 null。 */
  cwd?: string | null;
}

export interface MissingContractVerification {
  contract: string;
  runner: VerifyRunner;
  script: string;
  args: string[];
  /** 合約要求的相對工作目錄；省略代表必須在專案／worktree 根目錄執行。 */
  cwd?: string;
}

/** 閘門比對證據 cwd 時需要的專案／worktree 根目錄。 */
export interface ContractVerificationContext {
  root?: string | null;
}

function sameArgs(left: readonly string[] | null, right: readonly string[]): boolean {
  if (left === null || left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

/** 目錄正規化：resolve 後盡量取 realpath，讓 symlink 造成的字面差異不影響比對。 */
function canonicalDirectory(value: string): string {
  const resolved = resolve(value);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * 證據的 cwd 是否符合合約要求：預設必須在專案／worktree 根目錄執行，合約指定
 * cwd 時則必須在該相對目錄執行；在子目錄或小套件跑的驗證不能冒充根目錄驗證。
 * 舊證據沒有記錄 cwd 時沿用既有行為；有記錄卻沒有根目錄可比對時不算數。
 */
function sameWorkingDirectory(
  evidenceCwd: string | null | undefined,
  requiredCwd: string | undefined,
  root: string | null | undefined,
): boolean {
  if (evidenceCwd === undefined || evidenceCwd === null) return true;
  if (root === undefined || root === null || root.trim() === "") return false;
  const canonicalRoot = canonicalDirectory(root);
  const expected = canonicalDirectory(join(canonicalRoot, requiredCwd ?? ""));
  const actual = isAbsolute(evidenceCwd)
    ? canonicalDirectory(evidenceCwd)
    : canonicalDirectory(join(canonicalRoot, evidenceCwd));
  return actual === expected;
}

function satisfiesVerification(
  evidence: ContractVerificationEvidence,
  required: RequiredVerification,
  treeFingerprint: string | null,
  root: string | null | undefined,
): boolean {
  return (
    evidence.serverIssued &&
    evidence.passed &&
    evidence.treeFingerprint === treeFingerprint &&
    evidence.runner === required.runner &&
    evidence.script === required.script &&
    sameArgs(evidence.args, required.args) &&
    sameWorkingDirectory(evidence.cwd, required.cwd, root)
  );
}

/**
 * 找出還沒有在目前工作區上通過的 required 驗證。指紋必須與目前工作區相同，
 * 且只採計伺服器簽發、通過、runner／script／args／cwd 都相符的證據。
 * `context.root` 是專案／worktree 根目錄；沒有它時無法核對證據的 cwd，
 * 已記錄 cwd 的證據一律不算數。
 */
export function missingContractVerifications(
  contracts: readonly VerificationContract[],
  evidence: readonly ContractVerificationEvidence[],
  treeFingerprint: string | null,
  context: ContractVerificationContext = {},
): MissingContractVerification[] {
  const missing: MissingContractVerification[] = [];
  const root = context.root ?? null;
  for (const contract of contracts) {
    for (const required of contract.required) {
      if (evidence.some((item) => satisfiesVerification(item, required, treeFingerprint, root))) {
        continue;
      }
      missing.push({
        contract: contract.name,
        runner: required.runner,
        script: required.script,
        args: [...required.args],
        ...(required.cwd === undefined ? {} : { cwd: required.cwd }),
      });
    }
  }
  return missing;
}

/**
 * 從證據記錄的 argv 尾端還原 verify_run 的額外參數。證據 details.args 是
 * `command.slice(1)`，包含 runner 內建的 `run <script>`／`test` 前綴；這裡依
 * runner 與 script 去掉前綴，讓合約能直接比對使用者實際傳入的 args。
 * 前綴對不上時回 null，代表無法判定，比對時視為不符合。
 */
export function requestedRunnerArgs(
  runner: string | null,
  script: string | null,
  commandTail: readonly string[] | null,
): string[] | null {
  if (runner === null || commandTail === null) return null;
  const tail = [...commandTail];

  switch (runner) {
    case "bun":
    case "npm": {
      if (tail[0] !== "run" || script === null || tail[1] !== script) return null;
      if (runner === "npm") {
        return tail[2] === "--" ? tail.slice(3) : null;
      }
      return tail.slice(2);
    }
    case "gradle":
    case "cargo":
    case "swift":
      return tail[0] === "test" ? tail.slice(1) : null;
    case "pytest":
      return tail;
    case "script":
      return tail.length === 0 ? [] : null;
    default:
      return null;
  }
}

export interface VerifyRunSuggestion {
  workId: string;
  runner: VerifyRunner;
  script?: string;
  args?: string[];
  cwd?: string;
}

/** 可直接交給 verify_run 的建議參數；省略空 script、空 args 與根目錄 cwd。 */
export function verifyRunSuggestion(
  workId: string,
  required: RequiredVerification,
): VerifyRunSuggestion {
  return {
    workId,
    runner: required.runner,
    ...(required.script === "" ? {} : { script: required.script }),
    ...(required.args.length === 0 ? {} : { args: [...required.args] }),
    ...(required.cwd === undefined || required.cwd === "" ? {} : { cwd: required.cwd }),
  };
}
