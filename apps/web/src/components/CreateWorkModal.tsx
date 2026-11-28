import { useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { splitComma, splitLines } from "../lib/format";
import type { RiskLevel, WorkItemView, WorkKind, WorkPriority } from "../lib/types";

interface CreateWorkModalProps {
  projectId: string;
  defaultOwner: string;
  onClose: () => void;
  onCreated: (work: WorkItemView) => void;
}

export function CreateWorkModal({
  projectId,
  defaultOwner,
  onClose,
  onCreated,
}: CreateWorkModalProps) {
  const [kind, setKind] = useState<WorkKind>("task");
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [priority, setPriority] = useState<WorkPriority>("normal");
  const [risk, setRisk] = useState<RiskLevel>("medium");
  const [owner, setOwner] = useState(defaultOwner);
  const [acceptanceText, setAcceptanceText] = useState("");
  const [scopePathsText, setScopePathsText] = useState("");
  const [nonGoalsText, setNonGoalsText] = useState("");
  const [labelsText, setLabelsText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError("請輸入工作標題。");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await api.createWork(projectId, {
        kind,
        title: title.trim(),
        objective: objective.trim() || undefined,
        priority,
        risk,
        owner: owner.trim() || undefined,
        acceptance: splitLines(acceptanceText),
        scopePaths: splitLines(scopePathsText),
        nonGoals: splitLines(nonGoalsText),
        labels: splitComma(labelsText),
      });
      onCreated(result.work);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(`${err.message}${err.nextAction ? `（${err.nextAction}）` : ""}`);
      } else {
        setError(err instanceof Error ? err.message : "建立失敗。");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-header">
          <strong>建立新的 SmileWork 工作</strong>
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            onClick={onClose}
            aria-label="關閉"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {error && <div className="banner banner-error">{error}</div>}

          <div className="field">
            <label className="field-label" htmlFor="create-title">
              標題
            </label>
            <input
              id="create-title"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：補齊登入重試邏輯的邊界測試"
              autoFocus
            />
          </div>

          <div className="field-grid">
            <div className="field">
              <label className="field-label" htmlFor="create-kind">
                類型
              </label>
              <select
                id="create-kind"
                className="select"
                value={kind}
                onChange={(e) => setKind(e.target.value as WorkKind)}
              >
                <option value="task">任務（task）</option>
                <option value="plan">計畫（plan）</option>
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="create-owner">
                預設負責人
              </label>
              <input
                id="create-owner"
                className="input"
                value={owner}
                onChange={(e) => setOwner(e.target.value)}
                placeholder="human / claude-code / opencode"
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="create-risk">
                風險等級
              </label>
              <select
                id="create-risk"
                className="select"
                value={risk}
                onChange={(e) => setRisk(e.target.value as RiskLevel)}
              >
                <option value="low">低風險（low）</option>
                <option value="medium">中風險（medium）</option>
                <option value="high">高風險（high）</option>
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="create-priority">
                優先級
              </label>
              <select
                id="create-priority"
                className="select"
                value={priority}
                onChange={(e) => setPriority(e.target.value as WorkPriority)}
              >
                <option value="high">高（high）</option>
                <option value="normal">一般（normal）</option>
                <option value="low">低（low）</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="create-objective">
              目標說明
            </label>
            <textarea
              id="create-objective"
              className="textarea"
              rows={3}
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              placeholder="清楚描述這個工作要達成什麼結果…"
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="create-acceptance">
              驗收條件（每行一條）
            </label>
            <textarea
              id="create-acceptance"
              className="textarea"
              rows={3}
              value={acceptanceText}
              onChange={(e) => setAcceptanceText(e.target.value)}
              placeholder="新增對應單元測試且全數通過&#10;bun run typecheck 無錯誤"
            />
          </div>

          <div className="field-grid">
            <div className="field">
              <label className="field-label" htmlFor="create-scope">
                允許修改範圍（每行一個 glob）
              </label>
              <textarea
                id="create-scope"
                className="textarea mono"
                rows={2}
                value={scopePathsText}
                onChange={(e) => setScopePathsText(e.target.value)}
                placeholder="src/auth/**&#10;tests/auth/**"
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="create-nongoals">
                不做的事（每行一條）
              </label>
              <textarea
                id="create-nongoals"
                className="textarea"
                rows={2}
                value={nonGoalsText}
                onChange={(e) => setNonGoalsText(e.target.value)}
                placeholder="不重構資料庫連線模組"
              />
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="create-labels">
              標籤（以逗號分隔）
            </label>
            <input
              id="create-labels"
              className="input"
              value={labelsText}
              onChange={(e) => setLabelsText(e.target.value)}
              placeholder="frontend, urgent"
            />
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? "建立中…" : "建立工作"}
          </button>
        </div>
      </form>
    </div>
  );
}
