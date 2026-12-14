import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { withImmediateTransaction } from "../db/transaction.ts";
import { canonicalizePath, smileworkDatabasePath, smileworkTranscriptsPath } from "../shared/paths.ts";
import { gitLocationFor } from "../project/git.ts";
import { parseClaudeRecord } from "./adapters/claude.ts";
import { parseCodexRecord } from "./adapters/codex.ts";
import { parsePiRecord, projectPathFromSlug } from "./adapters/pi.ts";
import {
  createWorkbeeState,
  parseWorkbeeRecord,
  restoreWorkbeeState,
  workbeeStateNeedsReplay,
} from "./adapters/workbee.ts";
import {
  countIndexableOpencodeMessages,
  detectOpencodeSchema,
  listOpencodeMessageIds,
  listOpencodeSessions,
  openOpencodeReadonly,
  readOpencodeChanges,
} from "./adapters/opencode.ts";
import { createLineState, restoreLineState, type LineState } from "./adapters/shared.ts";
import {
  countIndexEntries,
  countIndexSessions,
  deleteEntriesForOrigin,
  deleteEntriesForSession,
  deleteSourceFileRow,
  getSourceFileRow,
  insertParsedEntries,
  listSourceFileRows,
  openTranscriptIndex,
  recordWarnings,
  resetTranscriptIndex,
  setIndexMeta,
  upsertSessionRow,
  upsertSourceFileRow,
} from "./index-db.ts";
import { acquireBuildLock, buildLockPath } from "./lock.ts";
import {
  isProjectExcluded,
  normalizeProjectPath,
  readTranscriptConfig,
  transcriptConfigFingerprint,
  transcriptPaths,
  type TranscriptConfig,
} from "./config.ts";
import type { ParsedEntry, TranscriptSource } from "./types.ts";
import { asRecord } from "./adapters/shared.ts";

const JSONL_SOURCES = ["claude", "codex", "pi", "workbee"] as const;

interface AdapterDefinition {
  readonly parseRecord: (record: Record<string, unknown>, state: LineState) => {
    entries: readonly ParsedEntry[];
    warning?: string;
  };
  readonly createState: (path: string) => LineState;
  readonly restoreState: (path: string, stored: unknown) => LineState;
}

const ADAPTERS: Record<(typeof JSONL_SOURCES)[number], AdapterDefinition> = {
  claude: {
    parseRecord: parseClaudeRecord,
    createState: (path) => createLineState("claude", path),
    restoreState: (path, stored) => restoreLineState("claude", path, stored),
  },
  codex: {
    parseRecord: parseCodexRecord,
    createState: (path) => createLineState("codex", path),
    restoreState: (path, stored) => restoreLineState("codex", path, stored),
  },
  pi: {
    parseRecord: parsePiRecord,
    createState: (path) => {
      const state = createLineState("pi", path);
      const projectPath = projectPathFromSlug(path);
      if (projectPath !== undefined) state.projectPath = projectPath;
      return state;
    },
    restoreState: (path, stored) => {
      const state = restoreLineState("pi", path, stored);
      if (!state.projectPath) state.projectPath = projectPathFromSlug(path);
      return state;
    },
  },
  workbee: {
    parseRecord: parseWorkbeeRecord,
    createState: (path) => createWorkbeeState(path),
    restoreState: (path, stored) => restoreWorkbeeState(path, stored),
  },
};

/**
 * WorkBee 的逐字稿沒有 cwd，專案歸屬只能靠兩條線索回推：
 * 1. `user` 訊息首部的 `worktree:` 標頭（adapter 已寫進 `state.projectPath`）；
 * 2. 主資料庫 `run_telemetry` 同一個 `session_id` 的 `project_id`／`project_root`。
 * 兩者常常都是 linked worktree 的路徑，因此再經 `project_worktrees`／`projects` 與 git
 * 歸屬回主專案根目錄，`transcript_search` 的 `project` 篩選才對得上。
 */
class WorkbeeProjectResolver {
  #mainDb: Database | null | undefined;
  #projectRoots: Map<string, string> | undefined;
  readonly #sessionCandidates = new Map<string, readonly string[]>();
  readonly #gitRoots = new Map<string, string | undefined>();

  constructor(
    private readonly mainDbPath: string,
    private readonly home: string,
  ) {}

  /** 沒有主資料庫時不會開啟任何連線；用完一律呼叫，讓連線跟著索引一起收掉。 */
  close(): void {
    this.#mainDb?.close();
    this.#mainDb = null;
    this.#projectRoots = undefined;
    this.#sessionCandidates.clear();
    this.#gitRoots.clear();
  }

  /** 回傳要寫進索引的專案根目錄；完全查不到線索時回 undefined。標頭優先，其次才是遙測。 */
  resolve(sessionRef: string, headerPath: string | undefined): string | undefined {
    const candidates: string[] = [];
    if (headerPath) candidates.push(normalizeProjectPath(headerPath, this.home));
    for (const candidate of this.#telemetryCandidates(sessionRef)) {
      candidates.push(normalizeProjectPath(candidate, this.home));
    }
    if (candidates.length === 0) return undefined;
    // 先看已登記的專案根目錄與 worktree，再問 git 這個路徑屬於哪個主 worktree。
    for (const candidate of candidates) {
      const known = this.#knownRoot(candidate);
      if (known) return known;
    }
    for (const candidate of candidates) {
      const gitRoot = this.#gitRoot(candidate);
      if (gitRoot) return this.#knownRoot(gitRoot) ?? gitRoot;
    }
    // 都不認得時保留原路徑（例如沒有 projects 資料表的獨立 repo）。
    return candidates[0];
  }

  /** 同一個 session_id 的遙測紀錄依結束時間排；同一 session 重跑時以最新一筆為準。 */
  #telemetryCandidates(sessionRef: string): readonly string[] {
    const cached = this.#sessionCandidates.get(sessionRef);
    if (cached) return cached;
    const candidates: string[] = [];
    const sessionId = sessionRef.startsWith("workbee:")
      ? sessionRef.slice("workbee:".length)
      : sessionRef;
    const db = this.#openMainDb();
    if (db && sessionId) {
      try {
        const rows = db
          .query<
            {
              project_id: string | null;
              project_root: string | null;
              worktree_path: string | null;
            },
            [string]
          >(
            `SELECT project_id, project_root, worktree_path FROM run_telemetry
              WHERE session_id = ? ORDER BY ended_at DESC LIMIT 5`,
          )
          .all(sessionId);
        for (const row of rows) {
          const projectRoot = row.project_id ? this.#projectRoot(row.project_id) : undefined;
          if (projectRoot) candidates.push(projectRoot);
          if (row.project_root) candidates.push(row.project_root);
          if (row.worktree_path) candidates.push(row.worktree_path);
        }
      } catch {
        // 主資料庫還沒有 run_telemetry（舊版或尚未匯入遙測）就當作沒有線索。
      }
    }
    this.#sessionCandidates.set(sessionRef, candidates);
    return candidates;
  }

  #projectRoot(projectId: string): string | undefined {
    const db = this.#openMainDb();
    if (!db) return undefined;
    try {
      const row = db
        .query<{ root_path: string }, [string]>(
          "SELECT root_path FROM projects WHERE project_id = ?",
        )
        .get(projectId);
      return row?.root_path ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** 目錄 → 主專案根目錄；keys 同時收正規化與 realpath 兩種寫法，查詢端不必先決定比哪一種。 */
  #projectRootsMap(): Map<string, string> {
    if (this.#projectRoots) return this.#projectRoots;
    const map = new Map<string, string>();
    const db = this.#openMainDb();
    if (db) {
      try {
        const rows = db
          .query<{ root_path: string; path: string }, []>(
            `SELECT root_path, root_path AS path FROM projects
             UNION ALL
             SELECT p.root_path AS root_path, w.worktree_path AS path
               FROM project_worktrees w JOIN projects p ON p.project_id = w.project_id`,
          )
          .all();
        for (const row of rows) {
          for (const key of new Set([row.path, canonicalizePath(row.path)])) {
            if (!map.has(key)) map.set(key, row.root_path);
          }
        }
      } catch {
        // 舊資料庫沒有 projects／project_worktrees 時只能靠 git 與原始路徑。
      }
    }
    this.#projectRoots = map;
    return map;
  }

  #knownRoot(path: string): string | undefined {
    const roots = this.#projectRootsMap();
    return roots.get(path) ?? roots.get(canonicalizePath(path));
  }

  #gitRoot(path: string): string | undefined {
    if (this.#gitRoots.has(path)) return this.#gitRoots.get(path);
    // 不存在的目錄不必 spawn git；真實的 worktree 才會走到這一步。
    const root = existsSync(path) ? (gitLocationFor(path)?.mainWorktreePath ?? undefined) : undefined;
    this.#gitRoots.set(path, root);
    return root;
  }

  #openMainDb(): Database | null {
    if (this.#mainDb !== undefined) return this.#mainDb;
    let db: Database | null = null;
    if (existsSync(this.mainDbPath)) {
      try {
        db = new Database(this.mainDbPath, { readonly: true });
      } catch {
        db = null;
      }
    }
    this.#mainDb = db;
    return db;
  }
}

export interface FileBuildReport {
  readonly source: TranscriptSource;
  readonly path: string;
  readonly parsedLines: number;
  readonly addedEntries: number;
  readonly fromOffset: number;
  readonly toOffset: number;
  readonly reset: boolean;
  readonly skippedReason?: string;
}

export interface WarningReport {
  readonly source: TranscriptSource;
  readonly message: string;
  readonly occurrences: number;
}

export interface BuildReport {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly skipped: boolean;
  readonly reason: string | null;
  readonly files: readonly FileBuildReport[];
  readonly opencode: {
    readonly sessions: number;
    readonly changedMessages: number;
    readonly addedEntries: number;
  };
  readonly warnings: readonly WarningReport[];
  readonly errors: readonly WarningReport[];
  readonly totals: {
    readonly entries: number;
    readonly sessions: number;
  };
}

export interface BuildOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly config?: TranscriptConfig;
  readonly dbPath?: string;
  readonly lockPath?: string;
  readonly now?: () => Date;
  /** 清空既有索引後重建；仍會走增量解析流程。 */
  readonly rebuild?: boolean;
}

interface WarningCollector {
  add(source: TranscriptSource, message: string, occurrences?: number): void;
  values(): WarningReport[];
}

function createWarningCollector(): WarningCollector {
  const entries = new Map<string, { source: TranscriptSource; message: string; occurrences: number }>();
  return {
    add(source, message, occurrences = 1): void {
      const key = `${source}\u0000${message}`;
      const existing = entries.get(key);
      if (existing) existing.occurrences += occurrences;
      else entries.set(key, { source, message, occurrences });
    },
    values(): WarningReport[] {
      return [...entries.values()].sort((left, right) => {
        if (left.source !== right.source) return left.source.localeCompare(right.source);
        return right.occurrences - left.occurrences;
      });
    },
  };
}

/**
 * 建立或增量更新對話索引。整個流程由檔案鎖保護；拿不到鎖就直接回報
 * skipped，讓搜尋端知道已有另一個程序在建。
 */
export function buildTranscriptIndex(options: BuildOptions = {}): BuildReport {
  const env = options.env ?? process.env;
  const config = options.config ?? readTranscriptConfig(env);
  const dbPath = options.dbPath ?? smileworkTranscriptsPath(env);
  const lockPath = options.lockPath ?? buildLockPath(dbPath);
  const now = options.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const startedMs = performance.now();

  const lock = acquireBuildLock(lockPath);
  if (!lock) {
    return {
      startedAt,
      finishedAt: now().toISOString(),
      durationMs: Math.round(performance.now() - startedMs),
      skipped: true,
      reason: "locked",
      files: [],
      opencode: { sessions: 0, changedMessages: 0, addedEntries: 0 },
      warnings: [],
      errors: [],
      totals: { entries: 0, sessions: 0 },
    };
  }

  const files: FileBuildReport[] = [];
  const warnings = createWarningCollector();
  const errors = createWarningCollector();
  const touch = (): void => lock.touch();
  // WorkBee 逐字稿沒有 cwd，專案歸屬要對照主資料庫的 run_telemetry 與 projects。
  const workbeeProjects = new WorkbeeProjectResolver(
    smileworkDatabasePath(env),
    env.HOME ?? "",
  );

  try {
    lock.touch();
    const db = openTranscriptIndex(dbPath);
    try {
      if (options.rebuild) resetTranscriptIndex(db);
      for (const source of JSONL_SOURCES) {
        if (!config.sources[source]) {
          clearJsonlSource(db, source);
          continue;
        }
        const paths = transcriptPaths(env);
        const root =
          source === "claude"
            ? paths.claudeDir
            : source === "codex"
              ? paths.codexDir
              : source === "workbee"
                ? paths.workbeeDir
                : paths.piDir;
        // 外接碟未掛載時 workbeeDir 不存在，collectJsonlFiles 會直接跳過。
        collectJsonlFiles(
          db,
          source,
          root,
          config,
          files,
          warnings,
          errors,
          touch,
          workbeeProjects,
        );
      }

      let opencode = { sessions: 0, changedMessages: 0, addedEntries: 0 };
      if (config.sources.opencode) {
        opencode = indexOpencode(db, env, config, warnings, errors, now, touch);
      } else {
        clearOpencodeSource(db);
      }

      setIndexMeta(db, "last_scan_at", now().toISOString());
      setIndexMeta(db, "last_scan_entries", String(countIndexEntries(db)));
      setIndexMeta(db, "config_key", transcriptConfigFingerprint(config));

      return {
        startedAt,
        finishedAt: now().toISOString(),
        durationMs: Math.round(performance.now() - startedMs),
        skipped: false,
        reason: null,
        files,
        opencode,
        warnings: warnings.values(),
        errors: errors.values(),
        totals: {
          entries: countIndexEntries(db),
          sessions: countIndexSessions(db),
        },
      };
    } finally {
      db.close();
    }
  } finally {
    workbeeProjects.close();
    lock.release();
  }
}

function clearJsonlSource(db: Database, source: (typeof JSONL_SOURCES)[number]): void {
  withImmediateTransaction(db, () => {
    db.query("DELETE FROM entries WHERE source = ?").run(source);
    db.query("DELETE FROM source_files WHERE source = ?").run(source);
    db.query("DELETE FROM sessions WHERE source = ?").run(source);
    db.query("DELETE FROM warnings WHERE source = ?").run(source);
  });
}

function clearOpencodeSource(db: Database): void {
  withImmediateTransaction(db, () => {
    db.query("DELETE FROM entries WHERE source = 'opencode'").run();
    db.query("DELETE FROM opencode_sessions").run();
    db.query("DELETE FROM opencode_messages").run();
    db.query("DELETE FROM sessions WHERE source = 'opencode'").run();
    db.query("DELETE FROM warnings WHERE source = 'opencode'").run();
  });
}

function collectJsonlFiles(
  db: Database,
  source: (typeof JSONL_SOURCES)[number],
  root: string,
  config: TranscriptConfig,
  files: FileBuildReport[],
  warnings: WarningCollector,
  errors: WarningCollector,
  touch: () => void,
  workbeeProjects: WorkbeeProjectResolver,
): void {
  if (!existsSync(root)) return;
  const discovered = discoverJsonlFiles(root);
  const seen = new Set(discovered);

  for (const path of discovered) {
    touch();
    try {
      files.push(processJsonlFile(db, source, path, config, warnings, workbeeProjects));
    } catch (error) {
      errors.add(source, `${path}：${messageOf(error)}`);
    }
  }

  for (const row of listSourceFileRows(db, source)) {
    if (seen.has(row.path)) continue;
    withImmediateTransaction(db, () => {
      deleteEntriesForOrigin(db, source, row.path);
      deleteSourceFileRow(db, source, row.path);
      db.query("DELETE FROM warnings WHERE source = ? AND origin = ?").run(source, row.path);
      deleteSessionRowIfEmpty(db, source, row.session_ref);
    });
  }
}

/**
 * 來源檔被刪除（使用者清除或 WorkBee GC 清掉舊逐字稿）後，sessions 列會變成孤兒，
 * transcript_read 就會回空陣列而不是 NOT_FOUND。同一個 session 可能還有多個來源檔，
 * 因此只在 entries 與 source_files 都沒有殘留時才刪。
 */
function deleteSessionRowIfEmpty(db: Database, source: string, sessionRef: string): void {
  const remainingEntries = db
    .query<{ count: number }, [string, string]>(
      "SELECT COUNT(*) AS count FROM entries WHERE source = ? AND session_ref = ?",
    )
    .get(source, sessionRef);
  if ((remainingEntries?.count ?? 0) > 0) return;
  const remainingFiles = db
    .query<{ count: number }, [string, string]>(
      "SELECT COUNT(*) AS count FROM source_files WHERE source = ? AND session_ref = ?",
    )
    .get(source, sessionRef);
  if ((remainingFiles?.count ?? 0) > 0) return;
  db.query("DELETE FROM sessions WHERE source = ? AND session_ref = ?").run(source, sessionRef);
}

function discoverJsonlFiles(root: string): string[] {
  const output: string[] = [];
  const stack = [resolve(root)];
  while (stack.length > 0) {
    const directory = stack.pop();
    if (!directory) continue;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        output.push(path);
      }
    }
  }
  return output.sort();
}

function processJsonlFile(
  db: Database,
  source: (typeof JSONL_SOURCES)[number],
  path: string,
  config: TranscriptConfig,
  warnings: WarningCollector,
  workbeeProjects: WorkbeeProjectResolver,
): FileBuildReport {
  const adapter = ADAPTERS[source];
  const stat = statSync(path);
  const mtimeMs = Math.trunc(stat.mtimeMs);
  const prior = getSourceFileRow(db, source, path);
  const priorStateJson = parseStateJson(prior?.state_json);
  const priorState = prior ? adapter.restoreState(path, priorStateJson) : null;
  const priorProjectPath = priorState?.projectPath ?? prior?.project_path ?? undefined;

  if (priorProjectPath && isProjectExcluded(priorProjectPath, config.excludeProjects)) {
    withImmediateTransaction(db, () => {
      upsertSessionRow(
        db,
        source,
        priorState?.sessionRef ?? prior?.session_ref ?? path,
        priorProjectPath,
        0,
      );
      deleteEntriesForOrigin(db, source, path);
      deleteSourceFileRow(db, source, path);
      db.query("DELETE FROM warnings WHERE source = ? AND origin = ?").run(source, path);
    });
    return {
      source,
      path,
      parsedLines: 0,
      addedEntries: 0,
      fromOffset: prior?.offset_bytes ?? 0,
      toOffset: prior?.offset_bytes ?? 0,
      reset: false,
      skippedReason: "excluded-project",
    };
  }

  // WorkBee 放寬解析契約後，舊版 state 的 offset 不能沿用，必須整份重讀一次。
  const replay = source === "workbee" && prior !== null && workbeeStateNeedsReplay(priorStateJson);
  const unchanged =
    !replay && prior !== null && stat.size === prior.offset_bytes && mtimeMs === prior.mtime_ms;
  if (unchanged) {
    return {
      source,
      path,
      parsedLines: 0,
      addedEntries: 0,
      fromOffset: prior.offset_bytes,
      toOffset: prior.offset_bytes,
      reset: false,
    };
  }

  const reset =
    prior === null ||
    replay ||
    stat.size < prior.offset_bytes ||
    (stat.size === prior.offset_bytes && mtimeMs !== prior.mtime_ms);

  if (stat.size > config.maxFileBytes && (reset || prior === null)) {
    warnings.add(source, `${path}：檔案超過索引上限 ${config.maxFileBytes} bytes，未建立索引`);
    return {
      source,
      path,
      parsedLines: 0,
      addedEntries: 0,
      fromOffset: 0,
      toOffset: 0,
      reset,
      skippedReason: "too-large",
    };
  }

  const offset = reset ? 0 : (prior?.offset_bytes ?? 0);
  const state = reset ? adapter.createState(path) : adapter.restoreState(path, priorStateJson);
  const buffer = readFromOffset(path, offset, stat.size);
  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline < 0) {
    return {
      source,
      path,
      parsedLines: 0,
      addedEntries: 0,
      fromOffset: offset,
      toOffset: offset,
      reset,
    };
  }

  const complete = buffer.subarray(0, lastNewline + 1);
  const toOffset = offset + complete.byteLength;
  const lines = complete.toString("utf8").split("\n");
  const entries: ParsedEntry[] = [];
  const fileWarnings = new Map<string, number>();
  let parsedLines = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    parsedLines += 1;
    let record: Record<string, unknown> | null = null;
    try {
      record = asRecord(JSON.parse(trimmed));
    } catch {
      increment(fileWarnings, "不是有效的 JSON 行");
      continue;
    }
    if (!record) {
      increment(fileWarnings, "紀錄不是 JSON 物件");
      continue;
    }
    const result = (() => {
      try {
        return adapter.parseRecord(record, state);
      } catch (error) {
        increment(fileWarnings, `解析失敗：${messageOf(error)}`);
        return null;
      }
    })();
    if (!result) continue;
    if (result.warning) increment(fileWarnings, result.warning);
    entries.push(...result.entries);
  }

  if (source === "workbee") {
    // 標頭或遙測指向 worktree 時，一律歸屬回主專案根目錄再寫進索引。
    const projectPath = workbeeProjects.resolve(state.sessionRef, state.projectPath);
    if (projectPath) state.projectPath = projectPath;
  }

  if (state.projectPath && isProjectExcluded(state.projectPath, config.excludeProjects)) {
    withImmediateTransaction(db, () => {
      upsertSessionRow(db, source, state.sessionRef, state.projectPath ?? null, 0);
      deleteEntriesForOrigin(db, source, path);
      deleteSourceFileRow(db, source, path);
      db.query("DELETE FROM warnings WHERE source = ? AND origin = ?").run(source, path);
    });
    return {
      source,
      path,
      parsedLines,
      addedEntries: 0,
      fromOffset: offset,
      toOffset,
      reset,
      skippedReason: "excluded-project",
    };
  }

  let addedEntries = 0;
  withImmediateTransaction(db, () => {
    if (reset) deleteEntriesForOrigin(db, source, path);
    addedEntries = insertParsedEntries(db, {
      source,
      sessionRef: state.sessionRef,
      projectPath: state.projectPath ?? null,
      origin: path,
      entries,
      maxEntryChars: config.maxEntryChars,
    });
    upsertSourceFileRow(db, {
      source,
      path,
      sessionRef: state.sessionRef,
      projectPath: state.projectPath ?? null,
      mtimeMs,
      sizeBytes: stat.size,
      offsetBytes: toOffset,
      stateJson: JSON.stringify(state),
    });
    upsertSessionRow(db, source, state.sessionRef, state.projectPath ?? null, state.turn);
    recordWarnings(db, source, path, fileWarnings);
  });

  for (const [message, occurrences] of fileWarnings) {
    warnings.add(source, message, occurrences);
  }

  return {
    source,
    path,
    parsedLines,
    addedEntries,
    fromOffset: offset,
    toOffset,
    reset,
  };
}

function parseStateJson(value: string | undefined): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** 具位置參數的讀取函式簽章；測試可注入只回部分位元組的實作。 */
export type PositionalRead = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
) => number;

export function readFromOffset(
  path: string,
  offset: number,
  size: number,
  read: PositionalRead = readSyncAt,
): Buffer {
  const length = Math.max(0, size - offset);
  if (length === 0) return Buffer.alloc(0);
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    let filled = 0;
    // readSync 可能 short read（一次只回部分位元組），要讀到讀滿或 EOF，
    // 否則 Buffer.alloc 的尾端會留下 NUL bytes，讓逐字稿解析出半截的 JSON 行。
    while (filled < length) {
      const bytesRead = read(fd, buffer, filled, length - filled, offset + filled);
      if (bytesRead <= 0) break;
      filled += bytesRead;
    }
    return filled === length ? buffer : buffer.subarray(0, filled);
  } finally {
    closeSync(fd);
  }
}

function readSyncAt(
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): number {
  return readSync(fd, buffer, offset, length, position);
}

function increment(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

interface OpencodeReport {
  readonly sessions: number;
  readonly changedMessages: number;
  readonly addedEntries: number;
}

function indexOpencode(
  db: Database,
  env: NodeJS.ProcessEnv,
  config: TranscriptConfig,
  warnings: WarningCollector,
  errors: WarningCollector,
  now: () => Date,
  touch: () => void,
): OpencodeReport {
  const path = transcriptPaths(env).opencodeDb;
  if (!existsSync(path)) {
    return { sessions: 0, changedMessages: 0, addedEntries: 0 };
  }

  const sourceDb = openOpencodeReadonly(path);
  if (!sourceDb) {
    const message = `${path}：無法以唯讀方式開啟`;
    errors.add("opencode", message);
    recordWarnings(db, "opencode", path, new Map([[message, 1]]));
    return { sessions: 0, changedMessages: 0, addedEntries: 0 };
  }

  try {
    const schema = detectOpencodeSchema(sourceDb);
    if (!schema) {
      const message = "OpenCode 資料庫沒有可辨識的對話資料表";
      warnings.add("opencode", message);
      recordWarnings(db, "opencode", path, new Map([[message, 1]]));
      return { sessions: 0, changedMessages: 0, addedEntries: 0 };
    }

    const sessions = listOpencodeSessions(sourceDb, schema);
    const seen = new Set<string>();
    let indexedSessions = 0;
    let changedMessages = 0;
    let addedEntries = 0;

    for (const session of sessions) {
      touch();
      const sessionRef = `opencode:${session.sessionId}`;
      seen.add(sessionRef);

      if (isProjectExcluded(session.projectPath ?? undefined, config.excludeProjects)) {
        upsertSessionRow(db, "opencode", sessionRef, session.projectPath, 0);
        removeOpencodeSession(db, sessionRef, true);
        continue;
      }

      const state = db
        .query<{ last_time: number; last_turn: number }, [string]>(
          "SELECT last_time, last_turn FROM opencode_sessions WHERE session_ref = ?",
        )
        .get(sessionRef);
      const watermark = state?.last_time ?? 0;
      if (watermark > 0 && session.timeUpdated <= watermark) continue;

      const changes = readOpencodeChanges(sourceDb, schema, session.sessionId, watermark);
      for (const warning of changes.warnings) {
        warnings.add("opencode", warning.message);
        recordWarnings(db, "opencode", warning.messageRef, new Map([[warning.message, 1]]));
      }

      const sourceMessageIds = listOpencodeMessageIds(sourceDb, schema, session.sessionId);
      const indexedMessages = db
        .query<{ message_ref: string; turn: number }, [string]>(
          "SELECT message_ref, turn FROM opencode_messages WHERE session_ref = ?",
        )
        .all(sessionRef);
      const recordedTurns = new Map(
        indexedMessages.map((row) => [row.message_ref, row.turn] as const),
      );
      const removedMessages = indexedMessages
        .map((row) => row.message_ref)
        .filter((messageRef) => !sourceMessageIds.has(messageRef));
      const unreadableMessages = new Set(
        changes.warnings.map((warning) => warning.messageRef),
      );

      let lastTurn = state?.last_turn ?? 0;
      let sessionAdded = 0;

      withImmediateTransaction(db, () => {
        for (const messageRef of unreadableMessages) {
          // 讀不懂的訊息只清 entries；opencode_messages 的 turn 對應要留著，
          // 否則重讀時會把它當成新訊息重算 turn，後面所有 user 訊息的 turn 都會位移。
          deleteEntriesForOrigin(db, "opencode", messageRef);
          const recorded = recordedTurns.get(messageRef);
          if (recorded !== undefined) lastTurn = Math.max(lastTurn, recorded);
        }

        for (const message of changes.messages) {
          const existing = db
            .query<{ turn: number }, [string, string]>(
              "SELECT turn FROM opencode_messages WHERE session_ref = ? AND message_ref = ?",
            )
            .get(sessionRef, message.messageRef);

          let turn: number;
          if (existing) {
            turn = existing.turn;
            lastTurn = Math.max(lastTurn, turn);
          } else if (message.role === "user") {
            lastTurn += 1;
            turn = lastTurn;
          } else {
            turn = Math.max(lastTurn, 1);
          }

          const entries: ParsedEntry[] = message.blocks.map((block) => ({
            originSeq: message.seq,
            blockIndex: block.blockIndex,
            turn,
            role: block.role,
            text: block.text,
            ...(block.toolName ? { toolName: block.toolName } : {}),
            ...(block.at ? { at: block.at } : {}),
          }));

          deleteEntriesForOrigin(db, "opencode", message.messageRef);
          sessionAdded += insertParsedEntries(db, {
            source: "opencode",
            sessionRef,
            projectPath: session.projectPath,
            origin: message.messageRef,
            entries,
            maxEntryChars: config.maxEntryChars,
          });

          db.query(
            `INSERT INTO opencode_messages (session_ref, message_ref, turn, time_updated)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(session_ref, message_ref) DO UPDATE SET
               turn = excluded.turn,
               time_updated = excluded.time_updated`,
          ).run(sessionRef, message.messageRef, turn, message.timeUpdated);
        }

        for (const messageRef of removedMessages) {
          deleteEntriesForOrigin(db, "opencode", messageRef);
          db.query(
            "DELETE FROM opencode_messages WHERE session_ref = ? AND message_ref = ?",
          ).run(sessionRef, messageRef);
          db.query("DELETE FROM warnings WHERE source = 'opencode' AND origin = ?").run(
            messageRef,
          );
        }

        upsertSessionRow(db, "opencode", sessionRef, session.projectPath, lastTurn);

        db.query(
          `INSERT INTO opencode_sessions (session_ref, project_path, last_time, last_turn, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(session_ref) DO UPDATE SET
             project_path = excluded.project_path,
             last_time = MAX(opencode_sessions.last_time, excluded.last_time),
             last_turn = MAX(opencode_sessions.last_turn, excluded.last_turn),
             updated_at = excluded.updated_at`,
        ).run(
          sessionRef,
          session.projectPath,
          Math.max(watermark, changes.maxTime, session.timeUpdated),
          lastTurn,
          now().toISOString(),
        );
      });

      indexedSessions += 1;
      changedMessages += changes.messages.length;
      addedEntries += sessionAdded;
    }

    const indexedSessionsInDb = db
      .query<{ session_ref: string }, []>("SELECT session_ref FROM opencode_sessions")
      .all();
    for (const row of indexedSessionsInDb) {
      if (!seen.has(row.session_ref)) removeOpencodeSession(db, row.session_ref);
    }

    const indexedMessages = db
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM opencode_messages")
      .get();
    if ((indexedMessages?.count ?? 0) > countIndexableOpencodeMessages(sourceDb, schema)) {
      reconcileOpencodeMessages(db, sourceDb, schema);
    }

    return {
      sessions: indexedSessions,
      changedMessages,
      addedEntries,
    };
  } catch (error) {
    errors.add("opencode", `${path}：${messageOf(error)}`);
    return { sessions: 0, changedMessages: 0, addedEntries: 0 };
  } finally {
    sourceDb.close();
  }
}

/**
 * 來源訊息數量少於索引數量時，代表有訊息被刪除或 compaction 掉。
 * 逐一比對既有 session 的訊息 id，清掉已不存在者的 entries。
 */
function reconcileOpencodeMessages(
  db: Database,
  sourceDb: Database,
  schema: "v2" | "v1",
): void {
  const sessions = db
    .query<{ session_ref: string }, []>("SELECT session_ref FROM opencode_sessions")
    .all();
  for (const session of sessions) {
    const sessionId = session.session_ref.startsWith("opencode:")
      ? session.session_ref.slice("opencode:".length)
      : session.session_ref;
    const sourceIds = listOpencodeMessageIds(sourceDb, schema, sessionId);
    const indexed = db
      .query<{ message_ref: string }, [string]>(
        "SELECT message_ref FROM opencode_messages WHERE session_ref = ?",
      )
      .all(session.session_ref);
    const missing = indexed
      .map((row) => row.message_ref)
      .filter((messageRef) => !sourceIds.has(messageRef));
    if (missing.length === 0) continue;
    withImmediateTransaction(db, () => {
      for (const messageRef of missing) {
        deleteEntriesForOrigin(db, "opencode", messageRef);
        db.query(
          "DELETE FROM opencode_messages WHERE session_ref = ? AND message_ref = ?",
        ).run(session.session_ref, messageRef);
        db.query("DELETE FROM warnings WHERE source = 'opencode' AND origin = ?").run(
          messageRef,
        );
      }
    });
  }
}

function removeOpencodeSession(
  db: Database,
  sessionRef: string,
  keepMetadata = false,
): void {
  withImmediateTransaction(db, () => {
    deleteEntriesForSession(db, sessionRef);
    db.query(
      `DELETE FROM warnings
       WHERE source = 'opencode'
         AND origin IN (SELECT message_ref FROM opencode_messages WHERE session_ref = ?)`,
    ).run(sessionRef);
    db.query("DELETE FROM opencode_messages WHERE session_ref = ?").run(sessionRef);
    db.query("DELETE FROM opencode_sessions WHERE session_ref = ?").run(sessionRef);
    if (!keepMetadata) {
      db.query("DELETE FROM sessions WHERE source = 'opencode' AND session_ref = ?").run(
        sessionRef,
      );
    }
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
