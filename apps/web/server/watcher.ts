import { existsSync, watch, type FSWatcher } from "node:fs";
import type { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
import { resolveWorkbeeDataDir } from "../../../src/shared/paths.ts";
import { parseStoredObject } from "../../../src/shared/stored-json.ts";
import { ingestTelemetry } from "../../../src/telemetry/index.ts";
import { buildLiveAgents, nextExpiryMs, type LiveAgentsSnapshot } from "./agents.ts";

export type DirtyScope = "projects" | "work" | "knowledge" | "signals" | "telemetry";

export interface EventFeedItem {
  eventId: string;
  projectId: string;
  sequence: number;
  kind: string;
  actor: string;
  actorModel: string | null;
  workId: string | null;
  fromStatus: string | null;
  toStatus: string | null;
  resolution: string | null;
  summary: string | null;
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface WsClientData {
  id: string;
  projectId: string | null;
}

interface SnapshotWatermark {
  eventsCount: number;
  eventsMaxCreatedAt: string;
  workStamp: string;
  evidenceStamp: string;
  knowledgeStamp: string;
  signalsStamp: string;
  projectsStamp: string;
  runTelemetryStamp: string;
}

interface EventRow {
  event_id: string;
  project_id: string;
  sequence: number;
  kind: string;
  actor: string;
  actor_model: string | null;
  work_id: string | null;
  from_status: string | null;
  to_status: string | null;
  resolution: string | null;
  summary: string | null;
  details: string | null;
  created_at: string;
}

export function mapEventRow(row: EventRow): EventFeedItem {
  return {
    eventId: row.event_id,
    projectId: row.project_id,
    sequence: row.sequence,
    kind: row.kind,
    actor: row.actor,
    actorModel: row.actor_model,
    workId: row.work_id,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    resolution: row.resolution,
    summary: row.summary,
    details: parseStoredObject(row.details, {
      entity: "事件",
      id: row.event_id,
      field: "details",
    }),
    createdAt: row.created_at,
  };
}

export interface RealtimeHubOptions {
  db: () => Database;
  watchDir: string;
  now: () => number;
  pollIntervalMs?: number;
  debounceMs?: number;
  /** 解析 WorkBee 資料目錄用的環境變數；省略時以 watchDir 覆寫 SMILEWORK_HOME。 */
  env?: NodeJS.ProcessEnv;
  /** 直接指定 WorkBee 資料目錄，跳過四層解析；主要供測試與自訂部署使用。 */
  telemetryDataDir?: string;
  /** 遙測檔輪詢間隔；預設與 SQLite 輪詢同節奏，純檔案監聽漏掉的遠端寫入靠它補底。 */
  telemetryPollIntervalMs?: number;
}

const TELEMETRY_FILE = "telemetry.jsonl";
/** 增量事件一次抓一批；單批不足 LIMIT 就代表已經排空。 */
const EVENT_BATCH_LIMIT = 100;
/** 單次檢查最多追幾批事件，避免一次補齊大量積壓時卡住事件迴圈；剩下的下一輪續傳。 */
const MAX_EVENT_BATCHES = 50;

/**
 * 監聽 SmileWork SQLite WAL 變更並透過原生 Bun WebSocket 推播事件與髒區通知。
 * 只有在有 WebSocket 連線時才會啟動 fs.watch 與輕量游標檢查，所有客戶端斷線即自動停止。
 *
 * 連線期間也會增量匯入 WorkBee 的 `telemetry.jsonl`；資料目錄不存在（外接碟未掛載）時
 * 只跳過，不建立目錄、不拋錯，匯入到新資料列時推播 `telemetry` 髒區。
 */
export class RealtimeHub {
  private readonly getDb: () => Database;
  private readonly watchDir: string;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly envOverride: NodeJS.ProcessEnv | undefined;
  private readonly configuredTelemetryDataDir: string | null;
  private readonly telemetryPollIntervalMs: number;
  private readonly clients = new Set<ServerWebSocket<WsClientData>>();

  private fsWatcher: FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private telemetryDir: string | null = null;
  private telemetryWatcher: FSWatcher | null = null;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  private telemetryDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastWatermark: SnapshotWatermark | null = null;
  private lastSequenceByProject = new Map<string, number>();
  private liveAgents: { signature: string; expiresAt: number | null } | null = null;

  constructor(options: RealtimeHubOptions) {
    this.getDb = options.db;
    this.watchDir = options.watchDir;
    this.now = options.now;
    this.pollIntervalMs = options.pollIntervalMs ?? 800;
    this.debounceMs = options.debounceMs ?? 120;
    this.envOverride = options.env;
    this.configuredTelemetryDataDir = options.telemetryDataDir ?? null;
    // 遙測是慢速來源，輪詢節奏比 SQLite WAL 檢查放寬；fs.watch 命中時仍會即時補匯。
    this.telemetryPollIntervalMs =
      options.telemetryPollIntervalMs ?? this.pollIntervalMs * 3;
  }

  /** 設定檔與 WorkBee 資料目錄都以實際監聽的 SMILEWORK_HOME 為準，不依賴啟動時的工作目錄。 */
  private resolveEnv(): NodeJS.ProcessEnv {
    return this.envOverride ?? { ...process.env, SMILEWORK_HOME: this.watchDir };
  }

  get clientCount(): number {
    return this.clients.size;
  }

  get isWatching(): boolean {
    return (
      this.pollTimer !== null ||
      this.fsWatcher !== null ||
      this.telemetryTimer !== null ||
      this.telemetryWatcher !== null
    );
  }

  addClient(ws: ServerWebSocket<WsClientData>): void {
    const wasEmpty = this.clients.size === 0;
    this.clients.add(ws);
    if (wasEmpty) {
      this.startWatching();
    }
    this.safeSend(ws, {
      type: "connected",
      timestamp: new Date().toISOString(),
      clients: this.clients.size,
    });
    this.sendInitialAgents(ws);
  }

  updateClientProject(ws: ServerWebSocket<WsClientData>, projectId: string | null): void {
    ws.data.projectId = projectId;
  }

  removeClient(ws: ServerWebSocket<WsClientData>): void {
    this.clients.delete(ws);
    if (this.clients.size === 0) {
      this.stopWatching();
    }
  }

  /** 本機 API 寫入後立即觸發同步推播，不必等待檔案監聽防抖。 */
  notifyMutation(scopes: readonly DirtyScope[], projectId?: string | null): void {
    if (this.clients.size === 0) return;
    this.checkForChanges(new Set(scopes), projectId ?? null);
  }

  close(): void {
    this.stopWatching();
    for (const ws of this.clients) {
      try {
        ws.close(1001, "Server shutting down");
      } catch {
        // 連線已關閉時忽略
      }
    }
    this.clients.clear();
  }

  private startWatching(): void {
    this.seedWatermarks();

    if (existsSync(this.watchDir)) {
      try {
        this.fsWatcher = watch(this.watchDir, (_eventType, filename) => {
          if (
            filename &&
            !filename.startsWith("smilework.db")
          ) {
            return;
          }
          this.scheduleCheck();
        });
        this.fsWatcher.on("error", () => {
          // 檔案監聽失敗時仍由輕量游標輪詢補底
        });
      } catch {
        this.fsWatcher = null;
      }
    }

    this.pollTimer = setInterval(() => {
      this.checkForChanges();
    }, this.pollIntervalMs);

    this.startTelemetryWatching();
  }

  private stopWatching(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.fsWatcher) {
      this.fsWatcher.close();
      this.fsWatcher = null;
    }
    this.stopTelemetryWatching();
  }

  /**
   * 開始背景匯入 WorkBee 遙測。資料目錄只解析、不建立；不存在時仍保留輪詢，
   * 讓外接碟較晚掛載時能自動接上，但每次嘗試都只是安靜跳過。
   */
  private startTelemetryWatching(): void {
    this.telemetryDir =
      this.configuredTelemetryDataDir ?? resolveWorkbeeDataDir(this.resolveEnv());
    this.ensureTelemetryWatcher();
    this.telemetryTimer = setInterval(() => {
      this.ensureTelemetryWatcher();
      this.ingestTelemetryNow();
    }, this.telemetryPollIntervalMs);
    this.ingestTelemetryNow();
  }

  private stopTelemetryWatching(): void {
    if (this.telemetryDebounceTimer) {
      clearTimeout(this.telemetryDebounceTimer);
      this.telemetryDebounceTimer = null;
    }
    if (this.telemetryTimer) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    if (this.telemetryWatcher) {
      this.telemetryWatcher.close();
      this.telemetryWatcher = null;
    }
    this.telemetryDir = null;
  }

  /** fs.watch 只是加速：目錄還不存在時不安裝，掛載後由輪詢補上。 */
  private ensureTelemetryWatcher(): void {
    const dir = this.telemetryDir;
    if (dir === null) return;
    const present = existsSync(dir);
    if (this.telemetryWatcher !== null) {
      if (present) return;
      this.telemetryWatcher.close();
      this.telemetryWatcher = null;
      return;
    }
    if (!present) return;
    try {
      const watcher = watch(dir, (_eventType, filename) => {
        if (filename && !filename.toString().startsWith(TELEMETRY_FILE)) return;
        this.scheduleTelemetryIngest();
      });
      watcher.on("error", () => {
        // 外接碟中途退出時關掉監聽，下一輪輪詢會重新嘗試
        this.telemetryWatcher?.close();
        this.telemetryWatcher = null;
      });
      this.telemetryWatcher = watcher;
    } catch {
      this.telemetryWatcher = null;
    }
  }

  private scheduleTelemetryIngest(): void {
    if (this.telemetryDebounceTimer) return;
    this.telemetryDebounceTimer = setTimeout(() => {
      this.telemetryDebounceTimer = null;
      this.ingestTelemetryNow();
    }, this.debounceMs);
  }

  /** 增量匯入一次；沒有新資料列時完全不推播。 */
  private ingestTelemetryNow(): void {
    const dir = this.telemetryDir;
    if (dir === null || this.clients.size === 0) return;

    let db: Database;
    try {
      db = this.getDb();
    } catch {
      return;
    }

    let inserted: number;
    try {
      inserted = ingestTelemetry({ db, env: this.resolveEnv(), dataDir: dir }).inserted;
    } catch {
      // 目錄或檔案在讀取期間消失（外接碟退出）時視同這一輪沒有資料
      return;
    }
    if (inserted <= 0) return;

    this.checkForChanges(new Set<DirtyScope>(["telemetry"]), null);
  }

  private scheduleCheck(): void {
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.checkForChanges();
    }, this.debounceMs);
  }

  private seedWatermarks(): void {
    try {
      const db = this.getDb();
      this.lastWatermark = this.readWatermark(db);
      this.lastSequenceByProject.clear();
      const rows = db
        .query<{ project_id: string; max_seq: number }, []>(
          "SELECT project_id, MAX(sequence) AS max_seq FROM events GROUP BY project_id",
        )
        .all();
      for (const row of rows) {
        this.lastSequenceByProject.set(row.project_id, row.max_seq);
      }
    } catch {
      this.lastWatermark = null;
    }
  }

  private readWatermark(db: Database): SnapshotWatermark {
    const events = db
      .query<{ cnt: number; max_at: string | null }, []>(
        "SELECT COUNT(*) AS cnt, MAX(created_at) AS max_at FROM events",
      )
      .get();
    const works = db
      .query<{ cnt: number; max_at: string | null; sum_ver: number | null }, []>(
        "SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_at, SUM(version) AS sum_ver FROM work_items",
      )
      .get();
    // verify_run 只寫 evidence、不寫 events，必須有自己的浮水印。
    const evidence = db
      .query<{ cnt: number; max_at: string | null }, []>(
        "SELECT COUNT(*) AS cnt, MAX(created_at) AS max_at FROM evidence",
      )
      .get();
    const knowledge = db
      .query<{ cnt: number; max_at: string | null; sum_ver: number | null }, []>(
        "SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_at, SUM(version) AS sum_ver FROM knowledge_entries",
      )
      .get();
    const signals = db
      .query<{ cnt: number; max_at: string | null }, []>(
        "SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_at FROM signals",
      )
      .get();
    const projects = db
      .query<{ cnt: number; max_at: string | null }, []>(
        "SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_at FROM projects",
      )
      .get();
    // CLI 的 smilework telemetry ingest 只寫 run_telemetry、不寫 events，必須有自己的浮水印。
    const runTelemetry = db
      .query<{ cnt: number; max_at: string | null }, []>(
        "SELECT COUNT(*) AS cnt, MAX(ingested_at) AS max_at FROM run_telemetry",
      )
      .get();

    return {
      eventsCount: events?.cnt ?? 0,
      eventsMaxCreatedAt: events?.max_at ?? "",
      workStamp: `${works?.cnt ?? 0}:${works?.sum_ver ?? 0}:${works?.max_at ?? ""}`,
      evidenceStamp: `${evidence?.cnt ?? 0}:${evidence?.max_at ?? ""}`,
      knowledgeStamp: `${knowledge?.cnt ?? 0}:${knowledge?.sum_ver ?? 0}:${knowledge?.max_at ?? ""}`,
      signalsStamp: `${signals?.cnt ?? 0}:${signals?.max_at ?? ""}`,
      projectsStamp: `${projects?.cnt ?? 0}:${projects?.max_at ?? ""}`,
      runTelemetryStamp: `${runTelemetry?.cnt ?? 0}:${runTelemetry?.max_at ?? ""}`,
    };
  }

  private checkForChanges(forcedScopes?: Set<DirtyScope>, hintedProjectId?: string | null): void {
    if (this.clients.size === 0) return;

    let db: Database;
    try {
      db = this.getDb();
    } catch {
      return;
    }

    const current = this.readWatermark(db);
    const prev = this.lastWatermark;
    this.lastWatermark = current;

    const dirty = new Set<DirtyScope>(forcedScopes ?? []);
    if (prev) {
      if (current.projectsStamp !== prev.projectsStamp) dirty.add("projects");
      if (current.workStamp !== prev.workStamp) dirty.add("work");
      if (current.evidenceStamp !== prev.evidenceStamp) dirty.add("work");
      if (current.knowledgeStamp !== prev.knowledgeStamp) dirty.add("knowledge");
      if (current.signalsStamp !== prev.signalsStamp) dirty.add("signals");
      if (current.runTelemetryStamp !== prev.runTelemetryStamp) dirty.add("telemetry");
    }

    const newEventsByProject = new Map<string, EventFeedItem[]>();
    if (!prev || current.eventsCount !== prev.eventsCount || current.eventsMaxCreatedAt !== prev.eventsMaxCreatedAt) {
      const projectMaxes = db
        .query<{ project_id: string; max_seq: number }, []>(
          "SELECT project_id, MAX(sequence) AS max_seq FROM events GROUP BY project_id",
        )
        .all();

      for (const row of projectMaxes) {
        const prevSeq = this.lastSequenceByProject.get(row.project_id) ?? 0;
        if (row.max_seq <= prevSeq) continue;

        // 一次增量可能遠超過 LIMIT 100 筆：分批讀到排空，而且游標只推進到真正送出去的那一筆，
        // 否則中間的事件會被永久跳過。
        const collected: EventFeedItem[] = [];
        let cursor = prevSeq;
        for (let batch = 0; batch < MAX_EVENT_BATCHES; batch += 1) {
          const rows = db
            .query<EventRow, [string, number, number]>(
              `SELECT event_id, project_id, sequence, kind, actor, actor_model, work_id,
                      from_status, to_status, resolution, summary, details, created_at
               FROM events
               WHERE project_id = ? AND sequence > ?
               ORDER BY sequence ASC
               LIMIT ?`,
            )
            .all(row.project_id, cursor, EVENT_BATCH_LIMIT);
          if (rows.length === 0) break;
          collected.push(...rows.map(mapEventRow));
          cursor = rows[rows.length - 1]!.sequence;
          if (rows.length < EVENT_BATCH_LIMIT) break;
        }

        if (collected.length > 0) {
          newEventsByProject.set(row.project_id, collected);
          dirty.add("work");
        }
        this.lastSequenceByProject.set(row.project_id, cursor);
      }
    }

    const agentsMayHaveChanged = dirty.has("work") || dirty.has("projects");
    if (agentsMayHaveChanged || this.liveAgentsStale()) {
      this.broadcastAgents(db);
    }

    if (dirty.size === 0 && newEventsByProject.size === 0) return;

    const now = new Date().toISOString();
    const dirtyList = [...dirty];

    for (const [projectId, events] of newEventsByProject) {
      const payload = {
        type: "events" as const,
        projectId,
        events,
        timestamp: now,
      };
      for (const ws of this.clients) {
        if (!ws.data.projectId || ws.data.projectId === projectId) {
          this.safeSend(ws, payload);
        }
      }
    }

    if (dirtyList.length > 0) {
      const affectedProjectIds = new Set<string>(newEventsByProject.keys());
      if (hintedProjectId) affectedProjectIds.add(hintedProjectId);

      const payload = {
        type: "dirty" as const,
        scopes: dirtyList,
        projectIds: [...affectedProjectIds],
        timestamp: now,
      };
      for (const ws of this.clients) {
        this.safeSend(ws, payload);
      }
    }
  }

  private liveAgentsStale(): boolean {
    if (this.liveAgents === null) return true;
    const { expiresAt } = this.liveAgents;
    // 剛好滿 30 分鐘仍算活躍，超過才離開視窗。
    return expiresAt !== null && this.now() > expiresAt;
  }

  /** 重建快照並記下簽章，回傳內容是否和上次推播的不同。 */
  private refreshAgents(db: Database): { snapshot: LiveAgentsSnapshot; changed: boolean } {
    const snapshot = buildLiveAgents(db, this.now());
    const signature = JSON.stringify(snapshot.agents);
    const changed = this.liveAgents?.signature !== signature;
    this.liveAgents = { signature, expiresAt: nextExpiryMs(snapshot) };
    return { snapshot, changed };
  }

  private sendInitialAgents(ws: ServerWebSocket<WsClientData>): void {
    try {
      const { snapshot, changed } = this.refreshAgents(this.getDb());
      const payload = { type: "agents" as const, snapshot };
      if (changed) {
        for (const client of this.clients) this.safeSend(client, payload);
      } else {
        this.safeSend(ws, payload);
      }
    } catch {
      // 資料庫暫時無法讀取時，由後續輪詢補送快照
      this.liveAgents = null;
    }
  }

  /** 代理快照跨專案，不受客戶端目前訂閱的專案限制。 */
  private broadcastAgents(db: Database): void {
    const { snapshot, changed } = this.refreshAgents(db);
    if (!changed) return;
    for (const ws of this.clients) {
      this.safeSend(ws, { type: "agents" as const, snapshot });
    }
  }

  private safeSend(ws: ServerWebSocket<WsClientData>, payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      this.removeClient(ws);
    }
  }
}
