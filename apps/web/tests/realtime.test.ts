import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../src/db/open.ts";
import { registerProject } from "../../../src/project/registry.ts";
import { createWork } from "../../../src/work/crud.ts";
import { createWebAppServer, type RunningWebAppServer } from "../server/app.ts";

interface WsMsg {
  type: string;
  projectId?: string;
  events?: Array<{ summary: string | null; actor: string }>;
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
