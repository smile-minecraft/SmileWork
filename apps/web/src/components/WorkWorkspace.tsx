import { useMemo, useState } from "react";
import { LayoutGrid, List, Search } from "lucide-react";
import { formatRelativeTime, RISK_LABELS, STATUS_LABELS } from "../lib/format";
import type { AgentPresence, WorkItemView, WorkStatus } from "../lib/types";
import { ActiveAgentsStrip } from "./ActiveAgentsStrip";
import { WorkInspector } from "./WorkInspector";

const BOARD_COLUMNS: WorkStatus[] = ["open", "in_progress", "review", "blocked", "done"];

interface WorkWorkspaceProps {
  projectId: string;
  works: WorkItemView[];
  agents: AgentPresence[];
  selectedWorkId: string | null;
  onSelectWork: (workId: string | null) => void;
  recentlyUpdatedWorkIds: ReadonlySet<string>;
  showCompleted: boolean;
  onToggleShowCompleted: (next: boolean) => void;
  onWorkMutated: () => void;
  onNotify: (message: string, isError?: boolean) => void;
}

export function WorkWorkspace({
  projectId,
  works,
  agents,
  selectedWorkId,
  onSelectWork,
  recentlyUpdatedWorkIds,
  showCompleted,
  onToggleShowCompleted,
  onWorkMutated,
  onNotify,
}: WorkWorkspaceProps) {
  const [viewMode, setViewMode] = useState<"board" | "list">("board");
  const [search, setSearch] = useState("");
  const [ownerFilter, setOwnerFilter] = useState("");
  const [riskFilter, setRiskFilter] = useState("");

  const filteredWorks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return works.filter((item) => {
      if (ownerFilter && item.owner !== ownerFilter) return false;
      if (riskFilter && item.risk !== riskFilter) return false;
      if (!showCompleted && (item.status === "done" || item.status === "cancelled")) {
        return false;
      }
      if (q) {
        const hay = [
          item.id,
          item.title,
          item.objective ?? "",
          item.owner,
          item.labels.join(" "),
          item.scopePaths.join(" "),
        ]
          .join("\n")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [works, ownerFilter, riskFilter, showCompleted, search]);

  const columns = showCompleted
    ? BOARD_COLUMNS
    : BOARD_COLUMNS.filter((status) => status !== "done");

  const grouped = useMemo(() => {
    const map = new Map<WorkStatus, WorkItemView[]>();
    for (const col of columns) map.set(col, []);
    for (const item of filteredWorks) {
      const target = map.get(item.status);
      if (target) target.push(item);
    }
    return map;
  }, [filteredWorks, columns]);

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <ActiveAgentsStrip
        agents={agents}
        selectedOwner={ownerFilter}
        onSelectOwner={setOwnerFilter}
      />

      <div className="workspace-toolbar">
        <div className="toolbar-group">
          <div className="search-box">
            <Search size={14} />
            <input
              className="input"
              placeholder="搜尋標題、目標、路徑或 ID…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <select
            aria-label="篩選風險等級"
            className="select"
            value={riskFilter}
            onChange={(e) => setRiskFilter(e.target.value)}
          >
            <option value="">所有風險</option>
            <option value="high">高風險</option>
            <option value="medium">中風險</option>
            <option value="low">低風險</option>
          </select>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={showCompleted}
              onChange={(e) => onToggleShowCompleted(e.target.checked)}
            />
            顯示已結案與取消
          </label>
        </div>

        <div className="toolbar-group">
          <span className="field-hint">共 {filteredWorks.length} 筆工作</span>
          <div className="segmented" role="tablist" aria-label="檢視模式">
            <button
              type="button"
              className={viewMode === "board" ? "active" : ""}
              onClick={() => setViewMode("board")}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <LayoutGrid size={13} /> 看板
              </span>
            </button>
            <button
              type="button"
              className={viewMode === "list" ? "active" : ""}
              onClick={() => setViewMode("list")}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <List size={13} /> 清單
              </span>
            </button>
          </div>
        </div>
      </div>

      <div className={`work-split ${selectedWorkId ? "with-inspector" : ""}`}>
        <div className="work-board-scroll">
          {filteredWorks.length === 0 ? (
            <div className="empty-state">
              <strong>目前沒有符合條件的工作</strong>
              <span className="field-hint">
                調整篩選條件，或點右上角「新增工作」派一張新單給代理。
              </span>
            </div>
          ) : viewMode === "board" ? (
            <div className="kanban-grid">
              {columns.map((status) => {
                const items = grouped.get(status) ?? [];
                return (
                  <section key={status} className="kanban-column">
                    <div className="kanban-column-header">
                      <span className="kanban-column-title">
                        <span className={`badge status-${status}`}>
                          {STATUS_LABELS[status]}
                        </span>
                      </span>
                      <span className="kanban-count">{items.length}</span>
                    </div>

                    {items.map((item) => {
                      const isSelected = item.id === selectedWorkId;
                      const isRecent = recentlyUpdatedWorkIds.has(item.id);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={`work-card ${isSelected ? "selected" : ""} ${
                            isRecent ? "recently-updated" : ""
                          }`}
                          onClick={() => onSelectWork(item.id)}
                        >
                          <div className="work-card-title">{item.title}</div>
                          <div className="work-card-badges">
                            {item.kind === "plan" && <span className="tag-pill">計畫</span>}
                            {item.risk && (
                              <span className={`badge risk-${item.risk}`}>
                                {RISK_LABELS[item.risk]}
                              </span>
                            )}
                            {item.review && (
                              <span
                                className={`badge ${
                                  item.review.verdict === "approve"
                                    ? "status-done"
                                    : item.review.verdict === "reject"
                                      ? "status-blocked"
                                      : "status-review"
                                }`}
                              >
                                審查：{item.review.verdict}
                              </span>
                            )}
                            {item.labels.slice(0, 3).map((label) => (
                              <span key={label} className="tag-pill">
                                {label}
                              </span>
                            ))}
                          </div>
                          <div className="work-card-meta">
                            <span>
                              <strong>{item.owner}</strong> · v{item.version}
                            </span>
                            <span>{formatRelativeTime(item.updatedAt)}</span>
                          </div>
                        </button>
                      );
                    })}
                  </section>
                );
              })}
            </div>
          ) : (
            <table className="work-table">
              <thead>
                <tr>
                  <th>標題</th>
                  <th>狀態</th>
                  <th>負責人</th>
                  <th>風險</th>
                  <th>版本</th>
                  <th>更新時間</th>
                </tr>
              </thead>
              <tbody>
                {filteredWorks.map((item) => (
                  <tr
                    key={item.id}
                    className={item.id === selectedWorkId ? "selected" : ""}
                    onClick={() => onSelectWork(item.id)}
                  >
                    <td>
                      <div style={{ fontWeight: 600 }}>{item.title}</div>
                      <div className="mono field-hint" style={{ fontSize: 11 }}>
                        {item.id}
                      </div>
                    </td>
                    <td>
                      <span className={`badge status-${item.status}`}>
                        {STATUS_LABELS[item.status]}
                      </span>
                    </td>
                    <td>{item.owner}</td>
                    <td>
                      {item.risk ? (
                        <span className={`badge risk-${item.risk}`}>
                          {RISK_LABELS[item.risk]}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="mono">v{item.version}</td>
                    <td className="field-hint">{formatRelativeTime(item.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {selectedWorkId && (
          <WorkInspector
            projectId={projectId}
            workId={selectedWorkId}
            latestWorkSummary={works.find((w) => w.id === selectedWorkId) ?? null}
            onClose={() => onSelectWork(null)}
            onMutated={onWorkMutated}
            onNotify={onNotify}
          />
        )}
      </div>
    </div>
  );
}
