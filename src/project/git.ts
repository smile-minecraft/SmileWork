import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface GitLocation {
  /** 這次解析的 worktree 根目錄。 */
  rootPath: string;
  /** 主 worktree 根目錄；linked worktree 也會回主 repo，不會被覆寫。 */
  mainWorktreePath: string;
  /** 所有 worktree 共用的 git common dir，已經過 realpath 正規化。 */
  commonDir: string;
  /** 這個 worktree 自己的 git dir。 */
  gitDir: string;
}

function existingDirectory(input: string): string | null {
  try {
    const stat = statSync(input);
    const directory = stat.isDirectory() ? input : dirname(input);
    return realpathSync(directory);
  } catch {
    return null;
  }
}

/**
 * git 在 hook、rebase -x 等情境會設定這些變數，讓 `git -C <path>` 改看別的 repo
 * 或直接找不到 repo；解析專案位置時一律不把它們傳給子程序。
 */
const GIT_LOCATION_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

/** 複製一份環境變數，去掉會干擾 git 定位 repo 的變數。 */
export function gitSubprocessEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of GIT_LOCATION_ENV_VARS) delete env[key];
  return env;
}

function gitOutput(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: gitSubprocessEnv(),
  }).trim();
}

/** `git worktree list --porcelain` 的第一個 worktree 是主 worktree。 */
function mainWorktreeFromPorcelain(output: string): string | null {
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      return line.slice("worktree ".length);
    }
  }
  return null;
}

/** 讀取目前 worktree 的 HEAD；不是 git repo 或還沒有 commit 時回 null。 */
export function gitHeadFor(path: string): string | null {
  try {
    const head = gitOutput(path, ["rev-parse", "HEAD"]);
    return head === "" ? null : head;
  } catch {
    return null;
  }
}

const GIT_LOCATION_TTL_MS = 5_000;

interface CachedGitLocation {
  value: GitLocation;
  expiresAt: number;
}

const gitLocationCache = new Map<string, CachedGitLocation>();

/** 測試重建暫存 repo 後呼叫，避免拿到舊位置的結果。 */
export function clearGitLocationCache(): void {
  gitLocationCache.clear();
}

/** 解析路徑所在的 git worktree；不是 git repo 時回 null。 */
export function gitLocationFor(path: string): GitLocation | null {
  const directory = existingDirectory(path);
  if (!directory) return null;

  const cached = gitLocationCache.get(directory);
  if (cached) {
    if (cached.expiresAt > Date.now()) return { ...cached.value };
    gitLocationCache.delete(directory);
  }

  try {
    const rootPath = realpathSync(gitOutput(directory, ["rev-parse", "--show-toplevel"]));
    const commonDir = realpathSync(resolve(directory, gitOutput(directory, ["rev-parse", "--git-common-dir"])));
    const gitDir = realpathSync(resolve(directory, gitOutput(directory, ["rev-parse", "--git-dir"])));
    const mainRaw = mainWorktreeFromPorcelain(gitOutput(directory, ["worktree", "list", "--porcelain"]));
    const mainWorktreePath = mainRaw ? realpathSync(mainRaw) : rootPath;
    const location = { rootPath, mainWorktreePath, commonDir, gitDir };
    gitLocationCache.set(directory, {
      value: location,
      expiresAt: Date.now() + GIT_LOCATION_TTL_MS,
    });
    return location;
  } catch {
    return null;
  }
}
