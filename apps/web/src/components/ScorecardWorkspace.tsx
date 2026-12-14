import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { api } from "../lib/api";
import { toTranscriptRef } from "../lib/format";
import type {
  ScoreReport,
  ScoreRole,
  ScoreSlice,
  TelemetryRunSummary,
  TelemetryRunsPayload,
} from "../lib/types";

const WORKER_GROUP_FIELDS = ["harness", "model", "profile", "promptPrefixHash"] as const;
const ORCHESTRATOR_GROUP_FIELDS = ["createdBy", "createdByModel", "planId"] as const;
const DEFAULT_WORKER_GROUPS = ["harness", "model", "profile"];
const DEFAULT_ORCHESTRATOR_GROUPS = ["createdBy"];
const WINDOWS = [
  { value: "all", label: "全部" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
] as const;

const GROUP_LABELS: Record<string, string> = {
  harness: "harness",
  model: "model",
  profile: "profile",
  promptPrefixHash: "promptPrefixHash",
  createdBy: "createdBy",
  createdByModel: "createdByModel",
  planId: "planId",
};

type WindowValue = (typeof WINDOWS)[number]["value"];

interface ScorecardWorkspaceProps {
  projectId: string | null;
  refreshSignal: number;
  onOpenWork: (projectId: string, workId: string) => void;
  onOpenTranscript: (sessionRef: string) => void;
  onNotify: (message: string, isError?: boolean) => void;
}

export interface ScorecardViewProps {
  report: ScoreReport | null;
  loading: boolean;
  error: string | null;
  selectedSliceKey: string | null;
  selectedWorkId: string | null;
  telemetry: TelemetryRunsPayload | null;
  telemetryLoading: boolean;
  onSelectSlice: (key: string) => void;
  onSelectWork: (workId: string) => void;
  onOpenWork: (workId: string) => void;
  onOpenTranscript: (sessionRef: string) => void;
}

/** 只要求最低限度的欄位，讓 api 與渲染測試的假資料都能直接傳進來。 */
export interface WorkProjectLookup {
  listProjects: () => Promise<{ projects: Array<{ projectId: string }> }>;
  listWorks: (
    projectId: string,
    params: { status?: string; search?: string },
  ) => Promise<{ items: Array<{ id: string }> }>;
}

/**
 * 找出工作真正所屬的專案：先看遙測紀錄帶的 projectId；沒有遙測紀錄時逐專案搜尋工作清單，
 * 避免用目前選取的專案去開跨專案的工作（會開錯專案或找不到工作）。
 */
export async function resolveWorkProjectId(
  workId: string,
  telemetry: TelemetryRunsPayload | null,
  lookup: WorkProjectLookup,
): Promise<string | null> {
  const run = telemetry?.runs.find((item) => item.workId === workId);
  if (run?.projectId) return run.projectId;

  const { projects } = await lookup.listProjects();
  for (const project of projects) {
    const { items } = await lookup.listWorks(project.projectId, {
      status: "all",
      search: workId,
    });
    if (items.some((item) => item.id === workId)) return project.projectId;
  }
  return null;
}

function formatScore(value: number | null): string {
  return value === null ? "—" : value.toFixed(1);
}

function formatTokens(value: number | null): string {
  return value === null ? "—" : Math.round(value).toLocaleString("en-US");
}

function shortDimensionLabel(label: string): string {
  return label.split("（")[0] ?? label;
}

function sliceTitle(slice: ScoreSlice): string {
  const entries = Object.entries(slice.labels).filter(([, value]) => value !== null);
  if (entries.length === 0) return "全部";
  return entries.map(([key, value]) => `${GROUP_LABELS[key] ?? key}=${value}`).join(" · ");
}

function TelemetryPanel({
  workId,
  telemetry,
  loading,
  onOpenWork,
  onOpenTranscript,
}: {
  workId: string;
  telemetry: TelemetryRunsPayload | null;
  loading: boolean;
  onOpenWork: (workId: string) => void;
  onOpenTranscript: (sessionRef: string) => void;
}) {
  const runForWork = telemetry?.runs.find((run) => run.workId === workId);
  const completedCommit = telemetry?.completedCommit ?? runForWork?.completedCommit ?? null;
  return (
    <section className="telemetry-panel" aria-label={`執行遙測：${workId}`}>
      <div className="telemetry-panel-head">
        <strong className="mono break-anywhere">{workId}</strong>
        <div className="inline-wrap">
          {completedCommit && (
            <span className="mono field-hint" title={completedCommit}>
              commit {completedCommit.slice(0, 7)}
            </span>
          )}
          <button type="button" className="btn btn-sm" onClick={() => onOpenWork(workId)}>
            開啟工作詳情
          </button>
        </div>
      </div>
      {loading ? (
        <div className="field-hint">正在讀取執行遙測…</div>
      ) : !telemetry || telemetry.runs.length === 0 ? (
        <div className="field-hint">這筆工作沒有 run_telemetry 紀錄。</div>
      ) : (
        <div className="telemetry-runs">
          {telemetry.runs.map((run: TelemetryRunSummary) => (
            <article key={run.runId} className="telemetry-run">
              <div className="row-between">
                <strong className="mono break-anywhere">{run.runId}</strong>
                <span className="tag-pill">{run.stopReason}</span>
              </div>
              <div className="telemetry-run-grid">
                <span>
                  session <code className="mono break-anywhere">{run.sessionId}</code>
                </span>
                <span>harness {run.harness}</span>
                <span>model {run.model}</span>
                <span>
                  {/* WorkBee v0.4.0 用 max_steps === 0 表示不限步數，顯示成 ∞ 而不是 /0。 */}
                  steps {run.steps}/{run.maxSteps === 0 ? "∞" : run.maxSteps}
                </span>
                <span>uncached {formatTokens(run.uncachedInputTokens)}</span>
                <span>duration {run.durationMs}ms</span>
              </div>
              <div className="actions-end">
                <button
                  type="button"
                  className="btn btn-sm"
                  data-transcript-ref={toTranscriptRef(run.sessionId, run.harness)}
                  onClick={() => onOpenTranscript(toTranscriptRef(run.sessionId, run.harness))}
                >
                  檢視對話紀錄
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

/** 純顯示視圖：方便以 renderToStaticMarkup 驗證下鑽結果，不依賴 API 或瀏覽器狀態。 */
export function ScorecardView({
  report,
  loading,
  error,
  selectedSliceKey,
  selectedWorkId,
  telemetry,
  telemetryLoading,
  onSelectSlice,
  onSelectWork,
  onOpenWork,
  onOpenTranscript,
}: ScorecardViewProps) {
  const selectedSlice = report?.slices.find((slice) => slice.key === selectedSliceKey) ?? null;

  if (error) {
    return (
      <div className="empty-state" role="alert">
        <strong>無法載入評分報告</strong>
        <span className="field-hint">{error}</span>
      </div>
    );
  }
  if (loading || report === null) {
    return <div className="empty-state">正在讀取評分報告…</div>;
  }
  if (report.slices.length === 0) {
    return (
      <div className="empty-state">
        <strong>目前沒有符合條件的評分切片</strong>
        <span className="field-hint">試著放寬時間區間或改成全部專案。</span>
      </div>
    );
  }

  return (
    <div className="scorecard-body">
      <div className="scorecard-summary">
        <span className="field-hint">
          {report.role === "worker" ? "Worker 子代理" : "Orchestrator 主代理"} ·{" "}
          {report.slices.length} 個切片 · 產生於 {new Date(report.generatedAt).toLocaleString("zh-TW")}
        </span>
      </div>

      <div className="score-slices" role="group" aria-label="評分切片">
        {report.slices.map((slice) => (
          <button
            key={slice.key}
            type="button"
            data-score-slice={slice.key}
            className={`score-slice ${selectedSliceKey === slice.key ? "selected" : ""}`}
            aria-pressed={selectedSliceKey === slice.key}
            onClick={() => onSelectSlice(slice.key)}
          >
            <span className="score-slice-head">
              <strong className="score-slice-label">{sliceTitle(slice)}</strong>
              <span className="score-value">{formatScore(slice.score)}</span>
              <span className="field-hint">n={slice.sampleSize}</span>
              {slice.lowSample && (
                <span className="badge score-low-sample">低樣本 (&lt;5)</span>
              )}
            </span>
            <span className="score-dimensions">
              {slice.dimensions.map((dimension) => (
                <span
                  key={dimension.key}
                  className="score-dimension"
                  title={`${dimension.label}（權重 ${dimension.weight}）`}
                >
                  {shortDimensionLabel(dimension.label)}{" "}
                  <strong className="mono">{formatScore(dimension.score)}</strong>
                </span>
              ))}
            </span>
            <span className="score-cost mono">
              {report.role === "worker" ? (
                <>
                  單位 uncached tokens {formatTokens(slice.metrics.avgUncachedInputTokensPerPassedWork)}
                </>
              ) : (
                <>
                  計畫單位成本 {formatTokens(slice.metrics.planCostRaw)} · 中位數{" "}
                  {formatTokens(slice.metrics.planCostMedian ?? report.planCostMedian)}
                </>
              )}
            </span>
          </button>
        ))}
      </div>

      {selectedSlice && (
        <section className="score-drilldown" aria-label="切片下鑽">
          <div className="row-between">
            <h3>下鑽分析：{sliceTitle(selectedSlice)}</h3>
            <span className="field-hint">{selectedSlice.drilldown.workIds.length} 筆問題工作</span>
          </div>
          {selectedSlice.drilldown.workIds.length === 0 ? (
            <div className="empty-state">這個切片沒有失敗、loop_breaker 或規格變動的工作。</div>
          ) : (
            <ul className="score-work-list">
              {selectedSlice.drilldown.workIds.map((workId) => (
                <li key={workId}>
                  <button
                    type="button"
                    data-score-work={workId}
                    className={`list-item-btn ${selectedWorkId === workId ? "selected" : ""}`}
                    aria-pressed={selectedWorkId === workId}
                    onClick={() => onSelectWork(workId)}
                  >
                    <span className="mono break-anywhere">{workId}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {selectedSlice.drilldown.truncated && (
            <span className="field-hint">僅顯示前 50 筆工作 ID。</span>
          )}
          {selectedWorkId && (
            <TelemetryPanel
              workId={selectedWorkId}
              telemetry={telemetry}
              loading={telemetryLoading}
              onOpenWork={onOpenWork}
              onOpenTranscript={onOpenTranscript}
            />
          )}
        </section>
      )}
    </div>
  );
}

export function ScorecardWorkspace({
  projectId,
  refreshSignal,
  onOpenWork,
  onOpenTranscript,
  onNotify,
}: ScorecardWorkspaceProps) {
  const [role, setRole] = useState<ScoreRole>("worker");
  const [windowValue, setWindowValue] = useState<WindowValue>("all");
  const [scope, setScope] = useState<"current" | "all">("current");
  const [workerGroups, setWorkerGroups] = useState<string[]>(DEFAULT_WORKER_GROUPS);
  const [orchestratorGroups, setOrchestratorGroups] = useState<string[]>(
    DEFAULT_ORCHESTRATOR_GROUPS,
  );
  const [compareA, setCompareA] = useState("");
  const [compareB, setCompareB] = useState("");
  const [report, setReport] = useState<ScoreReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedSliceKey, setSelectedSliceKey] = useState<string | null>(null);
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryRunsPayload | null>(null);
  const [telemetryLoading, setTelemetryLoading] = useState(false);

  const activeFields = role === "worker" ? WORKER_GROUP_FIELDS : ORCHESTRATOR_GROUP_FIELDS;
  const selectedGroups = role === "worker" ? workerGroups : orchestratorGroups;
  const groupByKey = selectedGroups.join(",");
  const compareKey = `${compareA.trim()}|${compareB.trim()}`;

  const loadReport = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setReport(
        await api.getScores({
          role,
          projectId: scope === "current" ? projectId ?? undefined : undefined,
          since: windowValue === "all" ? undefined : windowValue,
          groupBy: selectedGroups,
          comparePrefix:
            role === "worker" && compareA.trim() && compareB.trim()
              ? [compareA.trim(), compareB.trim()]
              : undefined,
        }),
      );
    } catch (err) {
      setReport(null);
      setError(err instanceof Error ? err.message : "讀取評分報告失敗。");
    } finally {
      setLoading(false);
    }
    // selectedGroups 的內容用 groupByKey 表示，避免每次 render 都重新請求。
  }, [role, scope, projectId, windowValue, groupByKey, compareKey]);

  useEffect(() => {
    void loadReport();
  }, [loadReport, refreshSignal]);

  useEffect(() => {
    setSelectedSliceKey(null);
    setSelectedWorkId(null);
  }, [role, scope, projectId, windowValue, groupByKey, compareKey]);

  useEffect(() => {
    if (!selectedWorkId) {
      setTelemetry(null);
      setTelemetryLoading(false);
      return;
    }
    let cancelled = false;
    setTelemetryLoading(true);
    void api
      .listTelemetryRuns({ workId: selectedWorkId, limit: 50 })
      .then((payload) => {
        if (!cancelled) setTelemetry(payload);
      })
      .catch(() => {
        if (!cancelled) setTelemetry({ runs: [], completedCommit: null });
      })
      .finally(() => {
        if (!cancelled) setTelemetryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedWorkId]);

  const toggleGroup = (field: string) => {
    const next = selectedGroups.includes(field)
      ? selectedGroups.filter((item) => item !== field)
      : [...selectedGroups, field];
    if (role === "worker") setWorkerGroups(next);
    else setOrchestratorGroups(next);
  };

  const openWork = async (workId: string) => {
    try {
      const targetProject = await resolveWorkProjectId(workId, telemetry, api);
      if (!targetProject) {
        onNotify("找不到這筆工作所屬的專案。", true);
        return;
      }
      onOpenWork(targetProject, workId);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "開啟工作失敗。", true);
    }
  };

  return (
    <div className="workspace scorecard-workspace">
      <div className="workspace-toolbar scorecard-toolbar">
        <div className="toolbar-row">
          <div className="segmented" role="group" aria-label="評分視角">
            <button
              type="button"
              className={role === "worker" ? "active" : ""}
              aria-pressed={role === "worker"}
              onClick={() => setRole("worker")}
            >
              Worker 子代理
            </button>
            <button
              type="button"
              className={role === "orchestrator" ? "active" : ""}
              aria-pressed={role === "orchestrator"}
              onClick={() => setRole("orchestrator")}
            >
              Orchestrator 主代理
            </button>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void loadReport()}
            aria-label="重新載入評分"
          >
            <RefreshCw size={13} /> 重整
          </button>
        </div>

        <div className="scorecard-filters">
          <label className="field">
            <span className="field-label">時間區間</span>
            <select
              className="select"
              value={windowValue}
              onChange={(event) => setWindowValue(event.target.value as WindowValue)}
            >
              {WINDOWS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">專案範圍</span>
            <select
              className="select"
              value={scope}
              onChange={(event) => setScope(event.target.value as "current" | "all")}
            >
              <option value="current">僅目前專案</option>
              <option value="all">全部專案</option>
            </select>
          </label>
          <div className="field">
            <span className="field-label">分組欄位</span>
            <div className="score-group-toggles">
              {activeFields.map((field) => (
                <label key={field} className="check-label">
                  <input
                    type="checkbox"
                    checked={selectedGroups.includes(field)}
                    onChange={() => toggleGroup(field)}
                  />
                  {field}
                </label>
              ))}
            </div>
            <span className="field-hint">未勾選時使用該視角的預設分組。</span>
          </div>
          {role === "worker" && (
            <div className="field score-compare">
              <span className="field-label">A/B 前綴對照</span>
              <div className="inline-wrap">
                <input
                  className="input mono"
                  aria-label="比較前綴 A"
                  placeholder="前綴 A"
                  value={compareA}
                  onChange={(event) => setCompareA(event.target.value)}
                />
                <input
                  className="input mono"
                  aria-label="比較前綴 B"
                  placeholder="前綴 B"
                  value={compareB}
                  onChange={(event) => setCompareB(event.target.value)}
                />
              </div>
              {((compareA.trim() && !compareB.trim()) || (!compareA.trim() && compareB.trim())) && (
                <span className="field-hint score-compare-hint">
                  <AlertTriangle size={12} /> 需填寫兩組前綴才會套用對照。
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      <ScorecardView
        report={report}
        loading={loading}
        error={error}
        selectedSliceKey={selectedSliceKey}
        selectedWorkId={selectedWorkId}
        telemetry={telemetry}
        telemetryLoading={telemetryLoading}
        onSelectSlice={(key) => {
          setSelectedSliceKey(key);
          setSelectedWorkId(null);
        }}
        onSelectWork={setSelectedWorkId}
        onOpenWork={(workId) => void openWork(workId)}
        onOpenTranscript={onOpenTranscript}
      />
    </div>
  );
}
