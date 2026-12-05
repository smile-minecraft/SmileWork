import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerProject } from "../../../src/project/registry.ts";
import { createWork } from "../../../src/work/crud.ts";
import type { LiveAgentsSnapshot } from "../server/agents.ts";
import { createWebAppServer, type RunningWebAppServer } from "../server/app.ts";

const MINUTE = 60_000;
const NOW = Date.parse("2026-11-29T12:00:00.000Z");

interface AgentsMessage {
  type: string;
  snapshot?: LiveAgentsSnapshot;
  scopes?: string[];
}

function ago(minutes: number): string {
  return new Date(NOW - minutes * MINUTE).toISOString();
}

async function waitFor<T>(predicate: () => T | null | undefined, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out after ${timeoutMs}ms`);
    await Bun.sleep(20);
  }
}

describe("跨專案代理即時狀態", () => {
  let homeDir: string;
  let workbeeDir: string;
  let app: RunningWebAppServer;
  let clock: number;
  let sequence: number;
  const sockets: WebSocket[] = [];

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "smilework-ui-agents-"));
    workbeeDir = join(homeDir, "workbee-data");
    mkdirSync(workbeeDir, { recursive: true });
    // Studio 的 hub 以 SMILEWORK_HOME/config.jsonc 解析 WorkBee 資料目錄；
    // 測試寫入設定檔，確保永遠不會碰到使用者真實的外接碟。
    writeFileSync(
      join(homeDir, "config.jsonc"),
      `${JSON.stringify({ workbeeDataDir: workbeeDir }, null, 2)}\n`,
      "utf8",
    );
    clock = NOW;
    sequence = 0;
    app = createWebAppServer({
      port: 0,
      env: { ...process.env, SMILEWORK_HOME: homeDir },
      pollIntervalMs: 60,
      debounceMs: 20,
      now: () => clock,
    });
    addProject("proj-a", "alpha");
    addProject("proj-b", "beta");
  });

  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.close();
    app.close();
    rmSync(homeDir, { recursive: true, force: true });
  });

  function addProject(projectId: string, folder: string) {
    const rootPath = join(homeDir, folder);
    mkdirSync(rootPath, { recursive: true });
    registerProject(app.db(), {
      projectId,
      rootPath,
      worktreePath: rootPath,
      commonDir: `path:${rootPath}`,
    });
  }

  function addWork(
    workId: string,
    projectId: string,
    fields: {
      owner?: string;
      updatedBy?: string;
      model?: string;
      updatedAt?: string;
      status?: string;
      workerSessionId?: string | null;
      worktreePath?: string | null;
      leaseExpiresAt?: string | null;
    } = {},
  ) {
    const updatedAt = fields.updatedAt ?? ago(600);
    const actor = fields.updatedBy ?? "opencode";
    app.db()
      .query(
        `INSERT INTO work_items (
           work_id, project_id, kind, title, status, owner, priority, risk, version,
           created_at, updated_at, created_by, updated_by, updated_by_model,
           worker_session_id, worktree_path, lease_expires_at
         ) VALUES (?, ?, 'task', ?, ?, ?, 'normal', 'low', 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        workId,
        projectId,
        `標題 ${workId}`,
        fields.status ?? "in_progress",
        fields.owner ?? actor,
        updatedAt,
        updatedAt,
        actor,
        actor,
        fields.model ?? null,
        fields.workerSessionId ?? null,
        fields.worktreePath ?? null,
        fields.leaseExpiresAt ?? null,
      );
  }

  function addEvent(
    workId: string | null,
    projectId: string,
    actor: string,
    createdAt: string,
    summary: string,
    model: string | null = null,
  ) {
    sequence += 1;
    app.db()
      .query(
        `INSERT INTO events (event_id, project_id, sequence, kind, actor, actor_model, work_id, summary, created_at)
         VALUES (?, ?, ?, 'note', ?, ?, ?, ?, ?)`,
      )
      .run(`ev-${sequence}`, projectId, sequence, actor, model, workId, summary, createdAt);
  }

  function addEvidence(
    workId: string,
    projectId: string,
    actor: string,
    createdAt: string,
    summary: string,
  ) {
    app.db()
      .query(
        `INSERT INTO evidence (evidence_id, project_id, work_id, kind, actor, summary, command, server_issued, created_at)
         VALUES (?, ?, ?, 'command', ?, ?, 'bun test', 1, ?)`,
      )
      .run(`evidence-${workId}-${actor}`, projectId, workId, actor, summary, createdAt);
  }

  async function readLive(): Promise<LiveAgentsSnapshot> {
    const res = await fetch(`${app.url}/api/agents/live`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; data: LiveAgentsSnapshot };
    expect(json.ok).toBe(true);
    return json.data;
  }

  function connect(projectId?: string): AgentsMessage[] {
    const received: AgentsMessage[] = [];
    const query = projectId ? `?projectId=${projectId}` : "";
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws${query}`);
    ws.onmessage = (event) => received.push(JSON.parse(String(event.data)) as AgentsMessage);
    sockets.push(ws);
    return received;
  }

  function latestSnapshot(received: AgentsMessage[]): LiveAgentsSnapshot | null {
    return received.filter((m) => m.type === "agents").at(-1)?.snapshot ?? null;
  }

  test("合併工作、事件與證據三種來源，跨專案列出同一代理的所有任務", async () => {
    addWork("w-a1", "proj-a", {
      updatedBy: "claude-code",
      model: "claude-opus-5-5",
      updatedAt: ago(12),
    });
    addWork("w-b1", "proj-b", { owner: "opencode", status: "review" });
    addEvent("w-b1", "proj-b", "claude-code", ago(3), "補上交接說明");
    addWork("w-b2", "proj-b", { owner: "opencode" });
    addEvidence("w-b2", "proj-b", "agy-1", ago(1), "verify_run bun test：通過");

    const live = await readLive();
    expect(live.windowMinutes).toBe(30);
    expect(live.generatedAt).toBe(new Date(NOW).toISOString());
    expect(live.agents.map((a) => a.actor)).toEqual(["agy-1", "claude-code"]);

    const claude = live.agents[1]!;
    expect(claude.model).toBe("claude-opus-5-5");
    expect(claude.lastActivityAt).toBe(ago(3));
    expect(claude.tasks).toEqual([
      {
        projectId: "proj-b",
        projectName: "beta",
        projectPath: expect.stringContaining("beta"),
        workId: "w-b1",
        title: "標題 w-b1",
        status: "review",
        lastActivityAt: ago(3),
        lastSummary: "補上交接說明",
        workerSessionId: null,
        worktreePath: null,
        leaseExpiresAt: null,
      },
      {
        projectId: "proj-a",
        projectName: "alpha",
        projectPath: expect.stringContaining("alpha"),
        workId: "w-a1",
        title: "標題 w-a1",
        status: "in_progress",
        lastActivityAt: ago(12),
        lastSummary: null,
        workerSessionId: null,
        worktreePath: null,
        leaseExpiresAt: null,
      },
    ]);
    expect(live.agents[0]!.tasks[0]!.lastSummary).toBe("verify_run bun test：通過");
  });

  test("歸屬看異動者而不是 owner，同一任務可同時有多個代理", async () => {
    addWork("w-1", "proj-a", { owner: "opencode", updatedBy: "claude-code", updatedAt: ago(5) });
    addEvent("w-1", "proj-a", "agy-1", ago(2), "審查結論");

    const live = await readLive();
    expect(live.agents.map((a) => [a.actor, a.tasks.map((t) => t.workId)])).toEqual([
      ["agy-1", ["w-1"]],
      ["claude-code", ["w-1"]],
    ]);
  });

  test("同一任務有多筆異動時只留一項，採最新時間與最新摘要", async () => {
    addWork("w-1", "proj-a", { updatedBy: "opencode", updatedAt: ago(2) });
    addEvent("w-1", "proj-a", "opencode", ago(20), "較舊的摘要");
    addEvent("w-1", "proj-a", "opencode", ago(8), "較新的摘要");

    const live = await readLive();
    expect(live.agents).toHaveLength(1);
    expect(live.agents[0]!.tasks).toHaveLength(1);
    expect(live.agents[0]!.tasks[0]!.lastActivityAt).toBe(ago(2));
    expect(live.agents[0]!.tasks[0]!.lastSummary).toBe("較新的摘要");
  });

  test("30 分鐘邊界：三種來源剛好 30 分鐘都算活躍，超過 1 毫秒就不算", async () => {
    const inside = ago(30);
    const outside = new Date(NOW - 30 * MINUTE - 1).toISOString();
    addWork("w-in", "proj-a", { updatedBy: "work-in", updatedAt: inside });
    addWork("w-out", "proj-a", { updatedBy: "work-out", updatedAt: outside });
    addEvent("w-in", "proj-a", "event-in", inside, "邊界內");
    addEvent("w-out", "proj-a", "event-out", outside, "邊界外");
    addEvidence("w-in", "proj-a", "evidence-in", inside, "邊界內");
    addEvidence("w-out", "proj-a", "evidence-out", outside, "邊界外");

    const live = await readLive();
    expect(live.agents.map((a) => a.actor).sort()).toEqual(["event-in", "evidence-in", "work-in"]);
  });

  test("排除空白與 unknown 異動者、沒有工作的事件；unknown 模型不顯示", async () => {
    addWork("w-1", "proj-a", { updatedBy: "unknown", updatedAt: ago(1) });
    addEvent("w-1", "proj-a", "", ago(1), "空白");
    addEvent("w-1", "proj-a", "  ", ago(1), "只有空格");
    addEvent("w-1", "proj-a", "Unknown", ago(1), "大小寫不同");
    addEvent(null, "proj-a", "codex", ago(1), "沒有關聯工作");
    addEvent("w-missing", "proj-a", "codex", ago(1), "工作不存在");
    addEvent("w-1", "proj-a", "opencode", ago(1), "有效", "unknown");

    const live = await readLive();
    expect(live.agents.map((a) => a.actor)).toEqual(["opencode"]);
    expect(live.agents[0]!.model).toBeNull();
  });

  test("沒有活躍代理時回傳空清單", async () => {
    addWork("w-old", "proj-a", { updatedAt: ago(45) });
    expect((await readLive()).agents).toEqual([]);
  });

  test("同一代理的多路併發工蜂各自回傳 workerSessionId、worktreePath 與 leaseExpiresAt", async () => {
    addWork("w-swarm-1", "proj-a", {
      updatedBy: "opencode",
      updatedAt: ago(2),
      workerSessionId: "ses-worker-a",
      worktreePath: join(homeDir, "alpha"),
      leaseExpiresAt: "2026-11-29T12:25:00.000Z",
    });
    addWork("w-swarm-2", "proj-b", {
      updatedBy: "opencode",
      updatedAt: ago(1),
      workerSessionId: "ses-worker-b",
      worktreePath: join(homeDir, "beta"),
      leaseExpiresAt: "2026-11-29T12:05:00.000Z",
    });

    const live = await readLive();
    expect(live.agents).toHaveLength(1);
    const agent = live.agents[0]!;
    expect(agent.actor).toBe("opencode");
    expect(agent.tasks.map((task) => task.workId)).toEqual(["w-swarm-2", "w-swarm-1"]);
    expect(
      agent.tasks.map((task) => [
        task.workId,
        task.workerSessionId,
        task.worktreePath,
        task.leaseExpiresAt,
      ]),
    ).toEqual([
      ["w-swarm-2", "ses-worker-b", join(homeDir, "beta"), "2026-11-29T12:05:00.000Z"],
      ["w-swarm-1", "ses-worker-a", join(homeDir, "alpha"), "2026-11-29T12:25:00.000Z"],
    ]);
    // 30 分鐘活躍視窗仍然只依 lastActivityAt 計算，不受租約到期時間影響。
    expect(live.windowMinutes).toBe(30);
    expect(agent.tasks[1]!.lastActivityAt).toBe(ago(2));
  });

  test("訂閱 A 專案的客戶端會收到 B 專案的代理快照", async () => {
    clock = Date.now();
    const received = connect("proj-a");
    const initial = await waitFor(() => latestSnapshot(received));
    expect(initial.agents).toEqual([]);

    createWork(
      app.db(),
      {
        projectId: "proj-b",
        rootPath: join(homeDir, "beta"),
        worktreePath: join(homeDir, "beta"),
        commonDir: `path:${join(homeDir, "beta")}`,
      },
      { name: "codex", model: "gpt", declared: true },
      {
        kind: "task",
        title: "B 專案的新任務",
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

    clock = Date.now();
    const pushed = await waitFor(() => {
      const snap = latestSnapshot(received);
      return snap && snap.agents.length > 0 ? snap : null;
    });
    expect(pushed.agents[0]!.actor).toBe("codex");
    expect(pushed.agents[0]!.tasks[0]!).toMatchObject({
      projectId: "proj-b",
      projectName: "beta",
      title: "B 專案的新任務",
      status: "open",
    });
  });

  test("只新增證據、沒有事件時也會推播，並把工作標成需要重新整理", async () => {
    addWork("w-1", "proj-b");
    const received = connect("proj-a");
    await waitFor(() => latestSnapshot(received));

    addEvidence("w-1", "proj-b", "opencode", ago(0), "verify_run bun typecheck：通過");

    const pushed = await waitFor(() => {
      const snap = latestSnapshot(received);
      return snap && snap.agents.length > 0 ? snap : null;
    });
    expect(pushed.agents[0]!.tasks[0]!.lastSummary).toBe("verify_run bun typecheck：通過");
    const dirty = await waitFor(() => received.find((m) => m.type === "dirty"));
    expect(dirty.scopes).toContain("work");
  });

  test("資料庫沒有變動，視窗到期時也會推播代理離線", async () => {
    addWork("w-1", "proj-a");
    addEvent("w-1", "proj-a", "opencode", ago(29), "快到期");
    const received = connect();
    const initial = await waitFor(() => latestSnapshot(received));
    expect(initial.agents.map((a) => a.actor)).toEqual(["opencode"]);

    clock = NOW + 1 * MINUTE + 1;
    const expired = await waitFor(() => {
      const snap = latestSnapshot(received);
      return snap && snap.agents.length === 0 ? snap : null;
    });
    expect(expired.agents).toEqual([]);
  });

  test("資料有變動但代理狀態不變時，不重複推播快照", async () => {
    addWork("w-1", "proj-a");
    addEvent("w-1", "proj-a", "opencode", ago(5), "進行中");
    const received = connect();
    await waitFor(() => latestSnapshot(received));

    addEvent("w-1", "proj-a", "unknown", ago(0), "未宣告身分的異動");
    await waitFor(() => received.find((m) => m.type === "dirty"));
    await Bun.sleep(150);
    expect(received.filter((m) => m.type === "agents")).toHaveLength(1);
  });

  test("後來才連上的客戶端也會立刻拿到目前快照", async () => {
    addWork("w-1", "proj-a");
    addEvent("w-1", "proj-a", "opencode", ago(5), "進行中");
    const first = connect();
    await waitFor(() => latestSnapshot(first));
    const second = connect("proj-b");
    const snap = await waitFor(() => latestSnapshot(second));
    expect(snap.agents.map((a) => a.actor)).toEqual(["opencode"]);
  });

  test("透過 API 更新工作後，快照帶著最新狀態", async () => {
    addWork("w-1", "proj-a", { owner: "opencode", status: "open" });
    clock = Date.now();
    const received = connect("proj-b");
    await waitFor(() => latestSnapshot(received));
    const res = await fetch(`${app.url}/api/projects/proj-a/works/w-1`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-smilework-actor": "agy-2" },
      body: JSON.stringify({ expectedVersion: 1, status: "in_progress" }),
    });
    expect(res.status).toBe(200);
    clock = Date.now();
    const snap = await waitFor(() => {
      const current = latestSnapshot(received);
      return current && current.agents.length > 0 ? current : null;
    });
    expect(snap.agents[0]!.actor).toBe("agy-2");
    expect(snap.agents[0]!.tasks[0]!.status).toBe("in_progress");
  });

  function telemetryLine(runId: string, workId: string | null, endedAt: string): string {
    return JSON.stringify({
      runId,
      sessionId: "wb-session-1",
      projectId: "proj-a",
      workId,
      harness: "workbee",
      model: "test-model",
      profile: "editor",
      startedAt: endedAt,
      endedAt,
      durationMs: 60_000,
      stopReason: "completed",
      steps: 4,
      maxSteps: 16,
      inputTokens: 1000,
      cacheReadTokens: 250,
    });
  }

  test("背景增量匯入 telemetry.jsonl 並透過 WebSocket 推播 telemetry 髒區", async () => {
    addWork("w-tel", "proj-a", { owner: "opencode", status: "in_progress" });
    const received = connect("proj-a");
    await waitFor(() => latestSnapshot(received));

    const telemetryPath = join(workbeeDir, "telemetry.jsonl");
    const endedAt = new Date(Date.now() - MINUTE).toISOString();
    writeFileSync(telemetryPath, `${telemetryLine("run-1", "w-tel", endedAt)}\n`, "utf8");

    const dirty = await waitFor(() =>
      received.find((message) => message.type === "dirty" && message.scopes?.includes("telemetry")),
    );
    expect(dirty.scopes).toContain("telemetry");
    expect(
      app
        .db()
        .query<{ run_id: string; work_id: string }, []>(
          "SELECT run_id, work_id FROM run_telemetry ORDER BY run_id",
        )
        .all(),
    ).toEqual([{ run_id: "run-1", work_id: "w-tel" }]);

    // 追加新的一行後只補匯入新資料，不會重複推同一批。
    appendFileSync(telemetryPath, `${telemetryLine("run-2", "w-tel", endedAt)}\n`, "utf8");
    await waitFor(
      () =>
        app
          .db()
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM run_telemetry")
          .get()?.count === 2,
    );

    // 沒有新資料列時不該再推播，避免前端無意義重抓。
    await Bun.sleep(200);
    expect(received.filter((message) => message.type === "dirty")).toHaveLength(2);
  });

  test("外接碟未掛載時安靜跳過遙測匯入，且不建立資料目錄", async () => {
    const unmountedHome = join(homeDir, "unmounted-home");
    const missingDir = join(homeDir, "unmounted-workbee");
    mkdirSync(unmountedHome, { recursive: true });
    writeFileSync(
      join(unmountedHome, "config.jsonc"),
      `${JSON.stringify({ workbeeDataDir: missingDir }, null, 2)}\n`,
      "utf8",
    );
    const unmountedApp = createWebAppServer({
      port: 0,
      env: { ...process.env, SMILEWORK_HOME: unmountedHome },
      pollIntervalMs: 60,
      debounceMs: 20,
    });
    try {
      const received: AgentsMessage[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${unmountedApp.port}/ws`);
      ws.onmessage = (event) => received.push(JSON.parse(String(event.data)) as AgentsMessage);
      sockets.push(ws);

      await waitFor(() => received.find((message) => message.type === "connected"));
      expect(unmountedApp.realtime.isWatching).toBe(true);
      await Bun.sleep(300);

      // 外接碟不存在時不建立目錄、不寫任何資料列，也不推播遙測髒區。
      expect(existsSync(missingDir)).toBe(false);
      expect(
        unmountedApp
          .db()
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM run_telemetry")
          .get()?.count,
      ).toBe(0);
      expect(received.find((message) => message.type === "dirty")).toBeUndefined();
    } finally {
      unmountedApp.close();
    }
  });

  test("所有客戶端斷線後停止遙測監聽並釋放資源", async () => {
    const received = connect("proj-a");
    await waitFor(() => latestSnapshot(received));
    expect(app.realtime.isWatching).toBe(true);

    for (const ws of sockets.splice(0)) ws.close();
    await waitFor(() => (app.realtime.clientCount === 0 ? true : null));
    expect(app.realtime.isWatching).toBe(false);

    // 斷線後再寫入遙測檔不該被匯入。
    writeFileSync(
      join(workbeeDir, "telemetry.jsonl"),
      `${telemetryLine("run-after-close", null, new Date().toISOString())}\n`,
      "utf8",
    );
    await Bun.sleep(250);
    expect(
      app.db().query<{ count: number }, []>("SELECT COUNT(*) AS count FROM run_telemetry").get()
        ?.count,
    ).toBe(0);
  });
});
