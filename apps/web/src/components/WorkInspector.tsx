import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, FileTerminal, RefreshCw, ShieldAlert, X } from "lucide-react";
import { api, ApiError } from "../lib/api";
import {
  EVENT_KIND_LABELS,
  formatBytes,
  formatRelativeTime,
  RISK_LABELS,
  splitComma,
  splitLines,
  STATUS_LABELS,
} from "../lib/format";
import type {
  EvidenceOutputPayload,
  ReviewVerdict,
  RiskLevel,
  WorkDetailPayload,
  WorkItemView,
  WorkPriority,
  WorkStatus,
} from "../lib/types";

interface WorkInspectorProps {
  projectId: string;
  workId: string;
  latestWorkSummary: WorkItemView | null;
  onClose: () => void;
  onMutated: () => void;
  onNotify: (message: string, isError?: boolean) => void;
}

const VALID_NEXT_STATUSES: Record<WorkStatus, WorkStatus[]> = {
  open: ["open", "in_progress", "blocked", "cancelled"],
  in_progress: ["in_progress", "blocked", "review", "cancelled"],
  blocked: ["blocked", "in_progress", "cancelled"],
  review: ["review", "in_progress", "cancelled"],
  done: ["done"],
  cancelled: ["cancelled"],
};

export function WorkInspector({
  projectId,
  workId,
  latestWorkSummary,
  onClose,
  onMutated,
  onNotify,
}: WorkInspectorProps) {
  const [detail, setDetail] = useState<WorkDetailPayload | null>(null);
  const [loading, setLoading] = useState(true);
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
    setPriority((w.priority as WorkPriority) || "normal");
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
    try {
      const loaded = await api.getWorkDetail(projectId, workId);
      hydrateForm(loaded);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "讀取工作詳情失敗。", true);
    } finally {
      setLoading(false);
    }
  }, [projectId, workId, hydrateForm, onNotify]);

  useEffect(() => {
    void fetchDetail();
  }, [fetchDetail]);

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
      const details =
        evidenceKind === "handoff"
          ? { currentState: evidenceOutput.trim() || evidenceSummary.trim() }
          : evidenceKind === "ruling"
            ? {
                decision: evidenceSummary.trim(),
                rationale: evidenceOutput.trim() || "透過 SmileWork Studio 記錄",
              }
            : undefined;

      await api.updateWork(projectId, workId, {
        expectedVersion: detail.work.version,
        takeover: detail.work.status === "in_progress" ? true : undefined,
        evidence: [
          {
            kind: evidenceKind,
            summary: evidenceSummary.trim(),
            output: evidenceOutput.trim() || undefined,
            details,
          },
        ],
      });
      setEvidenceSummary("");
      setEvidenceOutput("");
      onNotify("已寫入證據紀錄。");
      await fetchDetail();
      onMutated();
    } catch (err) {
      if (err instanceof ApiError) {
        setConflictBanner(`${err.message}${err.nextAction ? ` — ${err.nextAction}` : ""}`);
      }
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
      if (err instanceof ApiError) {
        setConflictBanner(`${err.message}${err.nextAction ? ` — ${err.nextAction}` : ""}`);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleCompleteWork = async () => {
    if (!detail) return;
    setSaving(true);
    setConflictBanner(null);
    try {
      const latestEvidenceIds = detail.evidence.slice(0, 3).map((e) => e.evidenceId);
      const acceptancePayload = detail.work.acceptance.map((criterion) => ({
        criterion,
        met: true,
        evidenceIds: latestEvidenceIds,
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
      if (err instanceof ApiError) {
        setConflictBanner(`${err.message}${err.nextAction ? ` — ${err.nextAction}` : ""}`);
      }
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

  if (loading && !detail) {
    return (
      <section className="inspector-pane">
        <div className="empty-state">讀取工作詳情中…</div>
      </section>
    );
  }

  if (!detail) return null;

  const w = detail.work;
  const allowedStatuses = VALID_NEXT_STATUSES[w.status] ?? [w.status];

  return (
    <section className="inspector-pane" aria-label="工作檢視與即時編輯器">
      <div className="inspector-header">
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span className={`badge status-${w.status}`}>{STATUS_LABELS[w.status]}</span>
            {w.risk && <span className={`badge risk-${w.risk}`}>{RISK_LABELS[w.risk]}</span>}
            <span className="mono field-hint" style={{ fontSize: 11.5 }}>
              v{w.version} · {w.id}
            </span>
          </div>
          <div style={{ fontWeight: 700, fontSize: 15, marginTop: 4, wordBreak: "break-word" }}>
            {w.title}
          </div>
          <div className="field-hint" style={{ marginTop: 2 }}>
            負責人：<strong>{w.owner}</strong> · 更新於 {formatRelativeTime(w.updatedAt)}
            {w.baseCommit ? ` · base ${w.baseCommit.slice(0, 7)}` : ""}
          </div>
        </div>

        <button
          type="button"
          className="btn btn-ghost btn-icon btn-sm"
          onClick={onClose}
          aria-label="關閉右側編輯面板"
        >
          <X size={16} />
        </button>
      </div>

      <div className="inspector-tabs" role="tablist">
        <button
          type="button"
          className={`inspector-tab ${tab === "edit" ? "active" : ""}`}
          onClick={() => setTab("edit")}
        >
          編輯與規格{dirty ? " •" : ""}
        </button>
        <button
          type="button"
          className={`inspector-tab ${tab === "evidence" ? "active" : ""}`}
          onClick={() => setTab("evidence")}
        >
          證據 ({detail.evidence.length})
        </button>
        <button
          type="button"
          className={`inspector-tab ${tab === "review" ? "active" : ""}`}
          onClick={() => setTab("review")}
        >
          審查與結案
        </button>
        <button
          type="button"
          className={`inspector-tab ${tab === "events" ? "active" : ""}`}
          onClick={() => setTab("events")}
        >
          事件 ({detail.events.length})
        </button>
      </div>

      <div className="inspector-scroll">
        {remoteChangedWhileEditing && dirty && latestWorkSummary && (
          <div className="banner banner-warning">
            <div style={{ display: "flex", gap: 8 }}>
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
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
          <div className="banner banner-error">
            <div style={{ display: "flex", gap: 8 }}>
              <ShieldAlert size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>{conflictBanner}</span>
            </div>
            <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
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
            <div className="field">
              <label className="field-label">標題</label>
              <input
                className="input"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setDirty(true);
                }}
              />
            </div>

            <div className="field-grid">
              <div className="field">
                <label className="field-label">狀態</label>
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
              </div>

              <div className="field">
                <label className="field-label">負責人</label>
                <input
                  className="input"
                  value={owner}
                  onChange={(e) => {
                    setOwner(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>

              <div className="field">
                <label className="field-label">風險等級</label>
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
              </div>

              <div className="field">
                <label className="field-label">優先級</label>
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
              </div>
            </div>

            <div className="field">
              <label className="field-label">目標說明</label>
              <textarea
                className="textarea"
                rows={4}
                value={objective}
                onChange={(e) => {
                  setObjective(e.target.value);
                  setDirty(true);
                }}
              />
            </div>

            <div className="field">
              <label className="field-label">驗收條件（每行一條）</label>
              <textarea
                className="textarea"
                rows={4}
                value={acceptanceText}
                onChange={(e) => {
                  setAcceptanceText(e.target.value);
                  setDirty(true);
                }}
              />
            </div>

            <div className="field">
              <label className="field-label">允許修改範圍（scopePaths，每行一條）</label>
              <textarea
                className="textarea mono"
                rows={3}
                value={scopePathsText}
                onChange={(e) => {
                  setScopePathsText(e.target.value);
                  setDirty(true);
                }}
              />
            </div>

            <div className="field">
              <label className="field-label">不做的事（nonGoals，每行一條）</label>
              <textarea
                className="textarea"
                rows={2}
                value={nonGoalsText}
                onChange={(e) => {
                  setNonGoalsText(e.target.value);
                  setDirty(true);
                }}
              />
            </div>

            <div className="field">
              <label className="field-label">標籤（逗號分隔）</label>
              <input
                className="input"
                value={labelsText}
                onChange={(e) => {
                  setLabelsText(e.target.value);
                  setDirty(true);
                }}
              />
            </div>

            {detail.relatedKnowledge.length > 0 && (
              <div className="field">
                <span className="field-label">自動關聯的知識決定與陷阱</span>
                {detail.relatedKnowledge.map((k) => (
                  <div key={k.knowledgeId} className="evidence-card">
                    <div style={{ fontWeight: 600, fontSize: 13 }}>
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
            <div className="evidence-card">
              <strong style={{ fontSize: 13 }}>新增交接、決策或筆記</strong>
              <div className="field-grid">
                <select
                  className="select"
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
                  placeholder="摘要說明（必填）"
                  value={evidenceSummary}
                  onChange={(e) => setEvidenceSummary(e.target.value)}
                />
              </div>
              <textarea
                className="textarea"
                rows={2}
                placeholder="補充細節、交接現況或決策理由（選填）"
                value={evidenceOutput}
                onChange={(e) => setEvidenceOutput(e.target.value)}
              />
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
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
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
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

                  <div style={{ fontSize: 13 }}>{ev.summary}</div>

                  {ev.command && (
                    <div className="mono field-hint" style={{ fontSize: 12 }}>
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
                  {w.review.note && <div style={{ marginTop: 4 }}>{w.review.note}</div>}
                </div>
              </div>
            )}

            <div className="evidence-card">
              <strong style={{ fontSize: 13 }}>記錄審查結論</strong>
              <span className="field-hint">
                高風險工作需要非負責人（owner ≠ 審查者）的 approve 才能結案。
              </span>
              <select
                className="select"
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
                placeholder="寫下審查意見、風險說明或需要修正的地方…"
                value={reviewNote}
                onChange={(e) => setReviewNote(e.target.value)}
              />
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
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
                <strong style={{ fontSize: 13 }}>結案工作（work_complete）</strong>
                <span className="field-hint">
                  系統會依風險等級自動驗證所有閘門（驗收條件、伺服器驗證證據與 diff 檢查）。
                </span>
                <textarea
                  className="textarea"
                  rows={2}
                  placeholder="結案備註（選填）"
                  value={completeNote}
                  onChange={(e) => setCompleteNote(e.target.value)}
                />
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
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
                <div style={{ fontSize: 13 }}>
                  {EVENT_KIND_LABELS[ev.kind] ?? ev.kind}
                  {ev.summary ? ` — ${ev.summary}` : ""}
                </div>
              </div>
            ))}

            <details>
              <summary className="field-label" style={{ cursor: "pointer" }}>
                檢視代理讀取用的完整 Brief 原文
              </summary>
              <pre className="code-block" style={{ marginTop: 8 }}>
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
          <div style={{ display: "flex", gap: 8 }}>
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
        <div className="modal-backdrop" onClick={() => setOutputModal(null)}>
          <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <strong>{outputModal.summary}</strong>
                <div className="mono field-hint" style={{ fontSize: 11.5 }}>
                  {outputModal.command ?? "verify_run"} · {formatBytes(outputModal.totalBytes)}
                  {outputModal.truncated ? "（僅顯示尾端 512 KB）" : ""}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-icon btn-sm"
                onClick={() => setOutputModal(null)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <pre className="code-block" style={{ maxHeight: "65vh" }}>
                {outputModal.content || "（無輸出內容）"}
              </pre>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
