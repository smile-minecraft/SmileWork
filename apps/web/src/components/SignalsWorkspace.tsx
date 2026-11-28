import { useCallback, useEffect, useState } from "react";
import { Check, Plus, RotateCcw, XCircle } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { formatRelativeTime, SIGNAL_KIND_LABELS, SIGNAL_STATUS_LABELS } from "../lib/format";
import type { SignalKind, SignalStatus, SignalView } from "../lib/types";

interface SignalsWorkspaceProps {
  projectId: string | null;
  refreshSignal: number;
  onNotify: (message: string, isError?: boolean) => void;
}

export function SignalsWorkspace({
  projectId,
  refreshSignal,
  onNotify,
}: SignalsWorkspaceProps) {
  const [statusFilter, setStatusFilter] = useState<SignalStatus | "">("new");
  const [kindFilter, setKindFilter] = useState<SignalKind | "">("");
  const [signals, setSignals] = useState<SignalView[]>([]);
  const [total, setTotal] = useState(0);

  const [newKind, setNewKind] = useState<SignalKind>("lesson");
  const [newContent, setNewContent] = useState("");
  const [saving, setSaving] = useState(false);

  const loadSignals = useCallback(async () => {
    try {
      const res = await api.listSignals({
        projectId: projectId ?? undefined,
        scope: projectId ? "all" : "global",
        status: statusFilter || undefined,
        kind: kindFilter || undefined,
        limit: 100,
      });
      setSignals(res.signals);
      setTotal(res.total);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "讀取訊號失敗。", true);
    }
  }, [projectId, statusFilter, kindFilter, onNotify]);

  useEffect(() => {
    void loadSignals();
  }, [loadSignals, refreshSignal]);

  const handleCreate = async () => {
    if (!newContent.trim()) return;
    setSaving(true);
    try {
      await api.createSignal({
        projectId: projectId ?? null,
        scope: projectId ? "project" : "global",
        kind: newKind,
        content: newContent.trim(),
      });
      setNewContent("");
      onNotify("已記錄訊號。");
      await loadSignals();
    } catch (err) {
      if (err instanceof ApiError) onNotify(err.message, true);
    } finally {
      setSaving(false);
    }
  };

  const handleMark = async (id: string, nextStatus: SignalStatus) => {
    setSaving(true);
    try {
      await api.markSignals({ ids: [id], status: nextStatus });
      onNotify(`訊號已標記為「${SIGNAL_STATUS_LABELS[nextStatus]}」。`);
      await loadSignals();
    } catch (err) {
      if (err instanceof ApiError) onNotify(err.message, true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div className="workspace-toolbar">
        <div className="toolbar-group">
          <select
            className="select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as SignalStatus | "")}
          >
            <option value="new">待處理（new）</option>
            <option value="consumed">已採納（consumed）</option>
            <option value="dismissed">已忽略（dismissed）</option>
            <option value="">全部狀態</option>
          </select>

          <select
            className="select"
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as SignalKind | "")}
          >
            <option value="">所有類型</option>
            <option value="correction">糾正</option>
            <option value="failure">失敗</option>
            <option value="fix">修好</option>
            <option value="review-reject">審查退回</option>
            <option value="lesson">教訓</option>
            <option value="other">其他</option>
          </select>
        </div>
        <span className="field-hint">共 {total} 筆訊號</span>
      </div>

      <div className="work-board-scroll" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <div className="evidence-card" style={{ background: "var(--bg-surface)" }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <select
              className="select"
              value={newKind}
              onChange={(e) => setNewKind(e.target.value as SignalKind)}
            >
              <option value="lesson">教訓（lesson）</option>
              <option value="correction">糾正（correction）</option>
              <option value="failure">失敗（failure）</option>
              <option value="fix">修好（fix）</option>
              <option value="review-reject">審查退回（review-reject）</option>
              <option value="other">其他（other）</option>
            </select>
            <input
              className="input"
              style={{ flex: 1, minWidth: 240 }}
              placeholder="隨手記下代理踩到的坑、糾正或值得收斂成知識的觀察…"
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleCreate();
                }
              }}
            />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={saving || !newContent.trim()}
              onClick={() => void handleCreate()}
            >
              <Plus size={14} /> 記錄訊號
            </button>
          </div>
        </div>

        {signals.length === 0 ? (
          <div className="empty-state">目前沒有符合條件的訊號。</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {signals.map((sig) => (
              <div key={sig.signalId} className="evidence-card" style={{ background: "var(--bg-surface)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span
                      className={`badge ${
                        sig.kind === "failure" || sig.kind === "review-reject"
                          ? "status-blocked"
                          : sig.kind === "fix"
                            ? "status-done"
                            : "status-review"
                      }`}
                    >
                      {SIGNAL_KIND_LABELS[sig.kind]}
                    </span>
                    <span className="tag-pill">{sig.scope}</span>
                    <strong>{sig.actor}</strong>
                    <span className="field-hint">{formatRelativeTime(sig.createdAt)}</span>
                  </div>

                  <div style={{ display: "flex", gap: 6 }}>
                    {sig.status !== "consumed" && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={saving}
                        onClick={() => void handleMark(sig.signalId, "consumed")}
                      >
                        <Check size={13} /> 採納
                      </button>
                    )}
                    {sig.status !== "dismissed" && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={saving}
                        onClick={() => void handleMark(sig.signalId, "dismissed")}
                      >
                        <XCircle size={13} /> 忽略
                      </button>
                    )}
                    {sig.status !== "new" && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={saving}
                        onClick={() => void handleMark(sig.signalId, "new")}
                      >
                        <RotateCcw size={13} /> 重開
                      </button>
                    )}
                  </div>
                </div>

                <div style={{ fontSize: 13.5, lineHeight: 1.55, whiteSpace: "pre-wrap" }}>
                  {sig.content}
                </div>

                {sig.workId && (
                  <div className="mono field-hint" style={{ fontSize: 11.5 }}>
                    關聯工作：{sig.workId}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
