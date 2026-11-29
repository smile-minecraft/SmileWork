import { useState } from "react";
import { Activity, MoreHorizontal, Moon, Plus, RefreshCw, Sun, User } from "lucide-react";
import type { ConnectionState } from "../lib/useRealtime";
import type { ProjectSummary } from "../lib/types";
import { Sheet } from "./Sheet";

interface TopBarProps {
  projects: ProjectSummary[];
  liveProjectIds: ReadonlySet<string>;
  selectedProjectId: string | null;
  onSelectProject: (projectId: string) => void;
  connectionState: ConnectionState;
  actor: string;
  onChangeActor: (actor: string) => void;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  onOpenCreateWork: () => void;
  onRefresh: () => void;
  meta: string[];
}

export function TopBar({
  projects,
  liveProjectIds,
  selectedProjectId,
  onSelectProject,
  connectionState,
  actor,
  onChangeActor,
  theme,
  onToggleTheme,
  drawerOpen,
  onToggleDrawer,
  onOpenCreateWork,
  onRefresh,
  meta,
}: TopBarProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const connectionLabel =
    connectionState === "connected"
      ? "即時連線中"
      : connectionState === "connecting"
        ? "連線中…"
        : "重新連線中…";
  const ThemeIcon = theme === "light" ? Moon : Sun;
  const themeLabel = theme === "light" ? "切換深色模式" : "切換淺色模式";

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand">
          <img src="/icon.svg" alt="" className="brand-mark" />
          <span className="only-wide">SmileWork Studio</span>
        </div>
        <div className="topbar-divider only-wide" />
        <select
          aria-label="選擇專案"
          className="project-select"
          value={selectedProjectId ?? ""}
          onChange={(e) => onSelectProject(e.target.value)}
        >
          {projects.length === 0 ? (
            <option value="">尚未登記任何專案</option>
          ) : (
            projects.map((project) => (
              <option key={project.projectId} value={project.projectId}>
                {project.name}（{project.activeCount}）
                {liveProjectIds.has(project.projectId) ? " · 活躍" : ""}
              </option>
            ))
          )}
        </select>

        <span
          className={`live-pill only-wide ${connectionState === "connected" ? "connected" : ""}`}
          title="WebSocket 即時監聽 SmileWork SQLite 變更"
        >
          <span className={`live-dot ${connectionState === "connected" ? "connected" : "offline"}`} />
          {connectionLabel}
        </span>
      </div>

      <div className="topbar-right">
        <label
          className="actor-input-wrap only-wide"
          title="你在 SmileWork 寫入與審查時使用的操作者名稱"
        >
          <User size={13} />
          <span>操作者</span>
          <input
            className="actor-input"
            value={actor}
            onChange={(e) => onChangeActor(e.target.value)}
            placeholder="human"
            aria-label="操作者名稱"
          />
        </label>

        <button
          type="button"
          className="btn btn-icon only-wide"
          onClick={onRefresh}
          title="立即重新同步"
          aria-label="立即重新同步"
        >
          <RefreshCw size={15} />
        </button>

        <button
          type="button"
          className={`btn btn-icon ${drawerOpen ? "btn-pressed" : ""}`}
          onClick={onToggleDrawer}
          title={drawerOpen ? "收合專案動態" : "展開專案動態"}
          aria-label="切換專案動態"
          aria-pressed={drawerOpen}
        >
          <Activity size={15} />
        </button>

        <button
          type="button"
          className="btn btn-icon only-wide"
          onClick={onToggleTheme}
          title={themeLabel}
          aria-label={themeLabel}
        >
          <ThemeIcon size={15} />
        </button>

        <button
          type="button"
          className="btn btn-icon only-compact"
          onClick={() => setMoreOpen(true)}
          aria-label="更多設定"
        >
          <MoreHorizontal size={17} />
        </button>

        <button
          type="button"
          className="btn btn-primary create-work"
          onClick={onOpenCreateWork}
          disabled={!selectedProjectId}
          aria-label="新增工作"
        >
          <Plus size={16} />
          <span className="only-wide">新增工作</span>
        </button>
      </div>

      {moreOpen && (
        <Sheet title="設定" label="設定" variant="bottom" onClose={() => setMoreOpen(false)}>
          <label className="field">
            <span className="field-label">操作者名稱</span>
            <input
              className="input"
              value={actor}
              onChange={(e) => onChangeActor(e.target.value)}
              placeholder="human"
              autoCapitalize="none"
              autoCorrect="off"
            />
            <span className="field-hint">寫入與審查時會記在你名下。</span>
          </label>
          <button type="button" className="btn" onClick={onToggleTheme}>
            <ThemeIcon size={15} /> {themeLabel}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setMoreOpen(false);
              onRefresh();
            }}
          >
            <RefreshCw size={15} /> 重新同步資料
          </button>
          <div className="sheet-meta">
            <span>{connectionLabel}</span>
            {meta.map((line) => (
              <span key={line} className="mono">
                {line}
              </span>
            ))}
          </div>
        </Sheet>
      )}
    </header>
  );
}
