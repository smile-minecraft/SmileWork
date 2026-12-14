// 需要 apps/web 的前端依賴。根目錄的 bun test 不會安裝它們，所以檔名不用 .test，
// 改由 apps/web 的 test 指令明確指定執行。
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveAgents, isClosedWorkStatus } from "../../src/components/LiveAgents";
import { ScorecardView, resolveWorkProjectId } from "../../src/components/ScorecardWorkspace";
import {
  WorkContinuityPanel,
  WorkTelemetryPanel,
  buildEvidenceUpdate,
  latestEvidenceIds,
  normalizePriority,
} from "../../src/components/WorkInspector";
import {
  TranscriptHitList,
  TranscriptSessionView,
  TranscriptsWorkspace,
  sessionSourceLabel,
} from "../../src/components/TranscriptsWorkspace";
import { toTranscriptRef } from "../../src/lib/format";
import type {
  LiveAgentsSnapshot,
  ScoreReport,
  TelemetryRunSummary,
  TelemetryRunsPayload,
  TranscriptSearchPayload,
  TranscriptSessionPayload,
} from "../../src/lib/types";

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

describe("TranscriptsWorkspace 對齊後端回應契約", () => {
  // 真實 GET /api/transcripts/search 的 data：results 陣列，命中文字在 text（不是 hits／snippet）。
  const searchPayload: TranscriptSearchPayload = {
    query: "驗證閘門",
    count: 1,
    results: [
      {
        source: "workbee",
        sessionRef: "workbee:ses_abc123",
        projectPath: "/repo/SmileWork",
        turn: 4,
        role: "assistant",
        text: "…[驗證閘門] 收緊了 scopePaths 的檢查…",
        at: "2026-12-05T00:00:02.000Z",
      },
    ],
    hasMore: false,
    indexing: false,
    filters: { source: "workbee", project: "/repo/SmileWork", since: null, limit: 30 },
    index: {
      ready: true,
      building: false,
      started: true,
      lastIndexedAt: "2026-12-05T00:00:00.000Z",
      sessions: 3,
    },
    warnings: [{ source: "claude", message: "無法解析", occurrences: 2 }],
  };

  // 真實 GET /api/transcripts/session 的 data：訊息在 entries（不是 turns）。
  const sessionPayload: TranscriptSessionPayload = {
    sessionRef: "workbee:ses_abc123",
    source: "workbee",
    projectPath: "/repo/SmileWork",
    fromTurn: 1,
    maxTurns: 15,
    maxChars: 30000,
    entries: [
      { turn: 1, role: "user", text: "請修掉白屏", at: "2026-12-05T00:00:01.000Z" },
      {
        turn: 2,
        role: "tool",
        text: "read_file",
        toolName: "read_file",
        at: "2026-12-05T00:00:02.000Z",
      },
    ],
    returnedChars: 32,
    truncated: true,
    truncatedBy: "turns",
    nextTurn: 3,
  };

  test("命中清單讀 results[].text，不再讀不存在的 snippet", () => {
    const html = renderToStaticMarkup(
      <TranscriptHitList
        results={searchPayload.results}
        activeSessionRef={null}
        emptyMessage="找不到符合關鍵字的對話片段。"
        onOpen={noop}
      />,
    );

    expect(html).toContain("workbee · #4 (assistant)");
    expect(html).toContain("[驗證閘門] 收緊了 scopePaths 的檢查");
    expect(html).not.toContain("undefined");
  });

  test("對話視圖讀 entries，並提供後續回合載入", () => {
    const html = renderToStaticMarkup(
      <TranscriptSessionView
        session={sessionPayload}
        loadingMore={false}
        onBack={noop}
        onLoadMore={noop}
      />,
    );

    expect(html).toContain("workbee 對話紀錄");
    expect(html).toContain("workbee:ses_abc123");
    expect(html).toContain("請修掉白屏");
    expect(html).toContain("(read_file)");
    expect(html).toContain("載入後續回合（從 #3）");
    expect(html).not.toContain("undefined");
  });

  test("搜尋結果為空時區分索引狀態，不亂講找不到", () => {
    const html = renderToStaticMarkup(
      <TranscriptHitList
        results={[]}
        activeSessionRef={null}
        emptyMessage="對話索引尚未建立，請先執行一次 transcripts index 後再搜尋。"
        onOpen={noop}
      />,
    );

    expect(html).toContain("對話索引尚未建立");
    expect(html).not.toContain("找不到符合關鍵字的對話片段。");
  });

  test("來源下拉選單補上 workbee 選項", () => {
    const html = renderToStaticMarkup(
      <TranscriptsWorkspace projectPath="/repo/SmileWork" onNotify={noop} />,
    );

    expect(html).toContain('<option value="workbee">WorkBee</option>');
  });

  test("後端沒帶 source 時退回 sessionRef 的來源前綴", () => {
    expect(sessionSourceLabel({ sessionRef: "codex:ses_1" })).toBe("codex");
    expect(sessionSourceLabel({ source: "pi", sessionRef: "codex:ses_1" })).toBe("pi");
  });
});

describe("LiveAgents 已結案工作不掛租約過期警示", () => {
  const snapshotFor = (status: "done" | "in_progress"): LiveAgentsSnapshot => {
    const now = Date.now();
    return {
      generatedAt: new Date(now).toISOString(),
      windowMinutes: 30,
      agents: [
        {
          actor: "workbee",
          model: "test-model",
          lastActivityAt: new Date(now).toISOString(),
          tasks: [
            {
              projectId: "proj-1",
              projectName: "SmileWork",
              projectPath: "/repo/SmileWork",
              workId: "work-lease-1",
              title: "租約欄位殘留過去時間的工作",
              status,
              lastActivityAt: new Date(now).toISOString(),
              lastSummary: null,
              workerSessionId: "ses_lease_123",
              worktreePath: "/repo/SmileWork/.worktree/fix/lease",
              leaseExpiresAt: new Date(now - 60_000).toISOString(),
            },
          ],
        },
      ],
    };
  };

  const renderAgents = (status: "done" | "in_progress") =>
    renderToStaticMarkup(
      <LiveAgents
        snapshot={snapshotFor(status)}
        failed={false}
        connectionState="connected"
        selectedWorkId={null}
        onOpenTask={noop}
        onRetry={noop}
        initialExpanded
      />,
    );

  test("已結案（done）不顯示租約已過期與 lease-expired", () => {
    const html = renderAgents("done");

    expect(html).toContain("租約欄位殘留過去時間的工作");
    expect(html).not.toContain("租約已過期");
    expect(html).not.toContain("lease-expired");
    // session 與 worktree 仍要看得到。
    expect(html).toContain("ses_lease_123");
    expect(html).toContain("fix/lease");
  });

  test("未結案（in_progress）租約過期仍顯示紅色警示", () => {
    const html = renderAgents("in_progress");

    expect(html).toContain("租約已過期");
    expect(html).toContain("lease-expired");
  });

  test("isClosedWorkStatus 只認 done 與 cancelled", () => {
    expect(isClosedWorkStatus("done")).toBe(true);
    expect(isClosedWorkStatus("cancelled")).toBe(true);
    expect(isClosedWorkStatus("in_progress")).toBe(false);
    expect(isClosedWorkStatus("blocked")).toBe(false);
    expect(isClosedWorkStatus("open")).toBe(false);
  });
});

describe("WorkInspector 證據、交接與舊資料相容", () => {
  test("新增證據的 PATCH 不帶 takeover，不會把 owner 踢掉", () => {
    const payload = buildEvidenceUpdate({
      expectedVersion: 7,
      kind: "note",
      summary: "補一筆筆記",
      output: "",
    });

    expect("takeover" in payload).toBe(false);
    expect(payload.expectedVersion).toBe(7);
    expect(payload.evidence).toHaveLength(1);
    expect(payload.evidence[0]).toMatchObject({ kind: "note", summary: "補一筆筆記" });
    expect(payload.evidence[0]?.output).toBeUndefined();
    expect(payload.evidence[0]?.details).toBeUndefined();
  });

  test("handoff 與 ruling 帶上後端需要的 details 欄位", () => {
    const handoff = buildEvidenceUpdate({
      expectedVersion: 1,
      kind: "handoff",
      summary: "交接",
      output: "目前進度：修到一半",
    });
    expect(handoff.evidence[0]?.details).toEqual({ currentState: "目前進度：修到一半" });

    const ruling = buildEvidenceUpdate({
      expectedVersion: 1,
      kind: "ruling",
      summary: "結案改取最新 3 筆",
      output: "舊的 slice(0, 3) 取到最舊的",
    });
    expect(ruling.evidence[0]?.details).toEqual({
      decision: "結案改取最新 3 筆",
      rationale: "舊的 slice(0, 3) 取到最舊的",
    });
  });

  test("結案引用最新 3 筆證據，不是最舊 3 筆", () => {
    const evidence = ["ev-1", "ev-2", "ev-3", "ev-4", "ev-5"].map((evidenceId) => ({
      evidenceId,
    }));

    expect(latestEvidenceIds(evidence)).toEqual(["ev-3", "ev-4", "ev-5"]);
  });

  test("畫面顯示最新交接與 rulings 區塊", () => {
    const html = renderToStaticMarkup(
      <WorkContinuityPanel
        handoff={{
          currentState: "已修好 TranscriptsWorkspace 契約，待補測試",
          decisions: ["不改後端 routes.ts"],
          nextSteps: ["補渲染測試"],
          unverified: ["apps/web 測試尚未執行"],
          actor: "workbee",
          actorModel: "test-model",
          createdAt: "2026-12-05T00:00:00.000Z",
        }}
        rulings={[
          {
            decision: "結案改取最新 3 筆證據",
            rationale: "證據清單是舊到新排序",
            costIfWrong: "引用到最舊的證據",
            actor: "workbee",
            actorModel: null,
            createdAt: "2026-12-05T00:00:00.000Z",
          },
        ]}
      />,
    );

    expect(html).toContain("最新交接紀錄（handoff）");
    expect(html).toContain("已修好 TranscriptsWorkspace 契約，待補測試");
    expect(html).toContain("做過的決定：不改後端 routes.ts");
    expect(html).toContain("下一步：補渲染測試");
    expect(html).toContain("還沒驗證：apps/web 測試尚未執行");
    expect(html).toContain("局部決策（rulings，1 筆）");
    expect(html).toContain("結案改取最新 3 筆證據");
    expect(html).toContain("理由：證據清單是舊到新排序");
    expect(html).toContain("錯了會怎樣：引用到最舊的證據");
  });

  test("沒有交接與決策時顯示空狀態而不是整塊消失", () => {
    const html = renderToStaticMarkup(<WorkContinuityPanel handoff={null} rulings={[]} />);

    expect(html).toContain("這筆工作還沒有交接紀錄。");
    expect(html).toContain("這筆工作還沒有記錄決策。");
  });

  test("舊資料 priority=medium 會轉成後端接受的選項", () => {
    expect(normalizePriority("medium")).toBe("normal");
    expect(normalizePriority("high")).toBe("high");
    expect(normalizePriority("low")).toBe("low");
    expect(normalizePriority("critical")).toBe("high");
    expect(normalizePriority(undefined)).toBe("normal");
  });
});

describe("Scorecard 跨專案開啟工作", () => {
  const emptyTelemetry: TelemetryRunsPayload = { runs: [], completedCommit: null };

  test("沒有遙測紀錄時逐專案找出工作真正所屬的專案", async () => {
    const searched: string[] = [];
    const target = await resolveWorkProjectId("work-b-1", emptyTelemetry, {
      listProjects: async () => ({
        projects: [{ projectId: "proj-a" }, { projectId: "proj-b" }],
      }),
      listWorks: async (projectId, params) => {
        searched.push(`${projectId}:${params.search ?? ""}`);
        return { items: projectId === "proj-b" ? [{ id: "work-b-1" }] : [] };
      },
    });

    expect(target).toBe("proj-b");
    expect(searched).toEqual(["proj-a:work-b-1", "proj-b:work-b-1"]);
  });

  test("有遙測紀錄時直接用該筆的 projectId，不再掃專案清單", async () => {
    let listed = false;
    const target = await resolveWorkProjectId(
      "work-a-1",
      { runs: [{ ...baseRun, projectId: "proj-a", workId: "work-a-1" }], completedCommit: null },
      {
        listProjects: async () => {
          listed = true;
          return { projects: [] };
        },
        listWorks: async () => ({ items: [] }),
      },
    );

    expect(target).toBe("proj-a");
    expect(listed).toBe(false);
  });

  test("找不到工作時回 null，交呼叫端提示", async () => {
    const target = await resolveWorkProjectId("work-missing", emptyTelemetry, {
      listProjects: async () => ({ projects: [{ projectId: "proj-a" }] }),
      listWorks: async () => ({ items: [] }),
    });

    expect(target).toBeNull();
  });
});

describe("toTranscriptRef 前綴", () => {
  test("前綴取自 run.harness，沒有 harness 才退回 workbee", () => {
    expect(toTranscriptRef("ses_1", "workbee")).toBe("workbee:ses_1");
    expect(toTranscriptRef("ses_2", "claude")).toBe("claude:ses_2");
    expect(toTranscriptRef("ses_3", "  Codex ")).toBe("codex:ses_3");
    expect(toTranscriptRef("ses_4")).toBe("workbee:ses_4");
    expect(toTranscriptRef("ses_5", null)).toBe("workbee:ses_5");
    // 已經帶前綴的 sessionRef 不重複加前綴。
    expect(toTranscriptRef("claude:ses_6", "workbee")).toBe("claude:ses_6");
  });
});
