import { useMemo, useState } from "react";
import { LayoutGrid, List, Search, SlidersHorizontal } from "lucide-react";
import { formatRelativeTime, RISK_LABELS, STATUS_LABELS } from "../lib/format";
import type { WorkItemView, WorkStatus } from "../lib/types";
import { PHONE_QUERY, useMediaQuery } from "../lib/useMediaQuery";
import { WorkInspector } from "./WorkInspector";

const BOARD_COLUMNS: WorkStatus[] = ["open", "in_progress", "review", "blocked", "done", "cancelled"];

interface WorkWorkspaceProps {
  projectId: string;
  works: WorkItemView[];
  selectedWorkId: string | null;
  onSelectWork: (workId: string | null) => void;
  recentlyUpdatedWorkIds: ReadonlySet<string>;
  showCompleted: boolean;
  onToggleShowCompleted: (next: boolean) => void;
  onWorkMutated: () => void;
  onUnsavedChange: (unsaved: boolean) => void;
  onNotify: (message: string, isError?: boolean) => void;
  onOpenTranscript?: (sessionRef: string) => void;
}

export function WorkWorkspace({
  projectId,
  works,
  selectedWorkId,
  onSelectWork,
  recentlyUpdatedWorkIds,
  showCompleted,
  onToggleShowCompleted,
  onWorkMutated,
  onUnsavedChange,
  onNotify,
  onOpenTranscript,
}: WorkWorkspaceProps) {
  const [viewMode, setViewMode] = useState<"board" | "list">("board");
  const [search, setSearch] = useState("");
  const [ownerFilter, setOwnerFilter] = useState("");
  const [riskFilter, setRiskFilter] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [chosenStatus, setChosenStatus] = useState<WorkStatus | null>(null);
  const phone = useMediaQuery(PHONE_QUERY);

  const owners = useMemo(
    () => [...new Set(works.map((item) => item.owner))].sort((a, b) => a.localeCompare(b)),
    [works],
  );
  const activeFilterCount =
    Number(ownerFilter !== "") + Number(riskFilter !== "") + Number(showCompleted);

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

  const columns = useMemo(
    () =>
      showCompleted ? BOARD_COLUMNS : BOARD_COLUMNS.filter((status) => status !== "done" && status !== "cancelled"),
    [showCompleted],
  );

  const grouped = useMemo(() => {
    const map = new Map<WorkStatus, WorkItemView[]>();
    for (const col of columns) map.set(col, []);
    for (const item of filteredWorks) {
      const target = map.get(item.status);
      if (target) target.push(item);
    }
    return map;
  }, [filteredWorks, columns]);

  const count = (status: WorkStatus) => grouped.get(status)?.length ?? 0;
  // 手機一次只看一個狀態；沒選過時先落在有工作的狀態，優先進行中。
  const phoneStatus =
    chosenStatus && columns.includes(chosenStatus)
      ? chosenStatus
      : count("in_progress") > 0
        ? "in_progress"
        : (columns.find((status) => count(status) > 0) ?? "in_progress");
  const visibleColumns = phone ? [phoneStatus] : columns;

  const renderCard = (item: WorkItemView, showStatus: boolean) => (
    <button
      key={item.id}
      type="button"
      className={`work-card ${item.id === selectedWorkId ? "selected" : ""} ${
        recentlyUpdatedWorkIds.has(item.id) ? "recently-updated" : ""
      }`}
      aria-current={item.id === selectedWorkId || undefined}
      onClick={() => onSelectWork(item.id)}
    >
      <span className="work-card-title">{item.title}</span>
      <span className="work-card-badges">
        {showStatus && (
          <span className={`badge status-${item.status}`}>{STATUS_LABELS[item.status]}</span>
        )}
        {item.kind === "plan" && <span className="tag-pill">計畫</span>}
        {item.risk && (
          <span className={`badge risk-${item.risk}`}>{RISK_LABELS[item.risk]}</span>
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
      </span>
      <span className="work-card-meta">
        <span>
          <strong>{item.owner}</strong> · v{item.version}
        </span>
        <span>{formatRelativeTime(item.updatedAt)}</span>
      </span>
    </button>
  );

  return (
    <div className="workspace">
      <div className="workspace-toolbar">
        <div className="toolbar-row">
          <div className="search-box">
            <Search size={14} />
            <input
              className="input"
              type="search"
              aria-label="搜尋工作"
              placeholder="搜尋標題、目標、路徑或 ID…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <button
            type="button"
            className={`btn filter-toggle only-phone ${filtersOpen ? "btn-pressed" : ""}`}
            onClick={() => setFiltersOpen((open) => !open)}
            aria-expanded={filtersOpen}
            aria-controls="work-filters"
            aria-label={activeFilterCount > 0 ? `篩選，已套用 ${activeFilterCount} 項` : "篩選"}
          >
            <SlidersHorizontal size={15} />
            {activeFilterCount > 0 && <span className="filter-count">{activeFilterCount}</span>}
          </button>

          <div className="segmented" role="group" aria-label="檢視模式">
            <button
              type="button"
              className={viewMode === "board" ? "active" : ""}
              aria-pressed={viewMode === "board"}
              aria-label={phone ? "依狀態檢視" : undefined}
              onClick={() => setViewMode("board")}
            >
              <LayoutGrid size={14} /> <span className="hide-phone">看板</span>
            </button>
            <button
              type="button"
              className={viewMode === "list" ? "active" : ""}
              aria-pressed={viewMode === "list"}
              aria-label={phone ? "清單檢視" : undefined}
              onClick={() => setViewMode("list")}
            >
              <List size={14} /> <span className="hide-phone">清單</span>
            </button>
          </div>
        </div>

        <div id="work-filters" className={`toolbar-filters ${filtersOpen ? "open" : ""}`}>
          <select
            aria-label="篩選負責人"
            className="select"
            value={ownerFilter}
            onChange={(e) => setOwnerFilter(e.target.value)}
          >
            <option value="">所有負責人</option>
            {owners.map((owner) => (
              <option key={owner} value={owner}>
                {owner}
              </option>
            ))}
          </select>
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
          <label className="check-label">
            <input
              type="checkbox"
              checked={showCompleted}
              onChange={(e) => onToggleShowCompleted(e.target.checked)}
            />
            顯示已結案與取消
          </label>
          <span className="field-hint hide-phone">共 {filteredWorks.length} 筆工作</span>
        </div>
      </div>

      {phone && viewMode === "board" && (
        <div className="status-tabs" role="group" aria-label="工作狀態">
          {columns.map((status) => (
            <button
              key={status}
              type="button"
              className={`status-tab ${status === phoneStatus ? "active" : ""}`}
              aria-pressed={status === phoneStatus}
              onClick={() => setChosenStatus(status)}
            >
              {STATUS_LABELS[status]}
              <span className="status-tab-count">{count(status)}</span>
            </button>
          ))}
        </div>
      )}

      <div className={`work-split ${selectedWorkId ? "with-inspector" : ""}`}>
        <div className="work-board-scroll">
          {filteredWorks.length === 0 ? (
            <div className="empty-state">
              <strong>目前沒有符合條件的工作</strong>
              <span className="field-hint">
                {search || activeFilterCount > 0
                  ? "調整搜尋或篩選條件再試一次。"
                  : "用右上角的新增按鈕建立第一筆工作給代理。"}
              </span>
            </div>
          ) : viewMode === "board" ? (
            <div className="kanban-grid">
              {visibleColumns.map((status) => {
                const items = grouped.get(status) ?? [];
                return (
                  <section key={status} className="kanban-column" aria-label={STATUS_LABELS[status]}>
                    <div className="kanban-column-header hide-phone">
                      <span className={`badge status-${status}`}>{STATUS_LABELS[status]}</span>
                      <span className="kanban-count">{items.length}</span>
                    </div>
                    {items.map((item) => renderCard(item, false))}
                    {items.length === 0 && (
                      <p className="kanban-empty">沒有{STATUS_LABELS[status]}的工作</p>
                    )}
                  </section>
                );
              })}
            </div>
          ) : phone ? (
            <div className="kanban-column">{filteredWorks.map((item) => renderCard(item, true))}</div>
          ) : (
            <div className="table-scroll">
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
                        <button type="button" className="row-link">
                          {item.title}
                        </button>
                        <div className="mono field-hint break-anywhere">{item.id}</div>
                      </td>
                      <td>
                        <span className={`badge status-${item.status}`}>
                          {STATUS_LABELS[item.status]}
                        </span>
                      </td>
                      <td>{item.owner}</td>
                      <td>
                        {item.risk ? (
                          <span className={`badge risk-${item.risk}`}>{RISK_LABELS[item.risk]}</span>
                        ) : (
                          "未指定"
                        )}
                      </td>
                      <td className="mono">v{item.version}</td>
                      <td className="field-hint nowrap">{formatRelativeTime(item.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {selectedWorkId && (
          <WorkInspector
            key={`${projectId}:${selectedWorkId}`}
            projectId={projectId}
            workId={selectedWorkId}
            latestWorkSummary={works.find((w) => w.id === selectedWorkId) ?? null}
            onClose={() => onSelectWork(null)}
            onMutated={onWorkMutated}
            onUnsavedChange={onUnsavedChange}
            onNotify={onNotify}
            onOpenTranscript={onOpenTranscript}
          />
        )}
      </div>
    </div>
  );
}
