import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, FileTerminal, MessageSquareText, RefreshCw, ShieldAlert, X } from "lucide-react";
import { api, ApiError } from "../lib/api";
import {
  EVENT_KIND_LABELS,
  formatBytes,
  formatRelativeTime,
  RISK_LABELS,
  splitComma,
  splitLines,
  STATUS_LABELS,
  toTranscriptRef,
} from "../lib/format";
import type {
  EvidenceOutputPayload,
  ReviewVerdict,
  RiskLevel,
  TelemetryRunSummary,
  TelemetryRunsPayload,
  WorkDetailPayload,
  WorkItemView,
  WorkPriority,
  WorkStatus,
} from "../lib/types";
import { useDialog } from "../lib/useDialog";
import { COMPACT_QUERY, useMediaQuery } from "../lib/useMediaQuery";
import { MarkdownEditor } from "./MarkdownEditor";
import { Sheet } from "./Sheet";

interface WorkInspectorProps {
  projectId: string;
  workId: string;
  latestWorkSummary: WorkItemView | null;
  onClose: () => void;
  onMutated: () => void;
  onUnsavedChange: (unsaved: boolean) => void;
  onNotify: (message: string, isError?: boolean) => void;
  onOpenTranscript?: (sessionRef: string) => void;
}

const VALID_NEXT_STATUSES: Record<WorkStatus, WorkStatus[]> = {
  open: ["open", "in_progress", "blocked", "cancelled"],
  in_progress: ["in_progress", "blocked", "review", "cancelled"],
  blocked: ["blocked", "in_progress", "cancelled"],
  review: ["review", "in_progress", "cancelled"],
  done: ["done"],
  cancelled: ["cancelled"],
};

const VALID_WORK_PRIORITIES: readonly WorkPriority[] = ["low", "normal", "high"];

/** 舊資料可能留下 priority="medium" 這類目前 schema 不接受的值；載入時轉成最接近的合法選項。 */
export function normalizePriority(value: string | null | undefined): WorkPriority {
  if (VALID_WORK_PRIORITIES.includes(value as WorkPriority)) return value as WorkPriority;
  if (value === "urgent" || value === "critical") return "high";
  return "normal";
}

/** 結案引用的證據 ID：證據清單是舊到新排序，這裏取最新 3 筆而不是最舊 3 筆。 */
export function latestEvidenceIds(evidence: readonly { evidenceId: string }[]): string[] {
  return evidence.slice(-3).map((item) => item.evidenceId);
}

export type ContinuityEvidenceKind = "note" | "handoff" | "ruling";

/**
 * 新增證據的 PATCH 內容。刻意不帶 takeover：幫代理補一筆筆記不該把 owner 踢掉，
 * 只有使用者明確按下「接手並儲存」才會送 takeover。
 */
export function buildEvidenceUpdate(input: {
  expectedVersion: number;
  kind: ContinuityEvidenceKind;
  summary: string;
  output: string;
}): {
  expectedVersion: number;
  evidence: Array<{
    kind: ContinuityEvidenceKind;
    summary: string;
    output?: string;
    details?: Record<string, unknown>;
  }>;
} {
  const summary = input.summary.trim();
  const output = input.output.trim();
  const details =
    input.kind === "handoff"
      ? { currentState: output || summary }
      : input.kind === "ruling"
        ? { decision: summary, rationale: output || "透過 SmileWork Studio 記錄" }
        : undefined;
  return {
    expectedVersion: input.expectedVersion,
    evidence: [
      {
        kind: input.kind,
        summary,
        output: output || undefined,
        details,
      },
    ],
  };
}

/** 純顯示區塊：最新交接與局部決策（rulings），與渲染測試共用。 */
export function WorkContinuityPanel({
  handoff,
  rulings,
}: Pick<WorkDetailPayload, "handoff" | "rulings">) {
  return (
    <>
      <div className="evidence-card">
        <strong className="card-heading">最新交接紀錄（handoff）</strong>
        {!handoff ? (
          <span className="field-hint">這筆工作還沒有交接紀錄。</span>
        ) : (
          <>
            <div className="row-between">
              <span>
                <strong>{handoff.actor}</strong>
                {handoff.actorModel ? ` (${handoff.actorModel})` : ""}
              </span>
              <span className="field-hint">{formatRelativeTime(handoff.createdAt)}</span>
            </div>
            <div className="card-text">{handoff.currentState}</div>
            {handoff.decisions.length > 0 && (
              <div className="field-hint">做過的決定：{handoff.decisions.join("；")}</div>
            )}
            {handoff.nextSteps.length > 0 && (
              <div className="field-hint">下一步：{handoff.nextSteps.join("；")}</div>
            )}
            {handoff.unverified.length > 0 && (
              <div className="field-hint">還沒驗證：{handoff.unverified.join("；")}</div>
            )}
          </>
        )}
      </div>

      <div className="evidence-card">
        <strong className="card-heading">局部決策（rulings，{rulings.length} 筆）</strong>
        {rulings.length === 0 ? (
          <span className="field-hint">這筆工作還沒有記錄決策。</span>
        ) : (
          rulings.map((ruling, index) => (
            <div key={`${ruling.createdAt}:${index}`} className="card-text">
              <div className="row-between">
                <span>
                  <strong>{ruling.actor}</strong>
                  {ruling.actorModel ? ` (${ruling.actorModel})` : ""}
                </span>
                <span className="field-hint">{formatRelativeTime(ruling.createdAt)}</span>
              </div>
              <div>{ruling.decision}</div>
              <div className="field-hint">理由：{ruling.rationale}</div>
              {ruling.costIfWrong && (
                <div className="field-hint">錯了會怎樣：{ruling.costIfWrong}</div>
              )}
            </div>
          ))
        )}
      </div>
    </>
  );
}

/** 純顯示區塊：WorkInspector 與渲染測試共用同一份 run_telemetry 呈現。 */
export function WorkTelemetryPanel({
  workId,
  telemetry,
  loading,
  onOpenTranscript,
}: {
  workId: string;
  telemetry: TelemetryRunsPayload | null;
  loading: boolean;
  onOpenTranscript?: (sessionRef: string) => void;
}) {
  const commit = telemetry?.completedCommit ?? null;
  return (
    <section className="field work-telemetry" aria-label={`工作執行遙測：${workId}`}>
      <div className="row-between">
        <strong className="card-heading">執行遙測（run_telemetry）</strong>
        {commit && (
          <span className="mono field-hint" title={commit}>
            commit {commit.slice(0, 7)}
          </span>
        )}
      </div>
      {loading ? (
        <span className="field-hint">正在讀取執行遙測…</span>
      ) : !telemetry || telemetry.runs.length === 0 ? (
        <span className="field-hint">這筆工作尚無執行遙測紀錄。</span>
      ) : (
        <div className="work-telemetry-runs">
          {telemetry.runs.map((run: TelemetryRunSummary) => (
            <div key={run.runId} className="evidence-card work-telemetry-run">
              <div className="row-between">
                <strong className="mono break-anywhere">{run.runId}</strong>
                <span className="tag-pill">{run.stopReason}</span>
              </div>
              <div className="work-telemetry-grid">
                <span>
                  session <code className="mono break-anywhere">{run.sessionId}</code>
                </span>
                <span>harness {run.harness}</span>
                <span>model {run.model}</span>
                <span>
                  steps {run.steps}/{run.maxSteps}
                </span>
                <span>uncached {Math.round(run.uncachedInputTokens).toLocaleString("en-US")}</span>
                <span>duration {run.durationMs}ms</span>
              </div>
              {onOpenTranscript && (
                <button
                  type="button"
                  className="btn btn-sm"
                  data-transcript-ref={toTranscriptRef(run.sessionId, run.harness)}
                  onClick={() => onOpenTranscript(toTranscriptRef(run.sessionId, run.harness))}
                >
                  <MessageSquareText size={13} /> 檢視對話紀錄
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function WorkInspector({
  projectId,
  workId,
  latestWorkSummary,
  onClose,
  onMutated,
  onUnsavedChange,
  onNotify,
  onOpenTranscript,
}: WorkInspectorProps) {
  const [detail, setDetail] = useState<WorkDetailPayload | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryRunsPayload | null>(null);
  const [telemetryLoading, setTelemetryLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const paneRef = useRef<HTMLElement>(null);
  const compact = useMediaQuery(COMPACT_QUERY);
  useDialog(paneRef, compact, onClose);
  const [tab, setTab] = useState<"edit" | "evidence" | "review" | "events">("edit");

  // Editable form fields
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [status, setStatus] = useState<WorkStatus>("open");
  const [owner, setOwner] = useState("");
  const [priority, setPriority] = useState<WorkPriority>("normal");
  const [risk, setRisk] = useState<RiskLevel | "">("medium");
  const [acceptanceText, setAcceptanceText] = useState("");
  const [scopePathsText, setScopePathsText] = useState("");
  const [nonGoalsText, setNonGoalsText] = useState("");
  const [labelsText, setLabelsText] = useState("");
  const [dirty, setDirty] = useState(false);

  const [saving, setSaving] = useState(false);
  const [conflictBanner, setConflictBanner] = useState<string | null>(null);
  const [needsTakeover, setNeedsTakeover] = useState(false);

  // Evidence note composer
  const [evidenceKind, setEvidenceKind] = useState<"note" | "handoff" | "ruling">("note");
  const [evidenceSummary, setEvidenceSummary] = useState("");
  const [evidenceOutput, setEvidenceOutput] = useState("");
  const [outputModal, setOutputModal] = useState<EvidenceOutputPayload | null>(null);

  // Review form
  const [reviewVerdict, setReviewVerdict] = useState<ReviewVerdict>("approve");
  const [reviewNote, setReviewNote] = useState("");
  const [completeNote, setCompleteNote] = useState("");

  const hydrateForm = useCallback((loaded: WorkDetailPayload) => {
    const w = loaded.work;
    setDetail(loaded);
    setTitle(w.title);
    setObjective(w.objective ?? "");
    setStatus(w.status);
    setOwner(w.owner);
    setPriority(normalizePriority(w.priority));
    setRisk(w.risk ?? "");
    setAcceptanceText(w.acceptance.join("\n"));
    setScopePathsText(w.scopePaths.join("\n"));
    setNonGoalsText(w.nonGoals.join("\n"));
    setLabelsText(w.labels.join(", "));
    setDirty(false);
    setConflictBanner(null);
    setNeedsTakeover(false);
  }, []);

  const fetchDetail = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const loaded = await api.getWorkDetail(projectId, workId);
      hydrateForm(loaded);
      setTelemetry(null);
      setTelemetryLoading(true);
      void api
        .listTelemetryRuns({ workId, limit: 50 })
        .then(setTelemetry)
        .catch(() => setTelemetry({ runs: [], completedCommit: null }))
        .finally(() => setTelemetryLoading(false));
    } catch (err) {
      const message = err instanceof Error ? err.message : "讀取工作詳情失敗。";
      setLoadError(message);
      onNotify(message, true);
    } finally {
      setLoading(false);
    }
  }, [projectId, workId, hydrateForm, onNotify]);

  useEffect(() => {
    void fetchDetail();
  }, [fetchDetail]);

  const unsaved = dirty || evidenceSummary.trim() !== "" || evidenceOutput.trim() !== "" || reviewNote.trim() !== "";
  useEffect(() => {
    onUnsavedChange(unsaved);
    return () => onUnsavedChange(false);
  }, [unsaved, onUnsavedChange]);

  // Detect live updates from Agents while user is viewing/editing this work
  const remoteChangedWhileEditing =
    detail !== null &&
    latestWorkSummary !== null &&
    latestWorkSummary.version > detail.work.version;

  useEffect(() => {
    if (remoteChangedWhileEditing && !dirty) {
      void fetchDetail();
    }
  }, [remoteChangedWhileEditing, dirty, fetchDetail]);

  const handleSave = async (takeover = false) => {
    if (!detail) return;
    setSaving(true);
    setConflictBanner(null);
    try {
      await api.updateWork(projectId, workId, {
        expectedVersion: detail.work.version,
        title: title.trim(),
        objective: objective.trim() ? objective : null,
        status: status !== detail.work.status ? status : undefined,
        owner: owner.trim() || undefined,
        priority,
        risk: risk === "" ? null : risk,
        acceptance: splitLines(acceptanceText),
        scopePaths: splitLines(scopePathsText),
        nonGoals: splitLines(nonGoalsText),
        labels: splitComma(labelsText),
        takeover: takeover || undefined,
      });
      onNotify("工作已儲存並同步。");
      await fetchDetail();
      onMutated();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === "VERSION_CONFLICT") {
          setConflictBanner(
            `版本衝突：其他代理已將這筆工作更新至較新版本（${err.message}）。請先載入最新版再套用修改，以免覆蓋代理進度。`,
          );
        } else if (err.code === "WORK_ALREADY_CLAIMED") {
          setNeedsTakeover(true);
          setConflictBanner(
            `這筆工作目前由「${detail.work.owner}」進行中。若確認要介入修改，請點選「接手並強制儲存」。`,
          );
        } else {
          setConflictBanner(`${err.message}${err.nextAction ? ` — ${err.nextAction}` : ""}`);
        }
      } else {
        setConflictBanner(err instanceof Error ? err.message : "儲存失敗。");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleAddEvidence = async () => {
    if (!detail || !evidenceSummary.trim()) return;
    setSaving(true);
    setConflictBanner(null);
    try {
      await api.updateWork(
        projectId,
        workId,
        buildEvidenceUpdate({
          expectedVersion: detail.work.version,
          kind: evidenceKind,
          summary: evidenceSummary,
          output: evidenceOutput,
        }),
      );
      setEvidenceSummary("");
      setEvidenceOutput("");
      onNotify("已寫入證據紀錄。");
      await fetchDetail();
      onMutated();
    } catch (err) {
      setConflictBanner(
        err instanceof ApiError
          ? `${err.message}${err.nextAction ? ` — ${err.nextAction}` : ""}`
          : "連線失敗，內容已保留，請稍後再試。",
      );
    } finally {
      setSaving(false);
    }
  };

  const handleReviewSubmit = async () => {
    if (!detail) return;
    setSaving(true);
    setConflictBanner(null);
    try {
      await api.reviewWork(projectId, workId, {
        expectedVersion: detail.work.version,
        verdict: reviewVerdict,
        note: reviewNote.trim() || undefined,
      });
      setReviewNote("");
      onNotify(`已送出審查結論：${reviewVerdict}`);
      await fetchDetail();
      onMutated();
    } catch (err) {
      setConflictBanner(
        err instanceof ApiError
          ? `${err.message}${err.nextAction ? ` — ${err.nextAction}` : ""}`
          : "連線失敗，內容已保留，請稍後再試。",
      );
    } finally {
      setSaving(false);
    }
  };

  const handleCompleteWork = async () => {
    if (!detail) return;
    setSaving(true);
    setConflictBanner(null);
    try {
      const evidenceIds = latestEvidenceIds(detail.evidence);
      const acceptancePayload = detail.work.acceptance.map((criterion) => ({
        criterion,
        met: true,
        evidenceIds,
      }));
      await api.completeWork(projectId, workId, {
        expectedVersion: detail.work.version,
        acceptance: acceptancePayload,
        note: completeNote.trim() || undefined,
      });
      setCompleteNote("");
      onNotify("工作已結案完成。");
      await fetchDetail();
      onMutated();
    } catch (err) {
      setConflictBanner(
        err instanceof ApiError
          ? `${err.message}${err.nextAction ? ` — ${err.nextAction}` : ""}`
          : "連線失敗，內容已保留，請稍後再試。",
      );
    } finally {
      setSaving(false);
    }
  };

  const openEvidenceOutput = async (evidenceId: string) => {
    try {
      const payload = await api.getEvidenceOutput(projectId, workId, evidenceId);
      setOutputModal(payload);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "無法讀取證據輸出。", true);
    }
  };

  const paneProps = {
    ref: paneRef,
    className: "inspector-pane",
    role: compact ? "dialog" : undefined,
    "aria-modal": compact || undefined,
    "aria-label": "工作檢視與編輯",
  };

  if (!detail) {
    return (
      <section {...paneProps}>
        <div className="inspector-header">
          <span className="field-hint break-anywhere">{workId}</span>
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            onClick={onClose}
            aria-label="關閉工作面板"
          >
            <X size={16} />
          </button>
        </div>
        <div className="empty-state" role="status">
          {loading ? (
            "讀取工作詳情中…"
          ) : (
            <>
              <strong>無法讀取這筆工作</strong>
              <span className="field-hint">{loadError}</span>
              <button type="button" className="btn" onClick={() => void fetchDetail()}>
                <RefreshCw size={14} /> 重新讀取
              </button>
            </>
          )}
        </div>
      </section>
    );
  }

  const w = detail.work;
  const allowedStatuses = VALID_NEXT_STATUSES[w.status] ?? [w.status];

  return (
    <section {...paneProps}>
      <div className="inspector-header">
        <div className="inspector-heading">
          <div className="inline-wrap">
            <span className={`badge status-${w.status}`}>{STATUS_LABELS[w.status]}</span>
            {w.risk && <span className={`badge risk-${w.risk}`}>{RISK_LABELS[w.risk]}</span>}
            <span className="mono field-hint break-anywhere">
              v{w.version} · {w.id}
            </span>
            {w.completedCommit && (
              <span className="mono field-hint" title={w.completedCommit}>
                commit {w.completedCommit.slice(0, 7)}
              </span>
            )}
          </div>
          <h2 className="inspector-title">{w.title}</h2>
          <div className="field-hint">
            負責人：<strong>{w.owner}</strong> · 更新於 {formatRelativeTime(w.updatedAt)}
            {w.baseCommit ? ` · base ${w.baseCommit.slice(0, 7)}` : ""}
          </div>
        </div>

        <button
          type="button"
          className="btn btn-ghost btn-icon btn-sm"
          onClick={onClose}
          aria-label="關閉工作面板"
        >
          <X size={16} />
        </button>
      </div>

      <div className="inspector-tabs" role="group" aria-label="工作面板分頁">
        <button
          type="button"
          className={`inspector-tab ${tab === "edit" ? "active" : ""}`}
          aria-pressed={tab === "edit"}
          onClick={() => setTab("edit")}
        >
          編輯與規格{dirty ? " •" : ""}
        </button>
        <button
          type="button"
          className={`inspector-tab ${tab === "evidence" ? "active" : ""}`}
          aria-pressed={tab === "evidence"}
          onClick={() => setTab("evidence")}
        >
          證據 ({detail.evidence.length})
        </button>
        <button
          type="button"
          className={`inspector-tab ${tab === "review" ? "active" : ""}`}
          aria-pressed={tab === "review"}
          onClick={() => setTab("review")}
        >
          審查與結案
        </button>
        <button
          type="button"
          className={`inspector-tab ${tab === "events" ? "active" : ""}`}
          aria-pressed={tab === "events"}
          onClick={() => setTab("events")}
        >
          事件 ({detail.events.length})
        </button>
      </div>

      <div className="inspector-scroll">
        {remoteChangedWhileEditing && dirty && latestWorkSummary && (
          <div className="banner banner-warning" role="alert">
            <div className="banner-text">
              <AlertTriangle size={16} />
              <span>
                <strong>{latestWorkSummary.owner}</strong> 剛剛把這筆工作更新為{" "}
                <strong className="mono">v{latestWorkSummary.version}</strong>（狀態：
                {STATUS_LABELS[latestWorkSummary.status]}）。你的本機編輯尚未儲存。
              </span>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => void fetchDetail()}>
              <RefreshCw size={12} /> 載入最新版
            </button>
          </div>
        )}

        {conflictBanner && (
          <div className="banner banner-error" role="alert">
            <div className="banner-text">
              <ShieldAlert size={16} />
              <span>{conflictBanner}</span>
            </div>
            <div className="banner-actions">
              <button type="button" className="btn btn-sm" onClick={() => void fetchDetail()}>
                重載
              </button>
              {needsTakeover && (
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() => void handleSave(true)}
                >
                  接手並儲存
                </button>
              )}
            </div>
          </div>
        )}

        {tab === "edit" && (
          <>
            <label className="field">
              <span className="field-label">標題</span>
              <input
                className="input"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setDirty(true);
                }}
              />
            </label>

            <div className="field-grid">
              <label className="field">
                <span className="field-label">狀態</span>
                <select
                  className="select"
                  value={status}
                  onChange={(e) => {
                    setStatus(e.target.value as WorkStatus);
                    setDirty(true);
                  }}
                >
                  {allowedStatuses.map((s) => (
                    <option key={s} value={s}>
                      {STATUS_LABELS[s]}（{s}）
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span className="field-label">負責人</span>
                <input
                  className="input"
                  value={owner}
                  onChange={(e) => {
                    setOwner(e.target.value);
                    setDirty(true);
                  }}
                />
              </label>

              <label className="field">
                <span className="field-label">風險等級</span>
                <select
                  className="select"
                  value={risk}
                  onChange={(e) => {
                    setRisk(e.target.value as RiskLevel | "");
                    setDirty(true);
                  }}
                >
                  <option value="">未指定</option>
                  <option value="low">低風險（low）</option>
                  <option value="medium">中風險（medium）</option>
                  <option value="high">高風險（high）</option>
                </select>
              </label>

              <label className="field">
                <span className="field-label">優先級</span>
                <select
                  className="select"
                  value={priority}
                  onChange={(e) => {
                    setPriority(e.target.value as WorkPriority);
                    setDirty(true);
                  }}
                >
                  <option value="high">高（high）</option>
                  <option value="normal">一般（normal）</option>
                  <option value="low">低（low）</option>
                </select>
                {!VALID_WORK_PRIORITIES.includes(w.priority as WorkPriority) && (
                  <span className="field-hint">
                    舊資料的優先級「{w.priority}」不在目前選項內，儲存時會轉為「{priority}」。
                  </span>
                )}
              </label>
            </div>

            <MarkdownEditor
              label="目標說明"
              value={objective}
              initialMode={w.objective ? "preview" : "edit"}
              maxLength={4000}
              placeholder="清楚描述這個工作要達成什麼結果…"
              onChange={(next) => {
                setObjective(next);
                setDirty(true);
              }}
            />

            <label className="field">
              <span className="field-label">驗收條件（每行一條）</span>
              <textarea
                className="textarea"
                rows={4}
                value={acceptanceText}
                onChange={(e) => {
                  setAcceptanceText(e.target.value);
                  setDirty(true);
                }}
              />
            </label>

            <label className="field">
              <span className="field-label">允許修改範圍（scopePaths，每行一條）</span>
              <textarea
                className="textarea mono"
                rows={3}
                value={scopePathsText}
                onChange={(e) => {
                  setScopePathsText(e.target.value);
                  setDirty(true);
                }}
              />
            </label>

            <label className="field">
              <span className="field-label">不做的事（nonGoals，每行一條）</span>
              <textarea
                className="textarea"
                rows={2}
                value={nonGoalsText}
                onChange={(e) => {
                  setNonGoalsText(e.target.value);
                  setDirty(true);
                }}
              />
            </label>

            <label className="field">
              <span className="field-label">標籤（逗號分隔）</span>
              <input
                className="input"
                value={labelsText}
                onChange={(e) => {
                  setLabelsText(e.target.value);
                  setDirty(true);
                }}
              />
            </label>

            {detail.relatedKnowledge.length > 0 && (
              <div className="field">
                <span className="field-label">自動關聯的知識決定與陷阱</span>
                {detail.relatedKnowledge.map((k) => (
                  <div key={k.knowledgeId} className="evidence-card">
                    <div className="card-heading">
                      [{k.type}] {k.title}
                    </div>
                    <div className="field-hint">{k.description}</div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {tab === "evidence" && (
          <>
            <WorkTelemetryPanel
              workId={workId}
              telemetry={telemetry}
              loading={telemetryLoading}
              onOpenTranscript={onOpenTranscript}
            />

            <WorkContinuityPanel handoff={detail.handoff} rulings={detail.rulings} />

            <div className="evidence-card">
              <strong className="card-heading">新增交接、決策或筆記</strong>
              <div className="field-grid">
                <select
                  className="select"
                  aria-label="證據類型"
                  value={evidenceKind}
                  onChange={(e) =>
                    setEvidenceKind(e.target.value as "note" | "handoff" | "ruling")
                  }
                >
                  <option value="note">一般筆記（note）</option>
                  <option value="handoff">交接紀錄（handoff）</option>
                  <option value="ruling">局部決策（ruling）</option>
                </select>
                <input
                  className="input"
                  aria-label="摘要說明"
                  placeholder="摘要說明（必填）"
                  value={evidenceSummary}
                  onChange={(e) => setEvidenceSummary(e.target.value)}
                />
              </div>
              <textarea
                className="textarea"
                rows={2}
                aria-label="補充細節"
                placeholder="補充細節、交接現況或決策理由（選填）"
                value={evidenceOutput}
                onChange={(e) => setEvidenceOutput(e.target.value)}
              />
              <div className="actions-end">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={saving || !evidenceSummary.trim()}
                  onClick={() => void handleAddEvidence()}
                >
                  寫入證據
                </button>
              </div>
            </div>

            {detail.evidence.length === 0 ? (
              <div className="empty-state">尚未留下任何證據或驗證輸出。</div>
            ) : (
              detail.evidence.map((ev) => (
                <div key={ev.evidenceId} className="evidence-card">
                  <div className="row-between">
                    <div className="inline-wrap">
                      <span
                        className={`badge ${
                          ev.serverIssued
                            ? ev.exitCode === 0
                              ? "status-done"
                              : "status-blocked"
                            : "status-open"
                        }`}
                      >
                        {ev.serverIssued ? "伺服器驗證" : ev.kind}
                      </span>
                      <strong>{ev.actor}</strong>
                      {ev.exitCode !== null && (
                        <span className="mono field-hint">exit {ev.exitCode}</span>
                      )}
                      {ev.durationMs !== null && (
                        <span className="mono field-hint">{ev.durationMs}ms</span>
                      )}
                    </div>
                    <span className="field-hint">{formatRelativeTime(ev.createdAt)}</span>
                  </div>

                  <div className="card-text">{ev.summary}</div>

                  {ev.command && (
                    <div className="mono field-hint break-anywhere">
                      $ {ev.command}
                    </div>
                  )}

                  {ev.output && <pre className="code-block">{ev.output}</pre>}

                  {ev.outputPath && (
                    <div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void openEvidenceOutput(ev.evidenceId)}
                      >
                        <FileTerminal size={13} /> 檢視完整輸出檔
                      </button>
                    </div>
                  )}
                </div>
              ))
            )}
          </>
        )}

        {tab === "review" && (
          <>
            {w.review && (
              <div
                className={`banner ${
                  w.review.verdict === "approve"
                    ? "banner-success"
                    : w.review.verdict === "reject"
                      ? "banner-error"
                      : "banner-warning"
                }`}
              >
                <div>
                  <strong>
                    最近審查：{w.review.verdict}（審查者 {w.review.reviewer}）
                  </strong>
                  {w.review.note && <div className="card-text">{w.review.note}</div>}
                </div>
              </div>
            )}

            <div className="evidence-card">
              <strong className="card-heading">記錄審查結論</strong>
              <span className="field-hint">
                高風險工作需要非負責人（owner ≠ 審查者）的 approve 才能結案。
              </span>
              <select
                className="select"
                aria-label="審查結論"
                value={reviewVerdict}
                onChange={(e) => setReviewVerdict(e.target.value as ReviewVerdict)}
              >
                <option value="approve">核准（approve）</option>
                <option value="concerns">有疑慮（concerns）</option>
                <option value="reject">退回重改（reject）</option>
              </select>
              <textarea
                className="textarea"
                rows={3}
                aria-label="審查意見"
                placeholder="寫下審查意見、風險說明或需要修正的地方…"
                value={reviewNote}
                onChange={(e) => setReviewNote(e.target.value)}
              />
              <div className="actions-end">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={saving}
                  onClick={() => void handleReviewSubmit()}
                >
                  送出審查結論
                </button>
              </div>
            </div>

            {w.status !== "done" && w.status !== "cancelled" && (
              <div className="evidence-card">
                <strong className="card-heading">結案工作（work_complete）</strong>
                <span className="field-hint">
                  系統會依風險等級自動驗證所有閘門（驗收條件、伺服器驗證證據與 diff 檢查）。
                </span>
                <textarea
                  className="textarea"
                  rows={2}
                  aria-label="結案備註"
                  placeholder="結案備註（選填）"
                  value={completeNote}
                  onChange={(e) => setCompleteNote(e.target.value)}
                />
                <div className="actions-end">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={saving}
                    onClick={() => void handleCompleteWork()}
                  >
                    <CheckCircle2 size={14} /> 嘗試結案
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {tab === "events" && (
          <>
            {detail.events.map((ev) => (
              <div key={ev.eventId} className="evidence-card">
                <div className="event-row-top">
                  <strong>
                    {ev.actor}
                    {ev.actorModel ? ` (${ev.actorModel})` : ""}
                  </strong>
                  <span className="field-hint">
                    #{ev.sequence} · {formatRelativeTime(ev.createdAt)}
                  </span>
                </div>
                <div className="card-text">
                  {EVENT_KIND_LABELS[ev.kind] ?? ev.kind}
                  {ev.summary ? ` — ${ev.summary}` : ""}
                </div>
              </div>
            ))}

            <details>
              <summary className="field-label">
                檢視代理讀取用的完整 Brief 原文
              </summary>
              <pre className="code-block">
                {detail.brief}
              </pre>
            </details>
          </>
        )}
      </div>

      {tab === "edit" && (
        <div className="inspector-footer">
          <span className="field-hint">
            {dirty ? "有未儲存的修改" : `與資料庫同步中（v${w.version}）`}
          </span>
          <div className="footer-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={!dirty || saving}
              onClick={() => hydrateForm(detail)}
            >
              還原變更
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!dirty || saving}
              onClick={() => void handleSave(false)}
            >
              {saving ? "儲存中…" : "儲存修改"}
            </button>
          </div>
        </div>
      )}

      {outputModal && (
        <Sheet
          wide
          label="驗證輸出"
          title={
            <>
              <strong>{outputModal.summary}</strong>
              <div className="mono field-hint break-anywhere">
                {outputModal.command ?? "verify_run"} · {formatBytes(outputModal.totalBytes)}
                {outputModal.truncated ? "（僅顯示尾端 512 KB）" : ""}
              </div>
            </>
          }
          onClose={() => setOutputModal(null)}
        >
          <pre className="code-block code-block-tall">
            {outputModal.content || "（無輸出內容）"}
          </pre>
        </Sheet>
      )}
    </section>
  );
}
