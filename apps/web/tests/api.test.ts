import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../src/db/open.ts";
import { registerProject } from "../../../src/project/registry.ts";
import { createWebAppServer, type RunningWebAppServer } from "../server/app.ts";
import { handleApiRequest, type ApiDependencies } from "../server/routes.ts";
import { RealtimeHub } from "../server/watcher.ts";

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

  function insertWorkRow(input: {
    workId: string;
    status: string;
    resolution?: string | null;
    owner?: string;
    createdBy?: string;
    completedCommit?: string | null;
    createdAt?: string;
  }) {
    const createdAt = input.createdAt ?? new Date().toISOString();
    app.db()
      .query(
        `INSERT INTO work_items (
           work_id, project_id, kind, title, status, resolution, owner, priority, risk,
           version, created_at, updated_at, created_by, updated_by, completed_commit
         ) VALUES (?, ?, 'task', ?, ?, ?, ?, 'normal', 'low', 1, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.workId,
        projectId,
        `工作 ${input.workId}`,
        input.status,
        input.resolution ?? null,
        input.owner ?? "opencode",
        createdAt,
        createdAt,
        input.createdBy ?? "claude",
        input.owner ?? "opencode",
        input.completedCommit ?? null,
      );
  }

  function insertRunRow(input: {
    runId: string;
    workId: string;
    model?: string;
    profile?: string | null;
    promptPrefixHash?: string | null;
    endedAt?: string;
    stopReason?: string;
    inputTokens?: number;
    cacheReadTokens?: number;
    steps?: number;
    maxSteps?: number;
  }) {
    const endedAt = input.endedAt ?? new Date().toISOString();
    const startedAt = new Date(Date.parse(endedAt) - 60_000).toISOString();
    app.db()
      .query(
        `INSERT INTO run_telemetry (
           run_id, session_id, project_id, work_id, harness, model, profile, prompt_prefix_hash,
           started_at, ended_at, duration_ms, stop_reason, steps, max_steps,
           input_tokens, cache_read_tokens, ingested_at
         ) VALUES (?, 'session-1', ?, ?, 'workbee', ?, ?, ?, ?, ?, 60000, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        projectId,
        input.workId,
        input.model ?? "model-a",
        input.profile ?? "editor",
        input.promptPrefixHash ?? null,
        startedAt,
        endedAt,
        input.stopReason ?? "completed",
        input.steps ?? 4,
        input.maxSteps ?? 16,
        input.inputTokens ?? 1000,
        input.cacheReadTokens ?? 400,
        endedAt,
      );
  }

  test("GET /api/scores 回傳 worker 雙視角分數、樣本數、單位成本與下鑽明細", async () => {
    insertWorkRow({ workId: "w-score-pass", status: "done", resolution: "completed" });
    insertWorkRow({ workId: "w-score-fail", status: "done", resolution: "completed" });

    // w-score-fail 有一筆失敗的 server 證據，因此不算一次通過。
    app.db()
      .query(
        `INSERT INTO evidence (
           evidence_id, project_id, work_id, kind, actor, summary, command,
           server_issued, exit_code, created_at
         ) VALUES ('ev-fail', ?, 'w-score-fail', 'command', 'server', 'verify_run 失敗', 'bun test', 1, 1, ?)`,
      )
      .run(projectId, new Date().toISOString());

    const nowMs = Date.now();
    const recent = new Date(nowMs - 60 * 60_000).toISOString();
    for (let index = 0; index < 5; index += 1) {
      insertRunRow({
        runId: `run-a-${index}`,
        workId: "w-score-pass",
        model: "model-a",
        endedAt: recent,
      });
    }
    insertRunRow({ runId: "run-b-0", workId: "w-score-fail", model: "model-b", endedAt: recent });
    insertRunRow({ runId: "run-b-1", workId: "w-score-fail", model: "model-b", endedAt: recent });
    // since=7d 必須排除這筆遠古資料，樣本數才不會被墊高。
    insertRunRow({
      runId: "run-old",
      workId: "w-score-pass",
      model: "model-a",
      endedAt: "2020-01-01T00:00:00.000Z",
    });

    const res = await fetch(
      `${app.url}/api/scores?role=worker&projectId=${projectId}&groupBy=model&since=7d`,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      data: {
        role: string;
        groupBy: string[];
        generatedAt: string;
        filters: { since: string | null; projectId: string | null; comparePrefix: unknown };
        slices: Array<{
          key: string;
          labels: Record<string, string | null>;
          sampleSize: number;
          lowSample: boolean;
          score: number | null;
          dimensions: Array<{ key: string; score: number | null }>;
          metrics: {
            linkedWorkCount: number | null;
            passedWorkCount: number | null;
            totalUncachedInputTokens: number | null;
            avgUncachedInputTokensPerPassedWork: number | null;
          };
          drilldown: { workIds: string[]; truncated: boolean };
        }>;
      };
    };
    expect(json.ok).toBe(true);
    expect(json.data.role).toBe("worker");
    expect(json.data.groupBy).toEqual(["model"]);
    expect(json.data.filters.projectId).toBe(projectId);
    expect(json.data.filters.comparePrefix).toBeNull();
    const sinceMs = Date.parse(json.data.filters.since ?? "");
    expect(Number.isNaN(sinceMs)).toBe(false);
    expect(Math.abs(nowMs - 7 * 86_400_000 - sinceMs)).toBeLessThan(60_000);

    const sliceA = json.data.slices.find((slice) => slice.labels.model === "model-a");
    expect(sliceA).toBeDefined();
    expect(sliceA!.sampleSize).toBe(5);
    expect(sliceA!.lowSample).toBe(false);
    // 5 筆 run、每筆 input 1000 / cache 400；一次通過 1 個工作。
    expect(sliceA!.metrics.totalUncachedInputTokens).toBe(3000);
    expect(sliceA!.metrics.avgUncachedInputTokensPerPassedWork).toBe(3000);
    expect(sliceA!.metrics.linkedWorkCount).toBe(1);
    expect(sliceA!.metrics.passedWorkCount).toBe(1);
    expect(sliceA!.dimensions.map((dimension) => dimension.key)).toEqual([
      "outcome",
      "contextCache",
      "execution",
    ]);
    // Outcome 100、Context 64、Execution 100，權重 0.5／0.3／0.2。
    expect(sliceA!.score).toBe(89.2);
    expect(sliceA!.drilldown.workIds).toEqual([]);

    const sliceB = json.data.slices.find((slice) => slice.labels.model === "model-b");
    expect(sliceB).toBeDefined();
    expect(sliceB!.sampleSize).toBe(2);
    expect(sliceB!.lowSample).toBe(true);
    expect(sliceB!.metrics.passedWorkCount).toBe(0);
    // 有失敗證據的工作一定要出現在下鑽清單。
    expect(sliceB!.drilldown.workIds).toEqual(["w-score-fail"]);
    // Outcome 30、Context 64、Execution 100，權重 0.5／0.3／0.2。
    expect(sliceB!.score).toBe(54.2);
  });

  test("GET /api/scores 支援 orchestrator 視角與預設分組", async () => {
    insertWorkRow({ workId: "w-o1", status: "done", resolution: "completed", owner: "agy-1" });
    insertWorkRow({ workId: "w-o2", status: "review", owner: "agy-1" });
    insertWorkRow({ workId: "w-o3", status: "open", owner: "claude" });
    insertWorkRow({
      workId: "w-o4",
      status: "cancelled",
      resolution: "abandoned",
      owner: "claude",
      createdBy: "agy-2",
    });
    insertWorkRow({ workId: "w-o5", status: "in_progress", owner: "claude", createdBy: "agy-2" });

    const res = await fetch(`${app.url}/api/scores?role=orchestrator&projectId=${projectId}`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      data: {
        role: string;
        groupBy: string[];
        planCostMedian: number | null;
        slices: Array<{
          labels: Record<string, string | null>;
          sampleSize: number;
          score: number | null;
          dimensions: Array<{ key: string; score: number | null }>;
          metrics: { planCostRaw: number | null; completedWorkCount: number | null };
          drilldown: { workIds: string[] };
        }>;
      };
    };
    expect(json.data.role).toBe("orchestrator");
    expect(json.data.groupBy).toEqual(["createdBy"]);
    expect(json.data.slices.map((slice) => slice.labels.createdBy)).toEqual(["agy-2", "claude"]);

    const claudeSlice = json.data.slices.find((slice) => slice.labels.createdBy === "claude")!;
    expect(claudeSlice.sampleSize).toBe(3);
    expect(claudeSlice.dimensions.map((dimension) => dimension.key)).toEqual([
      "delegationYield",
      "specStability",
      "scopeHygiene",
      "planCostEfficiency",
    ]);
    // 1 個已結案子工作、0 個未 passing、0 個範圍例外；沒有關聯遙測時 Plan Cost 為 null。
    expect(claudeSlice.score).toBe(100);
    expect(claudeSlice.metrics.completedWorkCount).toBe(1);
    expect(claudeSlice.metrics.planCostRaw).toBeNull();

    const agySlice = json.data.slices.find((slice) => slice.labels.createdBy === "agy-2")!;
    expect(agySlice.sampleSize).toBe(2);
    // 沒有 completed 子工作時 Plan Cost 為 null，總分只在剩下三個維度重新正規化。
    expect(agySlice.metrics.planCostRaw).toBeNull();
    expect(agySlice.score).toBe(52.9);

    expect(json.data.planCostMedian).toBeNull();
  });

  test("GET /api/scores 支援 comparePrefix 兩種寫法並拒絕非法參數", async () => {
    insertWorkRow({ workId: "w-p1", status: "done", resolution: "completed" });
    for (let index = 0; index < 3; index += 1) {
      insertRunRow({
        runId: `run-p1-${index}`,
        workId: "w-p1",
        promptPrefixHash: "hash-a",
      });
      insertRunRow({
        runId: `run-p2-${index}`,
        workId: "w-p1",
        promptPrefixHash: "hash-b",
      });
    }
    insertRunRow({ runId: "run-p3", workId: "w-p1", promptPrefixHash: "hash-c" });

    for (const query of [
      "comparePrefix=hash-a,hash-b",
      "comparePrefix=hash-a&comparePrefix=hash-b",
    ]) {
      const res = await fetch(`${app.url}/api/scores?role=worker&${query}`);
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        data: {
          groupBy: string[];
          filters: { comparePrefix: [string, string] | null };
          slices: Array<{ labels: Record<string, string | null>; sampleSize: number }>;
        };
      };
      expect(json.data.groupBy).toEqual(["promptPrefixHash"]);
      expect(json.data.filters.comparePrefix).toEqual(["hash-a", "hash-b"]);
      // 只回兩個前綴的切片，且照 A/B 順序排列。
      expect(json.data.slices.map((slice) => slice.labels.promptPrefixHash)).toEqual([
        "hash-a",
        "hash-b",
      ]);
      expect(json.data.slices.map((slice) => slice.sampleSize)).toEqual([3, 3]);
    }

    const cases: string[] = [
      "",
      "role=bogus",
      "role=worker&since=abc",
      "role=worker&since=0d",
      "role=worker&groupBy=unknownField",
      "role=worker&comparePrefix=hash-a",
      "role=worker&comparePrefix=hash-a,hash-b,hash-c",
      "role=orchestrator&comparePrefix=hash-a,hash-b",
    ];
    for (const query of cases) {
      const res = await fetch(`${app.url}/api/scores?${query}`);
      expect(res.status).toBe(400);
      const json = (await res.json()) as { ok: boolean; code: string };
      expect(json.ok).toBe(false);
      expect(json.code).toBe("VALIDATION_ERROR");
    }
  });

  test("GET /api/telemetry/runs 回傳執行明細與關聯的 completedCommit", async () => {
    insertWorkRow({
      workId: "w-tel",
      status: "done",
      resolution: "completed",
      completedCommit: "abc1234",
    });
    insertWorkRow({ workId: "w-tel-2", status: "in_progress" });

    insertRunRow({
      runId: "run-tel-old",
      workId: "w-tel",
      endedAt: "2026-12-01T00:00:00.000Z",
      inputTokens: 2000,
      cacheReadTokens: 500,
    });
    insertRunRow({
      runId: "run-tel-new",
      workId: "w-tel",
      endedAt: "2026-12-02T00:00:00.000Z",
      stopReason: "max_steps",
      steps: 16,
      inputTokens: 1000,
      cacheReadTokens: 1000,
    });
    insertRunRow({ runId: "run-tel-other", workId: "w-tel-2", endedAt: "2026-12-03T00:00:00.000Z" });

    const res = await fetch(`${app.url}/api/telemetry/runs?workId=w-tel`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      data: {
        completedCommit: string | null;
        runs: Array<{
          runId: string;
          workId: string;
          harness: string;
          model: string;
          stopReason: string;
          steps: number;
          maxSteps: number;
          inputTokens: number;
          cacheReadTokens: number;
          uncachedInputTokens: number;
          completedCommit: string | null;
          workTitle: string | null;
          workStatus: string | null;
        }>;
      };
    };
    expect(json.ok).toBe(true);
    expect(json.data.completedCommit).toBe("abc1234");
    // 依 ended_at DESC 排序，只回這張工單的 run。
    expect(json.data.runs.map((run) => run.runId)).toEqual(["run-tel-new", "run-tel-old"]);
    const [latest, older] = json.data.runs;
    expect(latest).toMatchObject({
      harness: "workbee",
      model: "model-a",
      stopReason: "max_steps",
      steps: 16,
      maxSteps: 16,
      inputTokens: 1000,
      cacheReadTokens: 1000,
      // 全部命中快取時 uncached 必須是 0 而不是負數。
      uncachedInputTokens: 0,
      completedCommit: "abc1234",
      workTitle: "工作 w-tel",
      workStatus: "done",
    });
    expect(older!.uncachedInputTokens).toBe(1500);

    const limited = await fetch(`${app.url}/api/telemetry/runs?projectId=${projectId}&limit=1`);
    expect(limited.status).toBe(200);
    const limitedJson = (await limited.json()) as {
      data: { runs: Array<{ runId: string }>; completedCommit: string | null };
    };
    expect(limitedJson.data.runs.map((run) => run.runId)).toEqual(["run-tel-other"]);
    // 沒有帶 workId 時不做 completedCommit 查詢。
    expect(limitedJson.data.completedCommit).toBeNull();

    const missing = await fetch(`${app.url}/api/telemetry/runs?workId=w-does-not-exist`);
    expect(missing.status).toBe(200);
    const missingJson = (await missing.json()) as {
      data: { runs: unknown[]; completedCommit: string | null };
    };
    expect(missingJson.data.runs).toEqual([]);
    expect(missingJson.data.completedCommit).toBeNull();
  });
});

describe("SmileWork Web UI 知識落地", () => {
  const projectId = "proj-webui-knowledge";

  let root: string;
  let homeDir: string;
  let projectDir: string;
  let db: Database;
  let realtime: RealtimeHub;
  let deps: ApiDependencies;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "smilework-ui-knowledge-"));
    homeDir = join(root, ".smilework");
    projectDir = join(root, "demo-project");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const env: NodeJS.ProcessEnv = { ...process.env, SMILEWORK_HOME: homeDir };
    db = openDatabase({ env });
    registerProject(db, {
      projectId,
      rootPath: projectDir,
      worktreePath: projectDir,
      commonDir: `path:${projectDir}`,
    });
    realtime = new RealtimeHub({
      db: () => db,
      watchDir: homeDir,
      env,
      now: () => Date.now(),
      telemetryDataDir: join(root, "workbee-data"),
      pollIntervalMs: 60_000,
    });
    deps = { db: () => db, env, realtime, now: () => Date.now() };
  });

  afterEach(() => {
    realtime.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 直接呼叫路由處理器（不經 Bun.serve），才能在沒有網路埠的環境驗證落地行為。
  function postKnowledge(path: string, body: unknown): Promise<Response> {
    return handleApiRequest(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-smilework-actor": "human" },
        body: JSON.stringify(body),
      }),
      deps,
    );
  }

  test("建立技能會落地 SKILL.md", async () => {
    const response = await postKnowledge("/api/knowledge", {
      knowledgeId: "studio-deploy-skill",
      layer: "project",
      projectId,
      kind: "skill",
      type: "decision",
      title: "Studio 部署技能",
      description: "Studio 建立的技能必須落地成 SKILL.md",
      tags: ["deploy"],
      content:
        "---\nname: studio-deploy-skill\ndescription: Studio 建立的技能必須落地成 SKILL.md\n---\n\n# 部署流程\n\n先跑 typecheck，再跑 bun test。\n",
      reason: "從 Studio 建立技能",
    });
    expect(response.status).toBe(201);

    const skillFile = join(projectDir, ".agents", "skills", "studio-deploy-skill", "SKILL.md");
    expect(existsSync(skillFile)).toBe(true);
    expect(readFileSync(skillFile, "utf8")).toContain("先跑 typecheck，再跑 bun test。");
  });

  test("內容檢查沒過時不落地檔案，也不留下 DB 資料", async () => {
    const response = await postKnowledge("/api/knowledge", {
      knowledgeId: "studio-broken-skill",
      layer: "project",
      projectId,
      kind: "skill",
      type: "decision",
      title: "沒有 frontmatter 的技能",
      description: "缺少 frontmatter 應該被內容檢查擋下",
      content: "# 只有標題\n\n沒有 frontmatter。\n",
    });
    expect(response.status).toBe(422);

    const skillFile = join(projectDir, ".agents", "skills", "studio-broken-skill", "SKILL.md");
    expect(existsSync(skillFile)).toBe(false);
    const row = db
      .query<{ cnt: number }, [string]>(
        "SELECT COUNT(*) AS cnt FROM knowledge_entries WHERE knowledge_id = ?",
      )
      .get("studio-broken-skill");
    expect(row?.cnt ?? 0).toBe(0);
  });

  test("不存在的知識項目回 404 而不是 500", async () => {
    const response = await handleApiRequest(
      new Request("http://localhost/api/knowledge/424242"),
      deps,
    );
    expect(response.status).toBe(404);
    const body = (await response.json()) as { ok: boolean; code: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe("KNOWLEDGE_ENTRY_NOT_FOUND");
  });

  test("更新、還原與退役都會同步落地檔", async () => {
    const created = await postKnowledge("/api/knowledge", {
      knowledgeId: "studio-lifecycle-skill",
      layer: "project",
      projectId,
      kind: "skill",
      type: "decision",
      title: "Studio 生命週期技能",
      description: "更新、還原與退役都要同步落地檔",
      content:
        "---\nname: studio-lifecycle-skill\ndescription: 更新、還原與退役都要同步落地檔\n---\n\n# 第一次內容\n",
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { data: { entry: { id: number } } };
    const entryId = createdBody.data.entry.id;
    const skillFile = join(projectDir, ".agents", "skills", "studio-lifecycle-skill", "SKILL.md");
    expect(readFileSync(skillFile, "utf8")).toContain("第一次內容");

    // 更新：落地檔要跟著換成新內容
    const patched = await handleApiRequest(
      new Request(`http://localhost/api/knowledge/${entryId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-smilework-actor": "human" },
        body: JSON.stringify({
          content:
            "---\nname: studio-lifecycle-skill\ndescription: 更新、還原與退役都要同步落地檔\n---\n\n# 第二次內容\n",
        }),
      }),
      deps,
    );
    expect(patched.status).toBe(200);
    expect(readFileSync(skillFile, "utf8")).toContain("第二次內容");

    // 還原到第一版：落地檔要還原成第一次的內容
    const reverted = await handleApiRequest(
      new Request(`http://localhost/api/knowledge/${entryId}/revert`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-smilework-actor": "human" },
        body: JSON.stringify({ version: 1 }),
      }),
      deps,
    );
    expect(reverted.status).toBe(200);
    expect(readFileSync(skillFile, "utf8")).toContain("第一次內容");

    // 退役：落地檔要移出技能目錄
    const retired = await handleApiRequest(
      new Request(`http://localhost/api/knowledge/${entryId}/status`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-smilework-actor": "human" },
        body: JSON.stringify({ status: "retired" }),
      }),
      deps,
    );
    expect(retired.status).toBe(200);
    expect(existsSync(skillFile)).toBe(false);
  });

  function postJson(path: string, body: unknown): Promise<Response> {
    return handleApiRequest(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-smilework-actor": "human" },
        body: JSON.stringify(body),
      }),
      deps,
    );
  }

  function getJson(path: string): Promise<Response> {
    return handleApiRequest(new Request(`http://localhost${path}`), deps);
  }

  test("/api/signals 擋掉非法 scope 與沒有專案的查詢，不再變成 500", async () => {
    const badScope = await getJson("/api/signals?scope=everywhere");
    expect(badScope.status).toBe(400);
    expect(((await badScope.json()) as { code: string }).code).toBe("INVALID_INPUT");

    // scope=project／all 少了 projectId 以前會直接撞內部錯誤回 500。
    for (const scope of ["project", "all"]) {
      const missingProject = await getJson(`/api/signals?scope=${scope}`);
      expect(missingProject.status).toBe(400);
      expect(((await missingProject.json()) as { code: string }).code).toBe("INVALID_INPUT");
    }

    const unknownProject = await getJson("/api/signals?scope=all&projectId=proj-not-registered");
    expect(unknownProject.status).toBe(404);
    expect(((await unknownProject.json()) as { code: string }).code).toBe("PROJECT_NOT_FOUND");

    const globalSignals = await getJson("/api/signals?scope=global");
    expect(globalSignals.status).toBe(200);

    const projectSignals = await getJson(`/api/signals?scope=all&projectId=${projectId}`);
    expect(projectSignals.status).toBe(200);
  });

  test("/api/signals 拒絕會寫錯層的 scope 與 projectId 組合", async () => {
    const projectWithoutProjectId = await postJson("/api/signals", {
      scope: "project",
      kind: "lesson",
      content: "project 層沒有 projectId 不能落地。",
    });
    expect(projectWithoutProjectId.status).toBe(400);

    const globalWithProjectId = await postJson("/api/signals", {
      scope: "global",
      projectId,
      kind: "lesson",
      content: "global 層不該掛在任何專案下面。",
    });
    expect(globalWithProjectId.status).toBe(400);

    const unregisteredProject = await postJson("/api/signals", {
      scope: "project",
      projectId: "proj-not-registered",
      kind: "lesson",
      content: "未登記的專案不能寫入訊號。",
    });
    expect(unregisteredProject.status).toBe(404);

    const written = db
      .query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM signals")
      .get();
    expect(written?.cnt ?? 0).toBe(0);

    const globalSignal = await postJson("/api/signals", {
      scope: "global",
      kind: "lesson",
      content: "全域訊號不帶專案。",
    });
    expect(globalSignal.status).toBe(201);
    const row = db
      .query<{ project_id: string | null; scope: string }, []>(
        "SELECT project_id, scope FROM signals ORDER BY rowid DESC LIMIT 1",
      )
      .get();
    expect(row?.scope).toBe("global");
    expect(row?.project_id).toBeNull();
  });

  // 直接寫 DB 才能控制 created_at；listWorks 依 created_at DESC 排序。
  function insertWorkRow(workId: string, title: string, createdAt: string): void {
    db.query(
      `INSERT INTO work_items (
         work_id, project_id, kind, title, status, resolution, owner, priority, risk,
         version, created_at, updated_at, created_by, updated_by, completed_commit
       ) VALUES (?, ?, 'task', ?, 'open', NULL, 'human', 'normal', 'low', 1, ?, ?, 'human', 'human', NULL)`,
    ).run(workId, projectId, title, createdAt, createdAt);
  }

  test("工作搜尋先篩選再分頁，total 與回傳筆數才是真的", async () => {
    insertWorkRow("work-oldest", "最早的工作 alpha", "2026-01-01T00:00:00.000Z");
    insertWorkRow("work-middle", "中間的工作 beta", "2026-01-02T00:00:00.000Z");
    insertWorkRow("work-newest", "最新的工作 gamma", "2026-01-03T00:00:00.000Z");

    // limit=1 時若先套 SQL LIMIT，最舊的 alpha 根本輪不到，搜尋只會回空清單。
    const searched = await getJson(
      `/api/projects/${projectId}/works?search=alpha&limit=1`,
    );
    expect(searched.status).toBe(200);
    const searchedData = ((await searched.json()) as {
      data: { items: Array<{ id: string }>; total: number; nextCursor: string | null };
    }).data;
    expect(searchedData.items.map((item) => item.id)).toEqual(["work-oldest"]);
    expect(searchedData.total).toBe(1);
    expect(searchedData.nextCursor).toBeNull();

    // 沒有搜尋條件時 total 仍是過濾後的總數，items 才是當頁裁切結果。
    const paged = await getJson(`/api/projects/${projectId}/works?limit=2`);
    const pagedData = ((await paged.json()) as {
      data: { items: Array<{ id: string }>; total: number; nextCursor: string | null };
    }).data;
    expect(pagedData.items.map((item) => item.id)).toEqual(["work-newest", "work-middle"]);
    expect(pagedData.total).toBe(3);
    expect(pagedData.nextCursor).toBe("work-middle");
  });

  test("知識列表的 total 是過濾後的總數，不是被 limit 裁掉的筆數", async () => {
    for (const index of [1, 2, 3]) {
      const created = await postKnowledge("/api/knowledge", {
        knowledgeId: `studio-cache-note-${index}`,
        layer: "project",
        projectId,
        kind: "memory",
        type: "reference",
        title: `快取筆記 ${index}`,
        description: "列表 total 必須是過濾後的總數",
        content: `第 ${index} 則筆記，關鍵字是快取探針，用來驗證列表 total 與 limit 的順序。`,
      });
      expect(created.status).toBe(201);
    }

    const listed = await getJson(
      `/api/knowledge?projectId=${projectId}&query=${encodeURIComponent("快取探針")}&limit=1`,
    );
    expect(listed.status).toBe(200);
    const data = ((await listed.json()) as {
      data: { items: unknown[]; total: number };
    }).data;
    expect(data.items).toHaveLength(1);
    expect(data.total).toBe(3);

    // 沒有下關鍵字時也回真實總數，只是 items 被 limit 裁切。
    const unfiltered = await getJson(`/api/knowledge?projectId=${projectId}&limit=2`);
    const unfilteredData = ((await unfiltered.json()) as {
      data: { items: unknown[]; total: number };
    }).data;
    expect(unfilteredData.items).toHaveLength(2);
    expect(unfilteredData.total).toBe(3);
  });
});
