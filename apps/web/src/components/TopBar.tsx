import { Activity, Moon, Plus, RefreshCw, Sun, User } from "lucide-react";
import type { ConnectionState } from "../lib/useRealtime";
import type { ProjectSummary } from "../lib/types";

interface TopBarProps {
  projects: ProjectSummary[];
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
}

export function TopBar({
  projects,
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
}: TopBarProps) {
  const connectionLabel =
    connectionState === "connected"
      ? "即時連線中"
      : connectionState === "connecting"
        ? "連線中…"
        : "重新連線中…";

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand">
          <img src="/icon.svg" alt="" className="brand-mark" />
          <span>SmileWork Studio</span>
        </div>
        <div className="topbar-divider" />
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
                {project.name}（進行 {project.activeCount}）
              </option>
            ))
          )}
        </select>

        <span
          className={`live-pill ${connectionState === "connected" ? "connected" : ""}`}
          title="WebSocket 即時監聽 SmileWork SQLite 變更"
        >
          <span className="live-dot" />
          {connectionLabel}
        </span>
      </div>

      <div className="topbar-right">
        <label className="actor-input-wrap" title="你在 SmileWork 寫入與審查時使用的操作者名稱">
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
          className="btn btn-icon"
          onClick={onRefresh}
          title="立即重新同步"
          aria-label="立即重新同步"
        >
          <RefreshCw size={15} />
        </button>

        <button
          type="button"
          className={`btn btn-icon ${drawerOpen ? "btn-primary" : ""}`}
          onClick={onToggleDrawer}
          title={drawerOpen ? "收合即時動態列" : "展開即時動態列"}
          aria-label="切換即時動態列"
        >
          <Activity size={15} />
        </button>

        <button
          type="button"
          className="btn btn-icon"
          onClick={onToggleTheme}
          title={theme === "light" ? "切換深色模式" : "切換淺色模式"}
          aria-label="切換外觀主題"
        >
          {theme === "light" ? <Moon size={15} /> : <Sun size={15} />}
        </button>

        <button
          type="button"
          className="btn btn-primary"
          onClick={onOpenCreateWork}
          disabled={!selectedProjectId}
        >
          <Plus size={15} />
          新增工作
        </button>
      </div>
    </header>
  );
}
