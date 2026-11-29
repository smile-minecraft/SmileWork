import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerProject } from "../../../src/project/registry.ts";
import { createWebAppServer, type RunningWebAppServer } from "../server/app.ts";

describe("SmileWork Web UI REST API", () => {
  let homeDir: string;
  let projectDir: string;
  let app: RunningWebAppServer;
  const projectId = "proj-webui-test";

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "smilework-ui-api-"));
    projectDir = join(homeDir, "demo-project");
    mkdirSync(projectDir, { recursive: true });

    app = createWebAppServer({
      port: 0,
      env: { ...process.env, SMILEWORK_HOME: homeDir },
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

  test("建立、編輯、處理版本衝突、認領保護、審查與結案皆走 SmileWork 領域層", async () => {
    const projectsRes = await fetch(`${app.url}/api/projects`);
    expect(projectsRes.status).toBe(200);
    const projectsJson = (await projectsRes.json()) as {
      ok: boolean;
      data: { projects: Array<{ projectId: string; name: string }> };
    };
    expect(projectsJson.ok).toBe(true);
    expect(projectsJson.data.projects[0]?.projectId).toBe(projectId);

    // 1. 建立低風險工作
    const createRes = await fetch(`${app.url}/api/projects/${projectId}/works`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-smilework-actor": "human",
      },
      body: JSON.stringify({
        kind: "task",
        title: "驗證即時編輯工作流",
        objective: "確保前端操作與樂觀鎖規則一致",
        risk: "low",
        priority: "high",
        acceptance: ["API 寫入成功並留下事件"],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ok: boolean;
      data: { work: { id: string; version: number; status: string } };
    };
    const workId = created.data.work.id;
    expect(created.data.work.version).toBe(1);
    expect(created.data.work.status).toBe("open");

    // 2. 代理 opencode 認領工作（版本升到 2）
    const claimRes = await fetch(`${app.url}/api/projects/${projectId}/works/${workId}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-smilework-actor": "opencode",
      },
      body: JSON.stringify({
        expectedVersion: 1,
        status: "in_progress",
      }),
    });
    expect(claimRes.status).toBe(200);

    // 3. 人類使用過期 version=1 嘗試修改，應收到 409 VERSION_CONFLICT
    const conflictRes = await fetch(`${app.url}/api/projects/${projectId}/works/${workId}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-smilework-actor": "human",
      },
      body: JSON.stringify({
        expectedVersion: 1,
        title: "過期修改不應覆蓋",
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { code: string };
    expect(conflictBody.code).toBe("VERSION_CONFLICT");

    // 4. 人類使用最新 version=2 試圖修改 opencode 進行中的工作但未帶 takeover，應收到 409 WORK_ALREADY_CLAIMED
    const claimedRes = await fetch(`${app.url}/api/projects/${projectId}/works/${workId}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-smilework-actor": "human",
      },
      body: JSON.stringify({
        expectedVersion: 2,
        title: "未接手修改",
      }),
    });
    expect(claimedRes.status).toBe(409);
    const claimedBody = (await claimedRes.json()) as { code: string };
    expect(claimedBody.code).toBe("WORK_ALREADY_CLAIMED");

    // 5. 帶 takeover: true 並附加 note 證據即可成功更新（版本升到 3）
    const takeoverRes = await fetch(`${app.url}/api/projects/${projectId}/works/${workId}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-smilework-actor": "human",
      },
      body: JSON.stringify({
        expectedVersion: 2,
        takeover: true,
        title: "人類介入調整後的標題",
        evidence: [{ kind: "note", summary: "人類從 Web UI 補註驗收說明" }],
      }),
    });
    expect(takeoverRes.status).toBe(200);
    const detailRes = await fetch(`${app.url}/api/projects/${projectId}/works/${workId}`);
    const detailJson = (await detailRes.json()) as {
      data: {
        work: { version: number; title: string };
        evidence: Array<{ evidenceId: string; summary: string }>;
        events: Array<{ sequence: number }>;
      };
    };
    expect(detailJson.data.work.version).toBe(3);
    expect(detailJson.data.work.title).toBe("人類介入調整後的標題");
    expect(detailJson.data.evidence.length).toBe(1);
    expect(detailJson.data.events.length).toBeGreaterThanOrEqual(3);

    // 6. 非負責人 agy-1 送出審查（版本升到 4）
    const reviewRes = await fetch(`${app.url}/api/projects/${projectId}/works/${workId}/review`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-smilework-actor": "agy-1",
      },
      body: JSON.stringify({
        expectedVersion: 3,
        verdict: "approve",
        note: "核准通過",
      }),
    });
    expect(reviewRes.status).toBe(200);

    // 7. 結案工作
    const evidenceId = detailJson.data.evidence[0]!.evidenceId;
    const completeRes = await fetch(
      `${app.url}/api/projects/${projectId}/works/${workId}/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-smilework-actor": "human",
        },
        body: JSON.stringify({
          expectedVersion: 4,
          acceptance: [{ criterion: "API 寫入成功並留下事件", met: true, evidenceIds: [evidenceId] }],
        }),
      },
    );
    expect(completeRes.status).toBe(200);
  });

  test("證據輸出檔讀取嚴格限制在 SMILEWORK_HOME/evidence 內", async () => {
    const createRes = await fetch(`${app.url}/api/projects/${projectId}/works`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "task", title: "證據路徑測試" }),
    });
    const created = (await createRes.json()) as { data: { work: { id: string } } };
    const workId = created.data.work.id;

    // 建立合法 evidence 檔與一個越權檔案
    const evidenceDir = join(homeDir, "evidence");
    mkdirSync(evidenceDir, { recursive: true });
    const safeFile = join(evidenceDir, "ok.log");
    const outsideFile = join(homeDir, "secret.txt");
    writeFileSync(safeFile, "ALL TESTS PASSED\n", "utf8");
    writeFileSync(outsideFile, "TOP SECRET\n", "utf8");

    const now = new Date().toISOString();
    app.db()
      .query(
        `INSERT INTO evidence (
           evidence_id, project_id, work_id, kind, actor, summary, command, output_path, server_issued, created_at
         ) VALUES (?, ?, ?, 'command', 'server', 'safe', 'bun test', ?, 1, ?)`,
      )
      .run("ev-safe", projectId, workId, safeFile, now);

    app.db()
      .query(
        `INSERT INTO evidence (
           evidence_id, project_id, work_id, kind, actor, summary, command, output_path, server_issued, created_at
         ) VALUES (?, ?, ?, 'command', 'server', 'escape', 'cat', ?, 1, ?)`,
      )
      .run("ev-escape", projectId, workId, outsideFile, now);

    const safeRes = await fetch(
      `${app.url}/api/projects/${projectId}/works/${workId}/evidence/ev-safe/output`,
    );
    expect(safeRes.status).toBe(200);
    const safeJson = (await safeRes.json()) as { data: { content: string } };
    expect(safeJson.data.content).toContain("ALL TESTS PASSED");

    const escapeRes = await fetch(
      `${app.url}/api/projects/${projectId}/works/${workId}/evidence/ev-escape/output`,
    );
    expect(escapeRes.status).toBe(400);
    const escapeJson = (await escapeRes.json()) as { code: string };
    expect(escapeJson.code).toBe("PATH_NOT_ALLOWED");
  });

  test("知識建立、更新、diff、還原與訊號分類皆運作正常", async () => {
    const createK = await fetch(`${app.url}/api/knowledge`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-smilework-actor": "human" },
      body: JSON.stringify({
        knowledgeId: "ui-arch-decision",
        layer: "project",
        projectId,
        kind: "memory",
        type: "decision",
        title: "Web UI 使用 Bun 原生 WebSocket",
        description: "避開 Bun node:http 斷線偵測限制",
        content: "# 初版\n使用原生 Bun.serve WebSocket。",
      }),
    });
    expect(createK.status).toBe(201);
    const createdK = (await createK.json()) as { data: { entry: { id: number; version: number } } };
    const entryId = createdK.data.entry.id;

    const updateK = await fetch(`${app.url}/api/knowledge/${entryId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-smilework-actor": "human" },
      body: JSON.stringify({
        expectedVersion: 1,
        content: "# 第二版\n使用原生 Bun.serve WebSocket 與 WAL 監聽。",
        reason: "補充 WAL 監聽機制",
      }),
    });
    expect(updateK.status).toBe(200);

    const diffRes = await fetch(`${app.url}/api/knowledge/${entryId}/diff?version=2`);
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as { data: { diff: string } };
    expect(diffJson.data.diff).toContain("WAL 監聽");

    const revertRes = await fetch(`${app.url}/api/knowledge/${entryId}/revert`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-smilework-actor": "human" },
      body: JSON.stringify({ version: 1, expectedVersion: 2 }),
    });
    expect(revertRes.status).toBe(200);

    const readAfterRevert = await fetch(`${app.url}/api/knowledge/${entryId}`);
    const detailJson = (await readAfterRevert.json()) as {
      data: { entry: { currentVersion: number }; content: string };
    };
    expect(detailJson.data.entry.currentVersion).toBe(3);
    expect(detailJson.data.content).toContain("# 初版");

    // 訊號建立與分類
    const sigCreate = await fetch(`${app.url}/api/signals`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-smilework-actor": "human" },
      body: JSON.stringify({
        projectId,
        scope: "project",
        kind: "lesson",
        content: "編輯表單須處理 409 版本衝突",
      }),
    });
    expect(sigCreate.status).toBe(201);
    const sigJson = (await sigCreate.json()) as { data: { signal: { signalId: string } } };

    const sigMark = await fetch(`${app.url}/api/signals/mark`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-smilework-actor": "human" },
      body: JSON.stringify({
        ids: [sigJson.data.signal.signalId],
        status: "consumed",
      }),
    });
    expect(sigMark.status).toBe(200);
    const markedJson = (await sigMark.json()) as {
      data: { signals: Array<{ status: string }> };
    };
    expect(markedJson.data.signals[0]?.status).toBe("consumed");
  });
});
