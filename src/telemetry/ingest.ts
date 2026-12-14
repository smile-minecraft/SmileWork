import type { Database } from "bun:sqlite";
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { openDatabase } from "../db/index.ts";
import { withImmediateTransaction } from "../db/transaction.ts";
import { gitLocationFor } from "../project/git.ts";
import { canonicalizePath, resolveWorkbeeDataDir } from "../shared/paths.ts";
import { nowIso } from "../shared/time.ts";
import { parseTelemetryLine, type TelemetryLine } from "./types.ts";

const INODE_KEY = "telemetry.workbee.inode";
const OFFSET_KEY = "telemetry.workbee.offset";

const SOURCE_FILE = "telemetry.jsonl";
/** 輪替檔最多往回找幾層，避免異常檔案系統上無止盡掃描。 */
const MAX_ROTATED_FILES = 32;

/** 輪替檔依序是 telemetry.jsonl.1、.2、…；數字越大越舊。 */
function rotatedFilePath(dataDir: string, index: number): string {
  return join(dataDir, `${SOURCE_FILE}.${index}`);
}

/** 匯入結果；`warnings` 為非致命提示，呼叫端不該因此視為失敗。 */
export interface TelemetryIngestReport {
  readonly dataDir: string;
  readonly sourcePath: string;
  readonly warnings: readonly string[];
  readonly inserted: number;
  readonly duplicates: number;
  readonly skipped: number;
  readonly skippedReasons: readonly SkippedReason[];
  readonly offset: number | null;
  readonly inode: number | null;
  readonly rotated: boolean;
  /** 輪替補讀時命中 knownInode 的檔案（例如 telemetry.jsonl.2）；沒補讀時為 null。 */
  readonly rotatedFile: string | null;
  readonly truncated: boolean;
}

export interface SkippedReason {
  readonly reason: string;
  readonly field: string | null;
  readonly detail: string;
  readonly count: number;
}

export interface TelemetryIngestOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** 已開啟的資料庫；省略時依環境變數開啟 SMILEWORK_HOME 內的資料庫。 */
  readonly db?: Database;
  /** 覆寫 WorkBee 資料目錄；省略時走 `resolveWorkbeeDataDir` 的四層解析。 */
  readonly dataDir?: string;
}

interface StoredCursor {
  readonly inode: number | null;
  readonly offset: number | null;
}

interface LineBatch {
  readonly lines: readonly string[];
  /** 已消耗的位元組數；最後一段沒有換行的半行不計入。 */
  readonly consumed: number;
}

/**
 * 從指定偏移量讀到檔案尾端，只回傳以換行結尾的完整行。
 * 偏移量一律以位元組計算，避免多位元組字元讓長度與實際位置錯開。
 */
function readCompleteLines(fd: number, offset: number): LineBatch {
  const size = fstatSync(fd).size;
  const start = Math.max(0, Math.min(offset, size));
  const length = size - start;
  if (length <= 0) return { lines: [], consumed: 0 };

  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const bytes = readSync(fd, buffer, read, length - read, start + read);
    if (bytes <= 0) break;
    read += bytes;
  }
  const chunk = buffer.subarray(0, read);
  const lastNewline = chunk.lastIndexOf(0x0a);
  if (lastNewline < 0) return { lines: [], consumed: 0 };

  // 空白行不是資料列，直接略過；split 結尾的空字串同理。
  const complete = chunk.subarray(0, lastNewline + 1);
  const lines = complete
    .toString("utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  return { lines, consumed: complete.length };
}

/** inode 與內容都取自同一個 fd，避免 open 與 stat 之間檔案被輪替。 */
function withFile<T>(path: string, run: (fd: number) => T): T {
  const fd = openSync(path, "r");
  try {
    return run(fd);
  } finally {
    closeSync(fd);
  }
}

interface RotatedBackfill {
  /** 依時間順序排好的補讀批次：命中檔尾端殘餘，再往 .N−1 … .1 讀回去。 */
  readonly batches: readonly string[][];
  /** 命中 knownInode 的輪替檔路徑；找不到時為 null。 */
  readonly matchedPath: string | null;
  /** 命中檔尾端未能補齊的半行位元組數。 */
  readonly remainder: number;
}

/**
 * 輪替時 knownInode 會被往後推：每多輪替一次就從 .1 變成 .2、.3⋯。
 * 由 .1 往上掃到第一個不存在的編號為止，找到 knownInode 後從它的已知偏移量補讀，
 * 再依時間順序讀回比它新的輪替檔（.N−1 … .1）。
 */
function collectRotatedBackfill(
  dataDir: string,
  knownInode: number,
  knownOffset: number,
): RotatedBackfill {
  const rotatedPaths: string[] = [];
  for (let index = 1; index <= MAX_ROTATED_FILES; index += 1) {
    const path = rotatedFilePath(dataDir, index);
    if (!existsSync(path)) break;
    rotatedPaths.push(path);
  }

  const matchedIndex = rotatedPaths.findIndex((path) => {
    try {
      return statSync(path).ino === knownInode;
    } catch {
      return false;
    }
  });
  if (matchedIndex < 0) return { batches: [], matchedPath: null, remainder: 0 };

  const batches: string[][] = [];
  let remainder = 0;
  const matchedPath = rotatedPaths[matchedIndex]!;

  withFile(matchedPath, (fd) => {
    const stats = fstatSync(fd);
    if (stats.ino !== knownInode) return;
    const tail = readCompleteLines(fd, knownOffset);
    if (tail.lines.length > 0) batches.push([...tail.lines]);
    remainder = Math.max(0, stats.size - (knownOffset + tail.consumed));
  });

  // .1 → .N 之間，編號比命中檔小的是「比它新」的輪替檔，依時間順序（編號大到小）補讀。
  for (let index = matchedIndex - 1; index >= 0; index -= 1) {
    withFile(rotatedPaths[index]!, (fd) => {
      const batch = readCompleteLines(fd, 0);
      if (batch.lines.length > 0) batches.push([...batch.lines]);
    });
  }

  return { batches, matchedPath, remainder };
}

function readCursor(db: Database): StoredCursor {
  const rows = db
    .query<{ key: string; value: string }, [string, string]>(
      "SELECT key, value FROM metadata WHERE key IN (?, ?)",
    )
    .all(INODE_KEY, OFFSET_KEY);
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const inode = Number(values.get(INODE_KEY));
  const offset = Number(values.get(OFFSET_KEY));
  return {
    inode: values.has(INODE_KEY) && Number.isFinite(inode) ? inode : null,
    offset: values.has(OFFSET_KEY) && Number.isFinite(offset) && offset >= 0 ? offset : null,
  };
}

function writeCursor(db: Database, inode: number, offset: number, now: string): void {
  const statement = db.query(
    `INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  statement.run(INODE_KEY, String(inode), now);
  statement.run(OFFSET_KEY, String(offset), now);
}

/**
 * project_id 的補齊順序：JSON 的 projectId > workId 所屬專案 > 已登記路徑 >
 * git 反查（linked worktree）。每段都只回傳實際存在的參照，找不到就往下一段找。
 */
class ProjectResolver {
  readonly #db: Database;
  readonly #canonicalRoots = new Map<string, string>();
  readonly #canonicalPathCache = new Map<string, string>();
  readonly #gitProjectCache = new Map<string, string | null>();
  #rootsLoaded = false;

  constructor(db: Database) {
    this.#db = db;
  }

  resolve(line: TelemetryLine): { projectId: string | null; workId: string | null } {
    const work = this.#workRow(line.workId);
    const projectId =
      this.#existingProjectId(line.projectId) ??
      work?.project_id ??
      this.#projectIdForRoot(line.projectRoot);
    return { projectId, workId: work === null ? null : line.workId };
  }

  #workRow(workId: string | null): { project_id: string } | null {
    if (workId === null) return null;
    return (
      this.#db
        .query<{ project_id: string }, [string]>("SELECT project_id FROM work_items WHERE work_id = ?")
        .get(workId) ?? null
    );
  }

  #existingProjectId(projectId: string | null): string | null {
    if (projectId === null) return null;
    const row = this.#db
      .query<{ project_id: string }, [string]>("SELECT project_id FROM projects WHERE project_id = ?")
      .get(projectId);
    return row === null ? null : row.project_id;
  }

  /** projectRoot 先正規化，再比對專案根目錄與已登記的 worktree 路徑。 */
  #projectIdForRoot(projectRoot: string | null): string | null {
    if (projectRoot === null) return null;
    if (!this.#rootsLoaded) this.#loadRoots();
    const canonical = this.#canonicalize(projectRoot);
    return this.#canonicalRoots.get(canonical) ?? this.#projectIdForGitWorktree(canonical);
  }

  /**
   * 沒有登記在 project_worktrees 的 linked worktree（例如 T3 Code 自己開的 worktree）
   * 單看路徑對不到專案；用 git 解出 common dir 與主 worktree，再回查已登記的專案。
   */
  #projectIdForGitWorktree(canonicalRoot: string): string | null {
    const cached = this.#gitProjectCache.get(canonicalRoot);
    if (cached !== undefined) return cached;

    const location = gitLocationFor(canonicalRoot);
    let projectId: string | null = null;
    if (location !== null) {
      projectId =
        this.#projectIdByCommonDir(location.commonDir) ??
        this.#canonicalRoots.get(location.mainWorktreePath) ??
        this.#canonicalRoots.get(location.rootPath) ??
        null;
    }
    this.#gitProjectCache.set(canonicalRoot, projectId);
    return projectId;
  }

  #projectIdByCommonDir(commonDir: string): string | null {
    const row = this.#db
      .query<{ project_id: string }, [string]>(
        "SELECT project_id FROM projects WHERE common_dir = ?",
      )
      .get(commonDir);
    return row === null ? null : row.project_id;
  }

  #canonicalize(path: string): string {
    const cached = this.#canonicalPathCache.get(path);
    if (cached !== undefined) return cached;
    const resolved = canonicalizePath(path);
    this.#canonicalPathCache.set(path, resolved);
    return resolved;
  }

  #loadRoots(): void {
    this.#rootsLoaded = true;
    const rows = this.#db
      .query<{ project_id: string; path: string }, []>(
        `SELECT project_id, root_path AS path FROM projects
         UNION ALL
         SELECT project_id, worktree_path AS path FROM project_worktrees`,
      )
      .all();
    for (const row of rows) {
      const canonical = this.#canonicalize(row.path);
      if (!this.#canonicalRoots.has(canonical)) {
        this.#canonicalRoots.set(canonical, row.project_id);
      }
    }
  }
}

interface BatchOutcome {
  readonly inserted: number;
  readonly duplicates: number;
  readonly skipped: number;
  readonly skippedReasons: readonly SkippedReason[];
}

interface InsertedRow {
  readonly line: TelemetryLine;
  readonly raw: string;
}

const INSERT_TELEMETRY = `
  INSERT OR IGNORE INTO run_telemetry (
    run_id, session_id, project_id, work_id, project_root, worktree_path, branch_name,
    harness, harness_version, model, profile, prompt_prefix_hash,
    started_at, ended_at, duration_ms, stop_reason,
    base_commit, completed_commit, tags_json,
    steps, max_steps, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
    prefix_drift_count, broker_cache_hits, broker_cache_misses, broker_cache_rejections,
    codemode_search_calls, codemode_exec_calls, codemode_host_calls, preflight_rejects,
    sandbox_oom_kills, sandbox_timeouts, output_spill_count, policy_denies,
    loop_breaker_trips, compaction_count, exec_queue_wait_ms, ram_throttle_ms,
    raw_json, ingested_at
  ) VALUES (
    ?, ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, ?,
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?
  )
`;

/**
 * 把一批 JSONL 行寫入 `run_telemetry`。呼叫端負責包在 IMMEDIATE 交易內，
 * 讓插入與 metadata 游標更新原子完成。
 */
function ingestLines(
  db: Database,
  batch: readonly string[],
  ingestedAt: string,
): BatchOutcome {
  const resolver = new ProjectResolver(db);
  const insert = db.query(INSERT_TELEMETRY);
  const reasons = new Map<string, SkippedReason>();
  const valid: InsertedRow[] = [];
  let skipped = 0;

  const recordSkip = (reason: string, field: string | null, detail: string): void => {
    skipped += 1;
    const key = `${reason}\u0000${field ?? ""}\u0000${detail}`;
    const existing = reasons.get(key);
    if (existing === undefined) {
      reasons.set(key, { reason, field, detail, count: 1 });
    } else {
      reasons.set(key, { ...existing, count: existing.count + 1 });
    }
  };

  for (const raw of batch) {
    const parsed = parseTelemetryLine(raw);
    if (!parsed.ok) {
      recordSkip(parsed.reason, parsed.field, parsed.detail);
      continue;
    }
    valid.push({ line: parsed.line, raw });
  }

  let inserted = 0;
  let duplicates = 0;
  for (const entry of valid) {
    const { line } = entry;
    const { projectId, workId } = resolver.resolve(line);
    const result = insert.run(
      line.runId,
      line.sessionId,
      projectId,
      workId,
      line.projectRoot,
      line.worktreePath,
      line.branchName,
      line.harness,
      line.harnessVersion,
      line.model,
      line.profile,
      line.promptPrefixHash,
      line.startedAt,
      line.endedAt,
      line.durationMs,
      line.stopReason,
      line.baseCommit,
      line.completedCommit,
      line.tagsJson,
      line.steps,
      line.maxSteps,
      line.inputTokens,
      line.cacheReadTokens,
      line.cacheWriteTokens,
      line.outputTokens,
      line.prefixDriftCount,
      line.brokerCacheHits,
      line.brokerCacheMisses,
      line.brokerCacheRejections,
      line.codemodeSearchCalls,
      line.codemodeExecCalls,
      line.codemodeHostCalls,
      line.preflightRejects,
      line.sandboxOomKills,
      line.sandboxTimeouts,
      line.outputSpillCount,
      line.policyDenies,
      line.loopBreakerTrips,
      line.compactionCount,
      line.execQueueWaitMs,
      line.ramThrottleMs,
      entry.raw,
      ingestedAt,
    );
    if (result.changes > 0) {
      inserted += 1;
      continue;
    }
    // OR IGNORE 也可能是外鍵等限制造成；先確認是真的重複再歸類。
    const existing = db
      .query<{ run_id: string }, [string]>("SELECT run_id FROM run_telemetry WHERE run_id = ?")
      .get(line.runId);
    if (existing === null) {
      recordSkip("insert-rejected", "runId", `run_telemetry 拒絕寫入 ${line.runId}`);
      continue;
    }
    duplicates += 1;
  }

  return {
    inserted,
    duplicates,
    skipped,
    skippedReasons: [...reasons.values()],
  };
}

/**
 * 增量匯入 WorkBee 的 `telemetry.jsonl`。
 *
 * - 目錄或檔案不存在時只回 warning，不建目錄、不動游標。
 * - 以 metadata 的 inode／位元組偏移量判斷增量、輪替與截斷。
 * - 所有插入與游標更新在同一個 IMMEDIATE 交易內完成。
 * - 來源目錄全程唯讀。
 */
export function ingestTelemetry(options: TelemetryIngestOptions = {}): TelemetryIngestReport {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? resolveWorkbeeDataDir(env);
  const sourcePath = join(dataDir, SOURCE_FILE);

  const base = { dataDir, sourcePath };
  const empty = (warnings: readonly string[]): TelemetryIngestReport => ({
    ...base,
    warnings,
    inserted: 0,
    duplicates: 0,
    skipped: 0,
    skippedReasons: [],
    offset: null,
    inode: null,
    rotated: false,
    rotatedFile: null,
    truncated: false,
  });

  if (!existsSync(dataDir)) {
    return empty([`WorkBee 資料目錄不存在，略過遙測匯入：${dataDir}`]);
  }
  if (!existsSync(sourcePath)) {
    return empty([`找不到遙測檔，略過遙測匯入：${sourcePath}`]);
  }

  const db = options.db ?? openDatabase({ env });
  const ownsDatabase = options.db === undefined;
  try {
    const cursor = readCursor(db);

    // 整個讀取都在同一個 fd 上完成，避免 open 與 stat 之間被輪替或截斷。
    const snapshot = withFile(sourcePath, (fd) => {
      const stats = fstatSync(fd);
      const currentInode = stats.ino;
      const currentSize = stats.size;
      const knownInode = cursor.inode;
      const knownOffset = cursor.offset;
      const rotated = knownInode !== null && knownInode !== currentInode;
      const truncated =
        knownInode !== null &&
        knownInode === currentInode &&
        knownOffset !== null &&
        currentSize < knownOffset;

      // 輪替時先補讀 knownInode 所在的輪替檔（.1 … .N），再從新檔開頭讀。
      const batches: string[][] = [];
      let rotatedFile: string | null = null;
      let rotatedRemainder = 0;
      if (rotated && knownInode !== null && knownOffset !== null) {
        const backfill = collectRotatedBackfill(dataDir, knownInode, knownOffset);
        batches.push(...backfill.batches.map((batch) => [...batch]));
        rotatedFile = backfill.matchedPath === null ? null : basename(backfill.matchedPath);
        rotatedRemainder = backfill.remainder;
      }

      const startOffset = knownInode === null || rotated || truncated ? 0 : (knownOffset ?? 0);
      const primary = readCompleteLines(fd, startOffset);
      batches.push([...primary.lines]);

      return {
        currentInode,
        currentSize,
        rotated,
        truncated,
        batches,
        rotatedFile,
        rotatedRemainder,
        nextOffset: startOffset + primary.consumed,
      };
    });

    const nextOffset = snapshot.nextOffset;
    const warnings: string[] = [];
    if (snapshot.truncated) {
      warnings.push(
        `遙測檔長度小於已記錄偏移量（${snapshot.currentSize} < ${cursor.offset}），從檔頭重讀：${sourcePath}`,
      );
    }
    if (snapshot.rotated && snapshot.rotatedFile === null) {
      warnings.push(
        `偵測到遙測檔輪替，但在 ${SOURCE_FILE}.1 到 .${MAX_ROTATED_FILES} 之間找不到 offset 所屬的檔案：${dataDir}`,
      );
    }
    if (snapshot.rotatedRemainder > 0) {
      warnings.push(
        `${snapshot.rotatedFile ?? SOURCE_FILE} 尾端有 ${snapshot.rotatedRemainder} 位元組未換行的半行，輪替後無法補齊：${dataDir}`,
      );
    }

    const ingestedAt = nowIso();
    const outcome = withImmediateTransaction(db, () => {
      let inserted = 0;
      let duplicates = 0;
      let skipped = 0;
      const reasons: SkippedReason[] = [];
      for (const batch of snapshot.batches) {
        const result = ingestLines(db, batch, ingestedAt);
        inserted += result.inserted;
        duplicates += result.duplicates;
        skipped += result.skipped;
        reasons.push(...result.skippedReasons);
      }
      writeCursor(db, snapshot.currentInode, nextOffset, ingestedAt);
      return { inserted, duplicates, skipped, reasons };
    });

    return {
      ...base,
      warnings,
      inserted: outcome.inserted,
      duplicates: outcome.duplicates,
      skipped: outcome.skipped,
      skippedReasons: mergeSkippedReasons(outcome.reasons),
      offset: nextOffset,
      inode: snapshot.currentInode,
      rotated: snapshot.rotated,
      rotatedFile: snapshot.rotatedFile,
      truncated: snapshot.truncated,
    };
  } finally {
    if (ownsDatabase) db.close();
  }
}

/** 補讀與主檔可能出現同一個原因，合併後再回報。 */
function mergeSkippedReasons(reasons: readonly SkippedReason[]): SkippedReason[] {
  const merged = new Map<string, SkippedReason>();
  for (const item of reasons) {
    const key = `${item.reason}\u0000${item.field ?? ""}\u0000${item.detail}`;
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, { ...item });
    } else {
      merged.set(key, { ...existing, count: existing.count + item.count });
    }
  }
  return [...merged.values()];
}
