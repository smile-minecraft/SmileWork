import { realpathSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseJsonc } from "./jsonc.ts";

/** 展開開頭的 ~，其餘路徑一律正規化成絕對路徑。 */
export function expandHome(input: string, home: string = homedir()): string {
  const trimmed = input.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return resolve(home, trimmed.slice(2));
  return isAbsolute(trimmed) ? trimmed : resolve(trimmed);
}

/** SmileWork 的家目錄；SMILEWORK_HOME 優先，預設 ~/.smilework。 */
export function smileworkHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SMILEWORK_HOME?.trim();
  if (configured) return expandHome(configured);
  return join(homedir(), ".smilework");
}

export function smileworkDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(smileworkHome(env), "smilework.db");
}

export function smileworkKnowledgeStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(smileworkHome(env), "knowledge-store");
}

export function smileworkTranscriptsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(smileworkHome(env), "transcripts.db");
}

function readWorkbeeDataDirSetting(env: NodeJS.ProcessEnv): string | null {
  const path = join(smileworkHome(env), "config.jsonc");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const value = (parsed as Record<string, unknown>).workbeeDataDir;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * WorkBee 設定檔路徑：WORKBEE_CONFIG 優先，其次 $XDG_CONFIG_HOME/workbee/config.toml，
 * 預設 ~/.config/workbee/config.toml。
 */
export function workbeeConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const configured = env.WORKBEE_CONFIG?.trim();
  if (configured) return expandHome(configured, home);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(expandHome(xdg, home), "workbee", "config.toml");
  return join(home, ".config", "workbee", "config.toml");
}

/** TOML 純量字串：去掉 "..." 或 '...' 的引號與註解，裸值同樣支援。 */
function tomlStringValue(raw: string): string | null {
  const value = raw.trim();
  if (value === "") return null;
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    return end < 0 ? null : value.slice(1, end);
  }
  const hash = value.indexOf("#");
  const bare = (hash < 0 ? value : value.slice(0, hash)).trim();
  return bare === "" ? null : bare;
}

/**
 * 讀 WorkBee 的 config.toml（`[storage]` 的 `data_dir`）。只需要一個鍵，
 * 因此逐行追蹤 section 與 key，不引入完整的 TOML 解析器。
 */
function readWorkbeeConfigDataDir(env: NodeJS.ProcessEnv, home: string): string | null {
  let text: string;
  try {
    text = readFileSync(workbeeConfigPath(env, home), "utf8");
  } catch {
    return null;
  }

  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const header = /^\[([^\]]+)\]$/.exec(trimmed);
    if (header !== null) {
      section = header[1]!.trim();
      continue;
    }
    const assignment = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(trimmed);
    if (assignment === null) continue;
    const key = assignment[1]!;
    // 支援 `[storage]` 內的 `data_dir` 與頂層的 `storage.data_dir` 兩種寫法。
    const fullKey = section === "" ? key : `${section}.${key}`;
    if (fullKey !== "storage.data_dir") continue;
    const value = tomlStringValue(assignment[2]!);
    return value === null ? null : (value.trim() === "" ? null : value.trim());
  }
  return null;
}

/**
 * WorkBee 資料目錄的優先序：
 * SMILEWORK_WORKBEE_DATA_DIR > WORKBEE_DATA_DIR > config.jsonc 的 workbeeDataDir
 * > WorkBee config.toml 的 [storage] data_dir > ~/.workbee。
 * 只解析路徑，不建立目錄；空字串視為未設定。
 */
export function resolveWorkbeeDataDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const fromEnv = env.SMILEWORK_WORKBEE_DATA_DIR?.trim() || env.WORKBEE_DATA_DIR?.trim();
  if (fromEnv) return expandHome(fromEnv, home);
  const fromConfig = readWorkbeeDataDirSetting(env);
  if (fromConfig) return expandHome(fromConfig, home);
  const fromWorkbeeConfig = readWorkbeeConfigDataDir(env, home);
  if (fromWorkbeeConfig) return expandHome(fromWorkbeeConfig, home);
  return join(home, ".workbee");
}

export function globalSkillsDir(home: string = homedir()): string {
  return join(home, ".agents", "skills");
}

export function projectSkillsDir(projectPath: string): string {
  return join(projectPath, ".agents", "skills");
}

export function claudeSkillsDir(home: string = homedir()): string {
  return join(home, ".claude", "skills");
}

export function piAgentDir(home: string = homedir()): string {
  return join(home, ".pi", "agent");
}

export function piSkillsDir(home: string = homedir()): string {
  return join(piAgentDir(home), "skills");
}

export function projectPiSkillsDir(projectPath: string): string {
  return join(projectPath, ".pi", "skills");
}

/**
 * 把路徑正規化成 realpath。路徑尾端還不存在時，從最近存在的祖先取 realpath
 * 再把剩下的片段接回去；/var 這類 symlink 會在祖先層被解析。
 * dangling symlink 會被當成一般名稱接回，不會誤指到其他位置。
 */
export function canonicalizePath(input: string): string {
  let current = resolve(expandHome(input));
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : resolve(real, ...tail.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return resolve(input);
      }
      const parent = dirname(current);
      if (parent === current) return resolve(input);
      tail.push(basename(current));
      current = parent;
    }
  }
}
