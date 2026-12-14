import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openDatabase } from "../../src/db/index.ts";
import {
  computeScores,
  ingestTelemetry,
  type ScoreDimension,
  type ScoreReport,
  type ScoreSlice,
} from "../../src/telemetry/index.ts";
import { runCli } from "../cli/helpers.ts";
import { withTempHome } from "../helpers/temp.ts";

const PROJECT_ID = "fixture-project";

interface ScoreFixture {
  home: string;
  root: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  db: Database;
}

/** 每個測試都用暫存 SMILEWORK_HOME 與獨立的 WorkBee 資料目錄。 */
async function withScoreFixture(run: (fixture: ScoreFixture) => void | Promise<void>): Promise<void> {
  await withTempHome("score", async (home, root) => {
    const dataDir = join(root, "workbee-data");
    mkdirSync(dataDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: join(root, "user-home"),
      SMILEWORK_HOME: home,
      SMILEWORK_WORKBEE_DATA_DIR: dataDir,
    };
    const db = openDatabase({ home });
    try {
      await run({ home, root, dataDir, env, db });
    } finally {
      db.close();
    }
  });
}

function insertProject(db: Database, projectId = PROJECT_ID): void {
  const now = "2026-12-01T00:00:00.000Z";
  db.query(
    `INSERT INTO projects (project_id, common_dir, root_path, created_at, updated_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(projectId, `/tmp/${projectId}/.git`, `/tmp/${projectId}`, now, now, now);
}

interface WorkInput {
  workId: string;
  status: string;
  resolution?: string | null;
  kind?: "task" | "plan";
  owner?: string;
  createdBy?: string;
  createdByModel?: string | null;
  planId?: string | null;
  createdAt?: string;
  projectId?: string;
}

function insertWork(db: Database, input: WorkInput): void {
  const projectId = input.projectId ?? PROJECT_ID;
  const createdAt = input.createdAt ?? "2026-12-01T00:00:00.000Z";
  db.query(
    `INSERT INTO work_items (
       work_id, project_id, kind, title, status, resolution, owner, priority, plan_id,
       version, created_at, updated_at, created_by, created_by_model, updated_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'normal', ?, 1, ?, ?, ?, ?, ?)`,
  ).run(
    input.workId,
    projectId,
    input.kind ?? "task",
    `工作 ${input.workId}`,
    input.status,
    input.resolution ?? null,
    input.owner ?? "opencode",
    input.planId ?? null,
    createdAt,
    createdAt,
    input.createdBy ?? "claude",
    input.createdByModel ?? null,
    input.createdBy ?? "claude",
  );
}

interface EvidenceInput {
  workId: string;
  exitCode?: number | null;
  serverIssued?: boolean;
  kind?: string;
  projectId?: string;
  createdAt?: string;
}

function insertEvidence(db: Database, input: EvidenceInput): void {
  db.query(
    `INSERT INTO evidence (
       evidence_id, project_id, work_id, kind, actor, summary, command, server_issued,
       exit_code, created_at
     ) VALUES (?, ?, ?, ?, 'verify', '驗證證據', 'bun test', ?, ?, ?)`,
  ).run(
    randomUUID(),
    input.projectId ?? PROJECT_ID,
    input.workId,
    input.kind ?? "command",
    input.serverIssued === false ? 0 : 1,
    input.exitCode ?? null,
    input.createdAt ?? "2026-12-02T00:00:00.000Z",
  );
}

interface EventInput {
  workId: string;
  kind: string;
  fromStatus?: string | null;
  toStatus?: string | null;
  details?: Record<string, unknown>;
  summary?: string;
  projectId?: string;
  createdAt?: string;
}

function insertEvent(db: Database, input: EventInput): void {
  const projectId = input.projectId ?? PROJECT_ID;
  const next = db
    .query<{ next: number }, [string]>(
      "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM events WHERE project_id = ?",
    )
    .get(projectId);
  db.query(
    `INSERT INTO events (
       event_id, project_id, sequence, kind, actor, work_id, from_status, to_status,
       summary, details, created_at
     ) VALUES (?, ?, ?, ?, 'claude-code', ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    projectId,
    next?.next ?? 1,
    input.kind,
    input.workId,
    input.fromStatus ?? null,
    input.toStatus ?? null,
    input.summary ?? input.kind,
    input.details === undefined ? null : JSON.stringify(input.details),
    input.createdAt ?? "2026-12-02T00:00:00.000Z",
  );
}

interface LineInput {
  runId: string;
  workId?: string | null;
  harness?: string;
  model: string;
  profile?: string | null;
  promptPrefixHash?: string | null;
  stopReason?: string;
  startedAt?: string;
  endedAt?: string;
  steps?: number;
  maxSteps?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  prefixDriftCount?: number;
  outputSpillCount?: number;
  codemodeExecCalls?: number;
  preflightRejects?: number;
  sandboxOomKills?: number;
  sandboxTimeouts?: number;
  policyDenies?: number;
}

/** 產生一筆符合 telemetry 契約的 JSONL 行，預設值只覆寫測試關心的欄位。 */
function telemetryLine(input: LineInput): string {
  return JSON.stringify({
    runId: input.runId,
    sessionId: "session-1",
    projectId: PROJECT_ID,
    workId: input.workId ?? null,
    harness: input.harness ?? "workbee",
    harnessVersion: "0.5.0",
    model: input.model,
    profile: input.profile === undefined ? "editor" : input.profile,
    promptPrefixHash:
      input.promptPrefixHash === undefined ? "blake3:aaa" : input.promptPrefixHash,
    startedAt: input.startedAt ?? "2026-12-04T00:00:00.000Z",
    endedAt: input.endedAt ?? "2026-12-04T00:01:00.000Z",
    durationMs: 60_000,
    stopReason: input.stopReason ?? "completed",
    steps: input.steps ?? 4,
    maxSteps: input.maxSteps ?? 16,
    inputTokens: input.inputTokens ?? 0,
    cacheReadTokens: input.cacheReadTokens ?? 0,
    prefixDriftCount: input.prefixDriftCount ?? 0,
    outputSpillCount: input.outputSpillCount ?? 0,
    codemodeExecCalls: input.codemodeExecCalls ?? 0,
    preflightRejects: input.preflightRejects ?? 0,
    sandboxOomKills: input.sandboxOomKills ?? 0,
    sandboxTimeouts: input.sandboxTimeouts ?? 0,
    policyDenies: input.policyDenies ?? 0,
  });
}

function ingest(fixture: ScoreFixture, lines: readonly string[]): void {
  writeFileSync(join(fixture.dataDir, "telemetry.jsonl"), `${lines.join("\n")}\n`, "utf8");
  const report = ingestTelemetry({ env: fixture.env, db: fixture.db });
  if (report.inserted !== lines.length) {
    throw new Error(
      `fixture 匯入不完整：inserted=${report.inserted} skipped=${JSON.stringify(report.skippedReasons)}`,
    );
  }
}

function findSlice(
  report: ScoreReport,
  predicate: (slice: ScoreSlice) => boolean,
): ScoreSlice {
  const slice = report.slices.find(predicate);
  if (!slice) {
    throw new Error(`找不到切片，現有鍵：${report.slices.map((item) => item.key).join("、")}`);
  }
  return slice;
}

function findDimension(slice: ScoreSlice, key: string): ScoreDimension {
  const dimension = slice.dimensions.find((item) => item.key === key);
  if (!dimension) throw new Error(`切片 ${slice.key} 沒有維度 ${key}`);
  return dimension;
}

function componentRate(dimension: ScoreDimension, key: string): number | null {
  const component = dimension.components.find((item) => item.key === key);
  if (!component) throw new Error(`維度 ${dimension.key} 沒有子項 ${key}`);
  return component.value;
}

describe("worker 視角評分", () => {
  /** 建立 worker fixture：三個 model 切片，涵蓋失敗證據、中止、零分母與 low_sample 邊界。 */
  function seedWorkerFixture(fixture: ScoreFixture): void {
    insertProject(fixture.db);
    insertWork(fixture.db, { workId: "w1", status: "done", resolution: "completed" });
    insertWork(fixture.db, { workId: "w2", status: "done", resolution: "completed" });
    insertWork(fixture.db, { workId: "w3", status: "in_progress" });
    insertWork(fixture.db, { workId: "w4", status: "done", resolution: "completed" });
    insertEvidence(fixture.db, { workId: "w1", exitCode: 0 });
    insertEvidence(fixture.db, { workId: "w2", exitCode: 1 });

    const lines = [
      // model-a：5 筆，sampleSize 剛好達到 low_sample 門檻。
      telemetryLine({
        runId: "a1",
        workId: "w1",
        model: "model-a",
        steps: 4,
        inputTokens: 1000,
        cacheReadTokens: 600,
        codemodeExecCalls: 1,
        preflightRejects: 1,
      }),
      telemetryLine({
        runId: "a2",
        workId: "w2",
        model: "model-a",
        steps: 4,
        inputTokens: 1000,
        cacheReadTokens: 600,
        codemodeExecCalls: 1,
      }),
      telemetryLine({
        runId: "a3",
        workId: "w3",
        model: "model-a",
        stopReason: "loop_breaker",
        steps: 14,
        inputTokens: 1000,
        cacheReadTokens: 400,
        prefixDriftCount: 2,
        outputSpillCount: 5,
        codemodeExecCalls: 1,
      }),
      telemetryLine({
        runId: "a4",
        model: "model-a",
        steps: 8,
        inputTokens: 500,
        cacheReadTokens: 500,
      }),
      telemetryLine({
        runId: "a5",
        workId: "w4",
        model: "model-a",
        stopReason: "timeout",
        steps: 16,
        inputTokens: 500,
        cacheReadTokens: 0,
        sandboxOomKills: 1,
      }),
      // model-b：只有 1 筆且所有分母皆為 0，用來驗證 null 與重新正規化。
      telemetryLine({
        runId: "b1",
        model: "model-b",
        promptPrefixHash: "blake3:bbb",
        inputTokens: 0,
        cacheReadTokens: 0,
      }),
      // model-c：4 筆，低於門檻。
      telemetryLine({
        runId: "c1",
        model: "model-c",
        promptPrefixHash: "blake3:bbb",
        inputTokens: 100,
        cacheReadTokens: 50,
        codemodeExecCalls: 1,
      }),
      telemetryLine({
        runId: "c2",
        model: "model-c",
        promptPrefixHash: "blake3:bbb",
        inputTokens: 100,
        cacheReadTokens: 50,
        codemodeExecCalls: 1,
      }),
      telemetryLine({
        runId: "c3",
        model: "model-c",
        promptPrefixHash: "blake3:bbb",
        inputTokens: 100,
        cacheReadTokens: 50,
        codemodeExecCalls: 1,
      }),
      telemetryLine({
        runId: "c4",
        model: "model-c",
        promptPrefixHash: "blake3:bbb",
        inputTokens: 100,
        cacheReadTokens: 50,
        codemodeExecCalls: 1,
      }),
    ];
    ingest(fixture, lines);
  }

  test("三個維度與總分符合手算期望值", async () => {
    await withScoreFixture((fixture) => {
      seedWorkerFixture(fixture);
      const report = computeScores(fixture.db, { role: "worker" });

      expect(report.role).toBe("worker");
      expect(report.slices.map((slice) => slice.labels.model)).toEqual([
        "model-a",
        "model-b",
        "model-c",
      ]);

      const sliceA = findSlice(report, (slice) => slice.labels.model === "model-a");
      expect(sliceA.sampleSize).toBe(5);
      expect(sliceA.lowSample).toBe(false);

      // Outcome：firstPass 2/4（w1、w4 無失敗證據，w2 有 exitCode 1，w3 未完成）
      //          abort 2/5（loop_breaker、timeout）→ 0.5×70 + 0.6×30 = 53.0
      const outcome = findDimension(sliceA, "outcome");
      expect(outcome.weight).toBe(0.5);
      expect(componentRate(outcome, "firstPassRate")).toBeCloseTo(0.5, 10);
      expect(componentRate(outcome, "abortFreeRate")).toBeCloseTo(0.6, 10);
      expect(outcome.score).toBe(53);

      // Context & Cache：cache 2100/4000 = 0.525、prefix 4/5、spill 4/5
      //                  0.525×60 + 0.8×25 + 0.8×15 = 63.5
      const context = findDimension(sliceA, "contextCache");
      expect(context.weight).toBe(0.3);
      expect(componentRate(context, "weightedCacheHitRate")).toBeCloseTo(0.525, 10);
      expect(componentRate(context, "prefixStability")).toBeCloseTo(0.8, 10);
      expect(componentRate(context, "lowSpillBonus")).toBeCloseTo(0.8, 10);
      expect(context.score).toBe(63.5);
      // 未快取輸入：400+400+600+0+500 = 1900；通過工作 2 筆 → 950
      expect(sliceA.metrics.avgUncachedInputTokensPerPassedWork).toBe(950);
      expect(sliceA.metrics.passedWorkCount).toBe(2);

      // Execution：preflight 1-1/4 = 0.75、sandbox 4/5、step 3/5
      //            0.75×50 + 0.8×30 + 0.6×20 = 73.5
      const execution = findDimension(sliceA, "execution");
      expect(execution.weight).toBe(0.2);
      expect(componentRate(execution, "preflightPassRate")).toBeCloseTo(0.75, 10);
      expect(componentRate(execution, "sandboxCleanRate")).toBeCloseTo(0.8, 10);
      expect(componentRate(execution, "stepEfficiency")).toBeCloseTo(0.6, 10);
      expect(execution.score).toBe(73.5);

      // 總分：0.5×53 + 0.3×63.5 + 0.2×73.5 = 60.25 → 60.3
      expect(sliceA.score).toBe(60.3);
      // 下鑽：未一次通過（w2、w3）或中止（w3、w4）→ 去重排序
      expect(sliceA.drilldown.workIds).toEqual(["w2", "w3", "w4"]);
    });
  });

  test("分母為 0 時子項回 null，總分只按非 null 子項重新正規化", async () => {
    await withScoreFixture((fixture) => {
      seedWorkerFixture(fixture);
      const report = computeScores(fixture.db, { role: "worker" });
      const sliceB = findSlice(report, (slice) => slice.labels.model === "model-b");

      expect(sliceB.sampleSize).toBe(1);
      expect(sliceB.lowSample).toBe(true);

      const outcome = findDimension(sliceB, "outcome");
      expect(componentRate(outcome, "firstPassRate")).toBeNull();
      expect(componentRate(outcome, "abortFreeRate")).toBe(1);
      expect(outcome.score).toBe(100);

      const context = findDimension(sliceB, "contextCache");
      expect(componentRate(context, "weightedCacheHitRate")).toBeNull();
      expect(context.score).toBe(100);
      expect(sliceB.metrics.avgUncachedInputTokensPerPassedWork).toBeNull();

      const execution = findDimension(sliceB, "execution");
      expect(componentRate(execution, "preflightPassRate")).toBeNull();
      expect(execution.score).toBe(100);

      expect(sliceB.score).toBe(100);
      expect(sliceB.drilldown.workIds).toEqual([]);
    });
  });

  test("low_sample 邊界：4 筆為 true、5 筆為 false", async () => {
    await withScoreFixture((fixture) => {
      seedWorkerFixture(fixture);
      const report = computeScores(fixture.db, { role: "worker" });

      const sliceA = findSlice(report, (slice) => slice.labels.model === "model-a");
      const sliceC = findSlice(report, (slice) => slice.labels.model === "model-c");
      expect(sliceA.sampleSize).toBe(5);
      expect(sliceA.lowSample).toBe(false);
      expect(sliceC.sampleSize).toBe(4);
      expect(sliceC.lowSample).toBe(true);

      // model-c：context 0.5×60 + 1×25 + 1×15 = 70；其他兩維 100
      expect(findDimension(sliceC, "contextCache").score).toBe(70);
      expect(sliceC.score).toBe(91);
    });
  });

  test("comparePrefix 只回兩個 promptPrefixHash 切片", async () => {
    await withScoreFixture((fixture) => {
      seedWorkerFixture(fixture);
      const report = computeScores(fixture.db, {
        role: "worker",
        comparePrefix: ["blake3:bbb", "blake3:aaa"],
      });

      expect(report.slices).toHaveLength(2);
      expect(report.slices.map((slice) => slice.labels.promptPrefixHash)).toEqual([
        "blake3:bbb",
        "blake3:aaa",
      ]);
      const [b, a] = report.slices;
      expect(b?.sampleSize).toBe(5);
      // bbb：cache 200/400 = 0.5；prefix、spill 皆 1 → 70；其餘維度 100
      expect(b?.score).toBe(91);
      expect(a?.sampleSize).toBe(5);
      expect(a?.score).toBe(60.3);
      expect(report.filters.comparePrefix).toEqual(["blake3:bbb", "blake3:aaa"]);
    });
  });

  test("since 依 ended_at 過濾 worker 執行", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      insertWork(fixture.db, { workId: "w1", status: "done", resolution: "completed" });
      insertEvidence(fixture.db, { workId: "w1", exitCode: 0 });
      ingest(fixture, [
        telemetryLine({
          runId: "old",
          workId: "w1",
          model: "model-old",
          endedAt: "2026-12-01T00:00:00.000Z",
        }),
        telemetryLine({ runId: "new", workId: "w1", model: "model-new" }),
      ]);

      const all = computeScores(fixture.db, { role: "worker" });
      expect(all.slices.map((slice) => slice.labels.model)).toEqual(["model-new", "model-old"]);

      const recent = computeScores(fixture.db, {
        role: "worker",
        since: "2026-12-03T00:00:00.000Z",
      });
      expect(recent.filters.since).toBe("2026-12-03T00:00:00.000Z");
      expect(recent.slices.map((slice) => slice.labels.model)).toEqual(["model-new"]);
    });
  });

  test("projectId 只聚合指定專案", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      insertProject(fixture.db, "other-project");
      insertWork(fixture.db, { workId: "w1", status: "done", resolution: "completed" });
      insertWork(fixture.db, {
        workId: "w9",
        status: "done",
        resolution: "completed",
        projectId: "other-project",
      });
      ingest(fixture, [telemetryLine({ runId: "a1", workId: "w1", model: "model-a" })]);

      const filtered = computeScores(fixture.db, { role: "worker", projectId: PROJECT_ID });
      expect(filtered.filters.projectId).toBe(PROJECT_ID);
      expect(filtered.slices).toHaveLength(1);
      expect(findSlice(filtered, (slice) => slice.labels.model === "model-a").sampleSize).toBe(1);

      const other = computeScores(fixture.db, { role: "worker", projectId: "other-project" });
      expect(other.slices).toEqual([]);
    });
  });

  test("orchestrator 帶 comparePrefix 回驗證錯誤", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      let error: unknown;
      try {
        computeScores(fixture.db, {
          role: "orchestrator",
          comparePrefix: ["a", "b"],
        });
      } catch (caught) {
        error = caught;
      }
      expect((error as { code?: string } | null)?.code).toBe("VALIDATION_ERROR");
    });
  });
});

describe("orchestrator 視角評分", () => {
  /** 建立 orchestrator fixture：兩個 created_by 切片，涵蓋 blocked、reject、acceptance-change 與 scope-override。 */
  function seedOrchestratorFixture(fixture: ScoreFixture): void {
    insertProject(fixture.db);
    insertWork(fixture.db, {
      workId: "x1",
      status: "done",
      resolution: "completed",
      createdBy: "claude",
      owner: "opencode",
      planId: "p1",
    });
    insertWork(fixture.db, {
      workId: "x2",
      status: "done",
      resolution: "completed",
      createdBy: "claude",
      owner: "opencode",
      planId: "p1",
    });
    insertWork(fixture.db, {
      workId: "x3",
      status: "cancelled",
      resolution: "abandoned",
      createdBy: "claude",
      owner: "opencode",
      planId: "p1",
    });
    insertWork(fixture.db, {
      workId: "x4",
      status: "done",
      resolution: "completed",
      createdBy: "claude",
      owner: "claude",
      planId: "p2",
    });
    insertWork(fixture.db, {
      workId: "x5",
      status: "in_progress",
      createdBy: "claude",
      owner: "opencode",
      planId: "p2",
    });
    insertWork(fixture.db, {
      workId: "x6",
      status: "done",
      resolution: "completed",
      createdBy: "claude",
      owner: "opencode",
      planId: "p2",
    });
    insertWork(fixture.db, {
      workId: "y1",
      status: "done",
      resolution: "completed",
      createdBy: "agy-1",
      owner: "opencode",
      planId: "p3",
    });
    insertWork(fixture.db, {
      workId: "y2",
      status: "done",
      resolution: "completed",
      createdBy: "agy-1",
      owner: "opencode",
      planId: "p3",
    });

    insertEvidence(fixture.db, { workId: "x2", exitCode: 1 });

    for (const workId of ["x1", "x2", "x3", "x4", "x5", "x6", "y1", "y2"]) {
      insertEvent(fixture.db, {
        workId,
        kind: "status_changed",
        fromStatus: "open",
        toStatus: "in_progress",
      });
    }
    insertEvent(fixture.db, {
      workId: "x2",
      kind: "reviewed",
      details: { verdict: "reject", reviewer: "reviewer" },
      summary: "審查結論：reject",
    });
    insertEvent(fixture.db, {
      workId: "x3",
      kind: "acceptance_changed",
      details: {
        status: "in_progress",
        ruling: { decision: "acceptance-change：補上 CLI 驗收", rationale: "需求變更" },
      },
    });
    insertEvent(fixture.db, {
      workId: "x4",
      kind: "ruling",
      details: {
        decision: "允許跨範圍修改 scope-override 設定檔",
        rationale: "範圍外檔案是必要設定",
      },
    });
    insertEvent(fixture.db, {
      workId: "x6",
      kind: "status_changed",
      fromStatus: "in_progress",
      toStatus: "blocked",
    });

    ingest(fixture, [
      telemetryLine({
        runId: "rx1",
        workId: "x1",
        model: "model-a",
        inputTokens: 1000,
        cacheReadTokens: 400,
      }),
      telemetryLine({ runId: "rx2", workId: "x2", model: "model-a", inputTokens: 500 }),
      telemetryLine({
        runId: "rx3",
        workId: "x3",
        model: "model-a",
        inputTokens: 200,
        cacheReadTokens: 200,
      }),
      telemetryLine({
        runId: "rx4",
        workId: "x4",
        model: "model-a",
        inputTokens: 100,
        cacheReadTokens: 100,
      }),
      telemetryLine({ runId: "ry1", workId: "y1", model: "model-b", inputTokens: 100 }),
      telemetryLine({ runId: "ry2", workId: "y2", model: "model-b" }),
    ]);
  }

  test("四個維度、總分與下鑽符合手算期望值", async () => {
    await withScoreFixture((fixture) => {
      seedOrchestratorFixture(fixture);
      const report = computeScores(fixture.db, { role: "orchestrator" });

      expect(report.role).toBe("orchestrator");
      expect(report.slices.map((slice) => slice.labels.createdBy)).toEqual(["agy-1", "claude"]);
      const claude = findSlice(report, (slice) => slice.labels.createdBy === "claude");
      const agy = findSlice(report, (slice) => slice.labels.createdBy === "agy-1");

      expect(claude.sampleSize).toBe(6);
      expect(claude.lowSample).toBe(false);
      // Delegation Yield：已結案且 owner≠created_by 共 4 筆（x1、x2、x3、x6），只有 x1 一次通過 → 0.25
      const delegation = findDimension(claude, "delegationYield");
      expect(delegation.weight).toBe(0.4);
      expect(componentRate(delegation, "delegatedFirstPassRate")).toBeCloseTo(0.25, 10);
      expect(delegation.score).toBe(25);
      expect(claude.metrics.delegatedClosedCount).toBe(4);

      // Spec Stability：6 筆離開 open；x2 reject、x3 acceptance-change → 1 - 2/6
      const spec = findDimension(claude, "specStability");
      expect(spec.weight).toBe(0.25);
      expect(componentRate(spec, "specStability")).toBeCloseTo(4 / 6, 10);
      expect(spec.score).toBe(66.7);
      expect(claude.metrics.leftOpenWorkCount).toBe(6);

      // Scope Hygiene：6 筆中 x4 有 scope-override ruling → 1 - 1/6
      const scope = findDimension(claude, "scopeHygiene");
      expect(scope.weight).toBe(0.2);
      expect(componentRate(scope, "scopeHygiene")).toBeCloseTo(5 / 6, 10);
      expect(scope.score).toBe(83.3);

      // Plan Cost：相關 run 未快取 600+500+0+0 = 1100；done/completed 4 筆 → 275
      //            切片原始值中位數 = median(275, 50) = 162.5
      //            分數 = clamp(100 × 162.5 / 275) = 59.0909… → 59.1
      const planCost = findDimension(claude, "planCostEfficiency");
      expect(planCost.weight).toBe(0.15);
      expect(claude.metrics.planCostRaw).toBeCloseTo(275, 10);
      expect(claude.metrics.planCostMedian).toBeCloseTo(162.5, 10);
      expect(planCost.score).toBe(59.1);

      // 總分：0.4×25 + 0.25×66.667 + 0.2×83.333 + 0.15×59.091 = 52.2
      expect(claude.score).toBe(52.2);
      // 下鑽：x2 reject、x3 acceptance-change、x4 scope-override、x6 blocked
      expect(claude.drilldown.workIds).toEqual(["x2", "x3", "x4", "x6"]);

      // agy-1：2 筆全通過，成本原始值 100/2 = 50，中位數標準化後 clamp 到 100
      expect(agy.sampleSize).toBe(2);
      expect(agy.lowSample).toBe(true);
      expect(agy.metrics.planCostRaw).toBeCloseTo(50, 10);
      expect(agy.score).toBe(100);
    });
  });

  test("since 依 created_at 過濾工作", async () => {
    await withScoreFixture((fixture) => {
      seedOrchestratorFixture(fixture);
      const report = computeScores(fixture.db, {
        role: "orchestrator",
        since: "2026-12-04T00:00:00.000Z",
      });
      expect(report.slices).toEqual([]);
    });
  });

  test("groupBy planId 以計畫切片", async () => {
    await withScoreFixture((fixture) => {
      seedOrchestratorFixture(fixture);
      const report = computeScores(fixture.db, {
        role: "orchestrator",
        groupBy: ["planId"],
      });
      expect(report.slices.map((slice) => slice.labels.planId)).toEqual(["p1", "p2", "p3"]);
      const p3 = findSlice(report, (slice) => slice.labels.planId === "p3");
      expect(p3.sampleSize).toBe(2);
      expect(p3.metrics.planCostRaw).toBeCloseTo(50, 10);
    });
  });

  test("spec 分母只算離開 open 的工作，plan cost 分母只算 done/completed", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      // s1 從未離開 open：不進 Spec Stability 分母。
      insertWork(fixture.db, { workId: "s1", status: "open", createdBy: "claude", owner: "claude" });
      // s2 done/failed：已離開 open，但不是 completed，只進 Spec 分母、不進 Plan Cost 分母。
      insertWork(fixture.db, {
        workId: "s2",
        status: "done",
        resolution: "failed",
        createdBy: "claude",
        owner: "opencode",
        planId: "p9",
      });
      // s3 done/completed 但有失敗證據：進 Plan Cost 分母，但不計入一次通過。
      insertWork(fixture.db, {
        workId: "s3",
        status: "done",
        resolution: "completed",
        createdBy: "claude",
        owner: "claude",
        planId: "p9",
      });
      insertEvidence(fixture.db, { workId: "s3", exitCode: 1 });
      ingest(fixture, [
        telemetryLine({ runId: "rs1", workId: "s2", model: "model-a", inputTokens: 100 }),
        telemetryLine({ runId: "rs2", workId: "s3", model: "model-a", inputTokens: 200 }),
      ]);

      const report = computeScores(fixture.db, { role: "orchestrator" });
      const claude = findSlice(report, (slice) => slice.labels.createdBy === "claude");
      expect(claude.sampleSize).toBe(3);
      expect(claude.metrics.leftOpenWorkCount).toBe(2);
      expect(claude.metrics.completedWorkCount).toBe(1);
      // 未快取 100 + 200 = 300，只有 s3 是 done/completed → 300
      expect(claude.metrics.planCostRaw).toBeCloseTo(300, 10);
      // 只有一個切片，中位數等於自己的原始值 → Plan Cost 標準化為 100
      expect(findDimension(claude, "planCostEfficiency").score).toBe(100);
      // 沒有人一次通過：s2 不是 completed、s3 有失敗證據
      expect(componentRate(findDimension(claude, "delegationYield"), "delegatedFirstPassRate")).toBe(0);
      // Spec 無 churn：1 - 0/2
      expect(componentRate(findDimension(claude, "specStability"), "specStability")).toBeCloseTo(1, 10);
    });
  });

  test("orchestrator 零分母子項回 null，總分只按剩餘維度重新正規化", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      insertWork(fixture.db, { workId: "o1", status: "open", createdBy: "claude", owner: "claude" });
      const report = computeScores(fixture.db, { role: "orchestrator" });
      const claude = findSlice(report, (slice) => slice.labels.createdBy === "claude");

      // 沒有已結案的派工、沒有人離開 open、沒有 completed 工作 → 三個維度 null
      expect(findDimension(claude, "delegationYield").score).toBeNull();
      expect(findDimension(claude, "specStability").score).toBeNull();
      expect(findDimension(claude, "planCostEfficiency").score).toBeNull();
      expect(claude.metrics.planCostRaw).toBeNull();
      expect(report.planCostMedian).toBeNull();
      // 只剩 Scope Hygiene 有分母（未被 overridden）→ 100
      expect(findDimension(claude, "scopeHygiene").score).toBe(100);
      expect(claude.score).toBe(100);
    });
  });

  test("事件 details 損壞時回 INTERNAL_ERROR，不當成空值", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      insertWork(fixture.db, { workId: "z1", status: "done", resolution: "completed" });
      fixture.db
        .query(
          `INSERT INTO events (event_id, project_id, sequence, kind, actor, work_id, summary, details, created_at)
           VALUES (?, ?, 1, 'ruling', 'claude-code', 'z1', '損壞的 ruling', '{not json', ?)`,
        )
        .run(randomUUID(), PROJECT_ID, "2026-12-02T00:00:00.000Z");

      let error: unknown;
      try {
        computeScores(fixture.db, { role: "orchestrator" });
      } catch (caught) {
        error = caught;
      }
      expect((error as { code?: string } | null)?.code).toBe("INTERNAL_ERROR");
      expect((error as { message?: string } | null)?.message).toContain("events.details");
    });
  });
});

describe("score CLI", () => {
  test("--json 輸出完整報告", async () => {
    await withScoreFixture(async (fixture) => {
      insertProject(fixture.db);
      insertWork(fixture.db, { workId: "w1", status: "done", resolution: "completed" });
      insertEvidence(fixture.db, { workId: "w1", exitCode: 0 });
      ingest(fixture, [
        telemetryLine({
          runId: "a1",
          workId: "w1",
          model: "model-a",
          inputTokens: 1000,
          cacheReadTokens: 500,
          codemodeExecCalls: 1,
        }),
        telemetryLine({
          runId: "a2",
          workId: "w1",
          model: "model-a",
          inputTokens: 1000,
          cacheReadTokens: 500,
          codemodeExecCalls: 1,
        }),
      ]);

      const result = await runCli(["score", "--role", "worker", "--json"], fixture.env);
      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout) as { score: ScoreReport };
      expect(payload.score.role).toBe("worker");
      expect(payload.score.slices).toHaveLength(1);
      const slice = payload.score.slices[0]!;
      expect(slice.sampleSize).toBe(2);
      expect(slice.lowSample).toBe(true);
      // firstPass 1/1、abort 0；cache 0.5、prefix 1、spill 1；exec 1、clean 1、step 1
      // outcome 100；context 0.5×60+40 = 70；execution 100 → 0.5×100 + 0.3×70 + 0.2×100 = 91
      expect(slice.score).toBe(91);
    });
  });

  test("--help 顯示用法並以 0 結束", async () => {
    await withScoreFixture(async (fixture) => {
      const result = await runCli(["score", "--help"], fixture.env);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("用法：smilework score");
    });
  });

  test("未知 role 回錯誤", async () => {
    await withScoreFixture(async (fixture) => {
      const result = await runCli(["score", "--role", "wizard"], fixture.env);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("--role");
    });
  });
});

describe("WorkBee v0.4.0 指標回歸", () => {
  test("stalled 與 context_exhausted 計入中止", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      ingest(fixture, [
        telemetryLine({ runId: "s1", model: "model-s", stopReason: "stalled" }),
        telemetryLine({ runId: "s2", model: "model-s", stopReason: "context_exhausted" }),
        telemetryLine({ runId: "s3", model: "model-s" }),
      ]);

      const report = computeScores(fixture.db, { role: "worker" });
      const slice = findSlice(report, (item) => item.labels.model === "model-s");
      const outcome = findDimension(slice, "outcome");
      // 三筆中兩筆是異常中止（stalled、context_exhausted）→ 1 - 2/3
      expect(componentRate(outcome, "abortFreeRate")).toBeCloseTo(1 / 3, 10);
    });
  });

  test("max_steps === 0（不限步數）不進 stepEfficiency 分母", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      ingest(fixture, [
        // 有步數上限：4 <= 16 × 0.75 → 有效率。
        telemetryLine({ runId: "u1", model: "model-u", steps: 4, maxSteps: 16 }),
        // WorkBee v0.4.0 用 0 代表不限步數，沒有上限可以比較。
        telemetryLine({ runId: "u2", model: "model-u", steps: 40, maxSteps: 0 }),
        telemetryLine({ runId: "u3", model: "model-u", steps: 120, maxSteps: 0 }),
      ]);

      const report = computeScores(fixture.db, { role: "worker" });
      const slice = findSlice(report, (item) => item.labels.model === "model-u");
      const execution = findDimension(slice, "execution");
      // 只有 u1 進分母：1/1，而不是被兩筆不限步數的 run 拉成 1/3。
      expect(componentRate(execution, "stepEfficiency")).toBe(1);
    });
  });

  test("整組都是不限步數時 stepEfficiency 為 null、不懲罰其他子項", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      ingest(fixture, [
        telemetryLine({ runId: "n1", model: "model-n", steps: 40, maxSteps: 0 }),
        telemetryLine({ runId: "n2", model: "model-n", steps: 120, maxSteps: 0 }),
      ]);

      const report = computeScores(fixture.db, { role: "worker" });
      const slice = findSlice(report, (item) => item.labels.model === "model-n");
      const execution = findDimension(slice, "execution");
      expect(componentRate(execution, "stepEfficiency")).toBeNull();
      // 剩下的沙箱子項為 100，null 子項不參與重新正規化。
      expect(componentRate(execution, "sandboxCleanRate")).toBe(1);
      expect(execution.score).toBe(100);
    });
  });

  test("Anthropic Messages 的 tokens.input 不含 cache_read 時快取分數不破百", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      ingest(fixture, [
        // Anthropic Messages protocol：input 只記未快取的部分，cache_read 大於 input。
        telemetryLine({ runId: "h1", model: "model-h", inputTokens: 200, cacheReadTokens: 800 }),
        telemetryLine({ runId: "h2", model: "model-h", inputTokens: 200, cacheReadTokens: 800 }),
      ]);

      const report = computeScores(fixture.db, { role: "worker" });
      const slice = findSlice(report, (item) => item.labels.model === "model-h");
      const context = findDimension(slice, "contextCache");
      // 1600 / (400 + 1600) 這種 algorithm 會破百；命中率一律夾在 1 以內。
      expect(componentRate(context, "weightedCacheHitRate")).toBe(1);
      expect(context.score).toBe(100);
      // input < cache_read 時未快取 token 仍是 0，不會出現負數。
      expect(slice.metrics.totalUncachedInputTokens).toBe(0);
    });
  });

  test("orchestrator 無關聯遙測的切片 planCostRaw 為 null 且不污染中位數", async () => {
    await withScoreFixture((fixture) => {
      insertProject(fixture.db);
      insertWork(fixture.db, {
        workId: "t1",
        status: "done",
        resolution: "completed",
        createdBy: "claude",
        owner: "opencode",
      });
      insertWork(fixture.db, {
        workId: "t2",
        status: "done",
        resolution: "completed",
        createdBy: "agy-1",
        owner: "opencode",
      });
      ingest(fixture, [
        telemetryLine({ runId: "rt1", workId: "t1", model: "model-a", inputTokens: 400 }),
      ]);

      const report = computeScores(fixture.db, { role: "orchestrator" });
      const claude = findSlice(report, (slice) => slice.labels.createdBy === "claude");
      const agy = findSlice(report, (slice) => slice.labels.createdBy === "agy-1");

      expect(claude.metrics.planCostRaw).toBeCloseTo(400, 10);
      // agy-1 完全沒有關聯遙測：是「沒有資料」而不是「成本 0」。
      expect(agy.metrics.planCostRaw).toBeNull();
      expect(findDimension(agy, "planCostEfficiency").score).toBeNull();
      // 中位數只由有遙測的切片決定，不會被 0 拉成 median(400, 0) = 200。
      expect(report.planCostMedian).toBeCloseTo(400, 10);
      expect(findDimension(claude, "planCostEfficiency").score).toBe(100);
      // agy-1 只剩三個有分母的維度，全部 100。
      expect(agy.score).toBe(100);
    });
  });

  test("Scorecard 對不限步數顯示 steps <n>/∞", () => {
    // 元件需要 apps/web 的 react 依賴，根目錄 bun test 不安裝它們，
    // 這裡退回原始碼契約檢查：max_steps === 0 必須顯示 ∞ 而不是 /0。
    const source = readFileSync(
      join(import.meta.dir, "..", "..", "apps", "web", "src", "components", "ScorecardWorkspace.tsx"),
      "utf8",
    );
    const legacy = source
      .split("\n")
      .filter((line) => line.includes("steps {run.steps}/{run.maxSteps}"));
    expect(legacy).toEqual([]);
    const stepsLine = source
      .split("\n")
      .filter((line) => line.includes("run.steps"))
      .join("\n");
    expect(stepsLine).toContain('run.maxSteps === 0 ? "∞" : run.maxSteps');
  });
});

