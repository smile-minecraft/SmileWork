// 需要 apps/web 的前端依賴。根目錄的 bun test 不會安裝它們，所以檔名不用 .test，
// 改由 apps/web 的 test 指令明確指定執行。
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveAgents } from "../../src/components/LiveAgents";
import { ScorecardView } from "../../src/components/ScorecardWorkspace";
import { WorkTelemetryPanel } from "../../src/components/WorkInspector";
import type { LiveAgentsSnapshot, ScoreReport, TelemetryRunSummary } from "../../src/lib/types";

const noop = () => {};

const baseRun: TelemetryRunSummary = {
  runId: "run-telemetry-1",
  sessionId: "ses_workbee_123",
  projectId: "proj-1",
  workId: "work-fail-1",
  projectRoot: "/repo",
  worktreePath: "/repo/.worktree/feature",
  branchName: "feat/example",
  harness: "workbee",
  harnessVersion: "1.0.0",
  model: "test-model",
  profile: "balanced",
  promptPrefixHash: "hash-a",
  startedAt: "2026-12-05T00:00:00.000Z",
  endedAt: "2026-12-05T00:00:03.200Z",
  durationMs: 3200,
  stopReason: "loop_breaker",
  steps: 4,
  maxSteps: 8,
  inputTokens: 1800,
  cacheReadTokens: 566,
  cacheWriteTokens: 0,
  outputTokens: 200,
  uncachedInputTokens: 1234,
  prefixDriftCount: 1,
  brokerCacheHits: 1,
  brokerCacheMisses: 1,
  codemodeSearchCalls: 1,
  codemodeExecCalls: 2,
  codemodeHostCalls: 0,
  preflightRejects: 0,
  sandboxOomKills: 0,
  sandboxTimeouts: 0,
  outputSpillCount: 1,
  policyDenies: 0,
  loopBreakerTrips: 1,
  compactionCount: 0,
  execQueueWaitMs: 0,
  ramThrottleMs: 0,
  rawJson: null,
  ingestedAt: "2026-12-05T00:00:04.000Z",
  completedCommit: "abcdef1234567890abcdef1234567890abcdef12",
  workTitle: "失敗的工作",
  workStatus: "blocked",
};

const telemetry = { runs: [baseRun], completedCommit: baseRun.completedCommit };

const scoreReport = (role: "worker" | "orchestrator"): ScoreReport =>
  role === "worker"
    ? {
        role: "worker",
        generatedAt: "2026-12-05T00:10:00.000Z",
        groupBy: ["harness", "model"],
        filters: { since: null, projectId: "proj-1", comparePrefix: null },
        planCostMedian: null,
        slices: [
          {
            key: "harness=workbee|model=test-model",
            labels: { harness: "workbee", model: "test-model" },
            sampleSize: 3,
            lowSample: true,
            score: 88.4,
            dimensions: [
              {
                key: "outcome",
                label: "Outcome（驗收品質）",
                weight: 0.5,
                score: 92.5,
                components: [{ key: "firstPassRate", label: "一次通過率", weight: 70, value: 0.8 }],
              },
              {
                key: "contextCache",
                label: "Context & Cache（快取與成本紀律）",
                weight: 0.3,
                score: 84.2,
                components: [],
              },
            ],
            metrics: {
              linkedWorkCount: 2,
              passedWorkCount: 1,
              totalUncachedInputTokens: 1234,
              avgUncachedInputTokensPerPassedWork: 1234,
              delegatedClosedCount: null,
              leftOpenWorkCount: null,
              completedWorkCount: null,
              planCostRaw: null,
              planCostMedian: null,
            },
            drilldown: { workIds: ["work-fail-1"], truncated: false },
          },
        ],
      }
    : {
        role: "orchestrator",
        generatedAt: "2026-12-05T00:10:00.000Z",
        groupBy: ["createdBy"],
        filters: { since: "7d", projectId: null, comparePrefix: null },
        planCostMedian: 420,
        slices: [
          {
            key: "createdBy=claude",
            labels: { createdBy: "claude" },
            sampleSize: 8,
            lowSample: false,
            score: 76.3,
            dimensions: [
              {
                key: "delegationYield",
                label: "Delegation Yield（派工一次通過率）",
                weight: 0.4,
                score: 81.1,
                components: [],
              },
            ],
            metrics: {
              linkedWorkCount: null,
              passedWorkCount: null,
              totalUncachedInputTokens: null,
              avgUncachedInputTokensPerPassedWork: null,
              delegatedClosedCount: 4,
              leftOpenWorkCount: 6,
              completedWorkCount: 4,
              planCostRaw: 500,
              planCostMedian: 420,
            },
            drilldown: { workIds: [], truncated: false },
          },
        ],
      };

describe("Swarm Live 展開面板", () => {
  test("同一 actor 的多路工蜂 session、worktree 與租約狀態各自呈現", () => {
    const now = Date.now();
    const snapshot: LiveAgentsSnapshot = {
      generatedAt: new Date(now).toISOString(),
      windowMinutes: 30,
      agents: [
        {
          actor: "opencode",
          model: "test-model",
          lastActivityAt: new Date(now).toISOString(),
          tasks: [
            {
              projectId: "proj-1",
              projectName: "SmileWork",
              projectPath: "/repo/SmileWork",
              workId: "work-live-1",
              title: "正在跑的工作",
              status: "in_progress",
              lastActivityAt: new Date(now).toISOString(),
              lastSummary: null,
              workerSessionId: "ses_abcdef0123456789abcdef0123456789",
              worktreePath: "/repo/SmileWork/.worktree/feat/swarm",
              leaseExpiresAt: new Date(now + 270_000).toISOString(),
            },
            {
              projectId: "proj-1",
              projectName: "SmileWork",
              projectPath: "/repo/SmileWork",
              workId: "work-live-2",
              title: "租約過期的工作",
              status: "blocked",
              lastActivityAt: new Date(now).toISOString(),
              lastSummary: null,
              workerSessionId: "ses_expired_123",
              worktreePath: "/repo/SmileWork/.worktree/fix/lease",
              leaseExpiresAt: new Date(now - 60_000).toISOString(),
            },
          ],
        },
      ],
    };

    const html = renderToStaticMarkup(
      <LiveAgents
        snapshot={snapshot}
        failed={false}
        connectionState="connected"
        selectedWorkId="work-live-1"
        onOpenTask={noop}
        onRetry={noop}
        initialExpanded
      />,
    );

    expect(html).toContain("ses_abcdef0123456789abcdef0123456789");
    expect(html).toContain("ses_expired_123");
    expect(html).toContain('title="/repo/SmileWork/.worktree/feat/swarm"');
    expect(html).toContain("feat/swarm");
    expect(html).toContain("fix/lease");
    expect(html).toMatch(/剩餘 4m \d+s/);
    expect(html).toContain("租約已過期");
    expect(html).toContain('aria-current="true"');
  });
});

describe("Scorecard 雙視角與下鑽", () => {
  const baseProps = {
    loading: false,
    error: null,
    telemetry,
    telemetryLoading: false,
    onSelectSlice: noop,
    onSelectWork: noop,
    onOpenWork: noop,
    onOpenTranscript: noop,
  };

  test("Worker 視角呈現低樣本、維度分數、單位成本與 run_telemetry 明細", () => {
    const html = renderToStaticMarkup(
      <ScorecardView
        {...baseProps}
        report={scoreReport("worker")}
        selectedSliceKey="harness=workbee|model=test-model"
        selectedWorkId="work-fail-1"
      />,
    );

    expect(html).toContain("Worker 子代理");
    expect(html).toContain("低樣本 (&lt;5)");
    expect(html).toContain("Outcome（驗收品質）");
    expect(html).toContain("92.5");
    expect(html).toContain("84.2");
    expect(html).toContain("單位 uncached tokens");
    expect(html).toContain("1,234");
    expect(html).toContain('data-score-work="work-fail-1"');
    expect(html).toContain("commit abcdef1");
    expect(html).toContain("run-telemetry-1");
    expect(html).toContain("loop_breaker");
    expect(html).toContain("steps 4/8");
    expect(html).toContain("duration 3200ms");
    expect(html).toContain("開啟工作詳情");
    expect(html).toContain("workbee:ses_workbee_123");
    expect(html).toContain("檢視對話紀錄");
  });

  test("Orchestrator 視角切換後呈現原始成本與同專案中位數", () => {
    const html = renderToStaticMarkup(
      <ScorecardView
        {...baseProps}
        report={scoreReport("orchestrator")}
        selectedSliceKey={null}
        selectedWorkId={null}
      />,
    );

    expect(html).toContain("Orchestrator 主代理");
    expect(html).toContain("Delegation Yield（派工一次通過率）");
    expect(html).toContain("81.1");
    expect(html).toContain("計畫單位成本 500");
    expect(html).toContain("中位數 420");
    expect(html).not.toContain("低樣本 (&lt;5)");
  });
});

describe("WorkInspector 遙測區塊", () => {
  test("顯示 completedCommit 與完整的 run_telemetry 摘要", () => {
    const html = renderToStaticMarkup(
      <WorkTelemetryPanel
        workId="work-fail-1"
        telemetry={telemetry}
        loading={false}
        onOpenTranscript={noop}
      />,
    );

    expect(html).toContain("commit abcdef1");
    expect(html).toContain('title="abcdef1234567890abcdef1234567890abcdef12"');
    expect(html).toContain("run-telemetry-1");
    expect(html).toContain("ses_workbee_123");
    expect(html).toContain("workbee");
    expect(html).toContain("test-model");
    expect(html).toContain("loop_breaker");
    expect(html).toContain("steps 4/8");
    expect(html).toContain("uncached 1,234");
    expect(html).toContain("duration 3200ms");
    expect(html).toContain("workbee:ses_workbee_123");
  });
});
