import { existsSync, watch, type FSWatcher } from "node:fs";
import type { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
import { parseStoredObject } from "../../../src/shared/stored-json.ts";
import { buildLiveAgents, nextExpiryMs, type LiveAgentsSnapshot } from "./agents.ts";

export type DirtyScope = "projects" | "work" | "knowledge" | "signals";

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
}

/**
 * 監聽 SmileWork SQLite WAL 變更並透過原生 Bun WebSocket 推播事件與髒區通知。
 * 只有在有 WebSocket 連線時才會啟動 fs.watch 與輕量游標檢查，所有客戶端斷線即自動停止。
 */
export class RealtimeHub {
  private readonly getDb: () => Database;
  private readonly watchDir: string;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly clients = new Set<ServerWebSocket<WsClientData>>();

  private fsWatcher: FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastWatermark: SnapshotWatermark | null = null;
  private lastSequenceByProject = new Map<string, number>();
  private liveAgents: { signature: string; expiresAt: number | null } | null = null;

  constructor(options: RealtimeHubOptions) {
    this.getDb = options.db;
    this.watchDir = options.watchDir;
    this.now = options.now;
    this.pollIntervalMs = options.pollIntervalMs ?? 800;
    this.debounceMs = options.debounceMs ?? 120;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  get isWatching(): boolean {
    return this.pollTimer !== null || this.fsWatcher !== null;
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

    return {
      eventsCount: events?.cnt ?? 0,
      eventsMaxCreatedAt: events?.max_at ?? "",
      workStamp: `${works?.cnt ?? 0}:${works?.sum_ver ?? 0}:${works?.max_at ?? ""}`,
      evidenceStamp: `${evidence?.cnt ?? 0}:${evidence?.max_at ?? ""}`,
      knowledgeStamp: `${knowledge?.cnt ?? 0}:${knowledge?.sum_ver ?? 0}:${knowledge?.max_at ?? ""}`,
      signalsStamp: `${signals?.cnt ?? 0}:${signals?.max_at ?? ""}`,
      projectsStamp: `${projects?.cnt ?? 0}:${projects?.max_at ?? ""}`,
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
        if (row.max_seq > prevSeq) {
          const rows = db
            .query<EventRow, [string, number]>(
              `SELECT event_id, project_id, sequence, kind, actor, actor_model, work_id,
                      from_status, to_status, resolution, summary, details, created_at
               FROM events
               WHERE project_id = ? AND sequence > ?
               ORDER BY sequence ASC
               LIMIT 100`,
            )
            .all(row.project_id, prevSeq);
          if (rows.length > 0) {
            const mapped = rows.map(mapEventRow);
            newEventsByProject.set(row.project_id, mapped);
            dirty.add("work");
          }
          this.lastSequenceByProject.set(row.project_id, row.max_seq);
        }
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
