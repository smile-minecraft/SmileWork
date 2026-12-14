import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../src/db/open.ts";
import { registerProject } from "../../../src/project/registry.ts";
import { createWork } from "../../../src/work/crud.ts";
import { createWebAppServer, type RunningWebAppServer } from "../server/app.ts";
import { RealtimeHub, type WsClientData } from "../server/watcher.ts";

interface WsMsg {
  type: string;
  projectId?: string;
  events?: Array<{ sequence?: number; summary: string | null; actor: string }>;
  scopes?: string[];
}

function waitFor<T>(
  predicate: () => T | null | undefined,
  timeoutMs = 3000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const value = predicate();
      if (value) {
        clearInterval(timer);
        resolve(value);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out after ${timeoutMs}ms`));
      }
    }, 25);
  });
}

describe("SmileWork Web UI WebSocket 即時推播與斷線清理", () => {
  let homeDir: string;
  let projectDir: string;
  let app: RunningWebAppServer;
  const projectId = "proj-ws-realtime";

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "smilework-ui-ws-"));
    projectDir = join(homeDir, "live-project");
    mkdirSync(projectDir, { recursive: true });

    app = createWebAppServer({
      port: 0,
      env: { ...process.env, SMILEWORK_HOME: homeDir },
      pollIntervalMs: 120,
      debounceMs: 40,
    });

    registerProject(app.db(), {
      projectId,
      rootPath: projectDir,
      worktreePath: projectDir,
      commonDir: `path:${projectDir}`,
    });
  });

  afterEach(() => {
    app.close();
    rmSync(homeDir, { recursive: true, force: true });
  });

  test("外部代理寫入 SQLite 時透過 WebSocket 即時推播，且斷線後停止監聽", async () => {
    expect(app.realtime.clientCount).toBe(0);
    expect(app.realtime.isWatching).toBe(false);

    const received: WsMsg[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws?projectId=${projectId}`);
    ws.onmessage = (event) => {
      received.push(JSON.parse(String(event.data)) as WsMsg);
    };

    await waitFor(() => received.find((m) => m.type === "connected"));
    expect(app.realtime.clientCount).toBe(1);
    expect(app.realtime.isWatching).toBe(true);

    // 模擬另一個獨立 Agent 行程直接透過 SQLite 連線寫入工作
    const externalDb = openDatabase({ home: homeDir });
    try {
      createWork(
        externalDb,
        {
          projectId,
          rootPath: projectDir,
          worktreePath: projectDir,
          commonDir: `path:${projectDir}`,
        },
        { name: "claude-code", model: "claude-opus-5-5", declared: true },
        {
          kind: "task",
          title: "外部代理剛建立的新任務",
          nonGoals: [],
          contextRefs: [],
          scopePaths: [],
          acceptance: [],
          dependsOn: [],
          priority: "normal",
          risk: "low",
          labels: [],
        },
      );
    } finally {
      externalDb.close();
    }

    const eventMsg = await waitFor(() =>
      received.find((m) => m.type === "events" && m.projectId === projectId),
    );
    expect(eventMsg.events?.[0]?.actor).toBe("claude-code");
    expect(eventMsg.events?.[0]?.summary).toContain("外部代理剛建立的新任務");

    const dirtyMsg = await waitFor(() =>
      received.find((m) => m.type === "dirty" && m.scopes?.includes("work")),
    );
    expect(dirtyMsg.scopes).toContain("work");

    // 客戶端斷線後必須立即釋放訂閱與停止監聽（驗證無斷線殘留）
    ws.close();
    await waitFor(() => (app.realtime.clientCount === 0 ? true : null));
    expect(app.realtime.isWatching).toBe(false);
  });
});

describe("RealtimeHub 外部遙測與事件游標", () => {
  const projectId = "proj-hub-stream";
  const NOW = Date.parse("2026-11-29T12:00:00.000Z");

  let root: string;
  let homeDir: string;
  let projectDir: string;
  let workbeeDir: string;
  let db: Database;
  let hub: RealtimeHub;
  let sent: WsMsg[];

  function connect(): void {
    const ws = {
      data: { id: "hub-test-client", projectId },
      send(payload: string) {
        sent.push(JSON.parse(payload) as WsMsg);
      },
    } as unknown as ServerWebSocket<WsClientData>;
    hub.addClient(ws);
    sent.length = 0;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "smilework-ui-hub-"));
    homeDir = join(root, "home");
    projectDir = join(root, "project");
    workbeeDir = join(root, "workbee-data");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(workbeeDir, { recursive: true });
    sent = [];

    db = openDatabase({ home: homeDir });
    registerProject(db, {
      projectId,
      rootPath: projectDir,
      worktreePath: projectDir,
      commonDir: `path:${projectDir}`,
    });

    // 直接用 RealtimeHub（不經 Bun.serve），才能在沒有網路埠的環境驗證推播邏輯。
    hub = new RealtimeHub({
      db: () => db,
      watchDir: homeDir,
      env: { ...process.env, SMILEWORK_HOME: homeDir, WORKBEE_DATA_DIR: workbeeDir },
      now: () => NOW,
      telemetryDataDir: workbeeDir,
      pollIntervalMs: 60_000,
      debounceMs: 5,
    });
  });

  afterEach(() => {
    hub.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("外部 CLI 只寫 run_telemetry 也要廣播 telemetry 更新", () => {
    connect();

    // 模擬 smilework telemetry ingest：只寫 run_telemetry，不寫 events 表。
    db.query(
      `INSERT INTO run_telemetry (
         run_id, session_id, project_id, harness, model,
         started_at, ended_at, duration_ms, stop_reason, ingested_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "run-external-1",
      "session-external-1",
      projectId,
      "codex",
      "gpt-5",
      "2026-11-29T11:00:00.000Z",
      "2026-11-29T11:05:00.000Z",
      300_000,
      "completed",
      "2026-11-29T11:06:00.000Z",
    );

    hub.notifyMutation([]);

    const dirty = sent.find((m) => m.type === "dirty" && m.scopes?.includes("telemetry"));
    expect(dirty).toBeDefined();
  });

  test("單次增量超過 LIMIT 100 筆事件時分批讀完，不跳漏中間事件", () => {
    connect();

    const insert = db.query(
      `INSERT INTO events (event_id, project_id, sequence, kind, actor, summary, created_at)
       VALUES (?, ?, ?, 'created', 'codex', ?, ?)`,
    );
    for (let sequence = 1; sequence <= 250; sequence += 1) {
      insert.run(
        `evt-${sequence}`,
        projectId,
        sequence,
        `事件 ${sequence}`,
        `2026-11-29T11:00:${String(sequence % 60).padStart(2, "0")}.000Z`,
      );
    }

    hub.notifyMutation([]);

    const delivered = sent
      .filter((m) => m.type === "events" && m.projectId === projectId)
      .flatMap((m) => m.events ?? []);

    expect(delivered.length).toBe(250);
    expect(delivered.map((event) => event.sequence)).toEqual(
      Array.from({ length: 250 }, (_, index) => index + 1),
    );
  });
});
