import { useState } from "react";
import { ChevronDown, ChevronUp, CircleAlert } from "lucide-react";
import { formatRelativeTime, STATUS_LABELS } from "../lib/format";
import type { LiveAgent, LiveAgentsSnapshot, LiveAgentTask } from "../lib/types";
import { useNow } from "../lib/useNow";
import type { ConnectionState } from "../lib/useRealtime";

const EXPANDED_KEY = "smilework-ui-agents-expanded";

interface LiveAgentsProps {
  snapshot: LiveAgentsSnapshot | null;
  failed: boolean;
  connectionState: ConnectionState;
  selectedWorkId: string | null;
  onOpenTask: (projectId: string, workId: string) => void;
  onRetry: () => void;
}

function summarize(agents: LiveAgent[]): string {
  const projects = new Set(agents.flatMap((a) => a.tasks.map((t) => t.projectId)));
  const works = new Set(agents.flatMap((a) => a.tasks.map((t) => t.workId)));
  return `${agents.length} 個代理正在 ${projects.size} 個專案、${works.size} 項任務上工作`;
}

export function LiveAgents({
  snapshot,
  failed,
  connectionState,
  selectedWorkId,
  onOpenTask,
  onRetry,
}: LiveAgentsProps) {
  const [expanded, setExpanded] = useState(() => localStorage.getItem(EXPANDED_KEY) === "true");
  useNow(15_000);

  const agents = snapshot?.agents ?? [];
  const toggle = () => {
    setExpanded((prev) => {
      localStorage.setItem(EXPANDED_KEY, String(!prev));
      return !prev;
    });
  };

  // 選定任務後讓出版面給工作面板；不寫回偏好，下次載入仍照使用者的設定。
  const openTask = (projectId: string, workId: string) => {
    setExpanded(false);
    onOpenTask(projectId, workId);
  };

  const headline =
    snapshot === null
      ? failed
        ? "無法讀取代理動態"
        : "讀取代理動態中…"
      : agents.length === 0
        ? `最近 ${snapshot.windowMinutes} 分鐘沒有代理異動任何任務`
        : summarize(agents);

  return (
    <section className="live-agents" aria-label="即時代理動態">
      <div className="live-head">
        <span className={`live-dot ${connectionState === "connected" ? "connected" : "offline"}`} />
        <h2 className="live-headline" aria-live="polite">
          {headline}
        </h2>
        {connectionState !== "connected" && (
          <span className="live-offline">
            <CircleAlert size={13} />
            {connectionState === "connecting" ? "連線中" : "離線，重新連線中"}
          </span>
        )}
        {snapshot === null && failed && (
          <button type="button" className="btn btn-sm" onClick={onRetry}>
            重試
          </button>
        )}
        {agents.length > 0 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm live-toggle"
            onClick={toggle}
            aria-expanded={expanded}
            aria-controls="live-agents-detail"
          >
            {expanded ? "收合" : "展開"}
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        )}
      </div>

      {agents.length > 0 && (
        <div id="live-agents-detail">
          {expanded ? (
            <div className="live-grid">
              {agents.map((agent) => (
                <AgentGroup
                  key={agent.actor}
                  agent={agent}
                  selectedWorkId={selectedWorkId}
                  onOpenTask={openTask}
                />
              ))}
            </div>
          ) : (
            <ul className="live-strip">
              {agents.map((agent) => (
                <AgentChip key={agent.actor} agent={agent} onOpenTask={openTask} />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function AgentChip({
  agent,
  onOpenTask,
}: {
  agent: LiveAgent;
  onOpenTask: (projectId: string, workId: string) => void;
}) {
  const latest = agent.tasks[0];
  if (!latest) return null;
  return (
    <li>
      <button
        type="button"
        className="live-chip"
        onClick={() => onOpenTask(latest.projectId, latest.workId)}
        title={`開啟「${latest.title}」`}
      >
        <span className="live-chip-top">
          <strong>{agent.actor}</strong>
          <span className={`badge status-${latest.status}`}>{STATUS_LABELS[latest.status]}</span>
          <span className="live-time">{formatRelativeTime(agent.lastActivityAt)}</span>
        </span>
        <span className="live-chip-task">
          <span className="live-project">{latest.projectName}</span>
          <span className="live-chip-title">{latest.title}</span>
          {agent.tasks.length > 1 && (
            <span className="live-more">另 {agent.tasks.length - 1} 項</span>
          )}
        </span>
      </button>
    </li>
  );
}

function AgentGroup({
  agent,
  selectedWorkId,
  onOpenTask,
}: {
  agent: LiveAgent;
  selectedWorkId: string | null;
  onOpenTask: (projectId: string, workId: string) => void;
}) {
  return (
    <article className="live-agent">
      <header className="live-agent-head">
        <h3>{agent.actor}</h3>
        {agent.model && <span className="mono live-model">{agent.model}</span>}
        <span className="live-time">{agent.tasks.length} 項任務</span>
      </header>
      <ul>
        {agent.tasks.map((task) => (
          <TaskRow
            key={task.workId}
            task={task}
            selected={task.workId === selectedWorkId}
            onOpen={() => onOpenTask(task.projectId, task.workId)}
          />
        ))}
      </ul>
    </article>
  );
}

function TaskRow({
  task,
  selected,
  onOpen,
}: {
  task: LiveAgentTask;
  selected: boolean;
  onOpen: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        className={`live-task ${selected ? "selected" : ""}`}
        onClick={onOpen}
        aria-current={selected || undefined}
      >
        <span className="live-task-meta">
          <span className="live-project" title={task.projectPath}>
            {task.projectName}
          </span>
          <span className={`badge status-${task.status}`}>{STATUS_LABELS[task.status]}</span>
          <time className="live-time" dateTime={task.lastActivityAt}>
            {formatRelativeTime(task.lastActivityAt)}
          </time>
        </span>
        <span className="live-task-title">{task.title}</span>
        {task.lastSummary && <span className="live-task-summary">{task.lastSummary}</span>}
      </button>
    </li>
  );
}
