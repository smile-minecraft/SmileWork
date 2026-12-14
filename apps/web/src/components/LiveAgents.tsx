import { useState } from "react";
import { ChevronDown, ChevronUp, CircleAlert } from "lucide-react";
import { formatRelativeTime, STATUS_LABELS } from "../lib/format";
import type { LiveAgent, LiveAgentsSnapshot, LiveAgentTask, WorkStatus } from "../lib/types";
import { useNow } from "../lib/useNow";
import type { ConnectionState } from "../lib/useRealtime";

const EXPANDED_KEY = "smilework-ui-agents-expanded";

/** 已結案的工作不會再持有租約；殘留的 leaseExpiresAt 不能拿來顯示過期警示。 */
const CLOSED_WORK_STATUSES: readonly WorkStatus[] = ["done", "cancelled"];

export function isClosedWorkStatus(status: string): boolean {
  return (CLOSED_WORK_STATUSES as readonly string[]).includes(status);
}

interface LiveAgentsProps {
  snapshot: LiveAgentsSnapshot | null;
  failed: boolean;
  connectionState: ConnectionState;
  selectedWorkId: string | null;
  onOpenTask: (projectId: string, workId: string) => void;
  onRetry: () => void;
  /** 供渲染測試與深連結強制展開；不寫入使用者偏好。 */
  initialExpanded?: boolean;
}

function readExpanded(): boolean {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem(EXPANDED_KEY) === "true";
}

function storeExpanded(expanded: boolean): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(EXPANDED_KEY, String(expanded));
}

function summarize(agents: LiveAgent[]): string {
  const projects = new Set(agents.flatMap((a) => a.tasks.map((t) => t.projectId)));
  const works = new Set(agents.flatMap((a) => a.tasks.map((t) => t.workId)));
  return `${agents.length} 個代理正在 ${projects.size} 個專案、${works.size} 項任務上工作`;
}

/** 四捨五入到秒，過期時回明確警示；無法解析的租約不顯示。 */
export function formatLeaseRemaining(
  leaseExpiresAt: string | null | undefined,
  nowMs: number,
): string | null {
  if (!leaseExpiresAt) return null;
  const expiresAt = Date.parse(leaseExpiresAt);
  if (Number.isNaN(expiresAt)) return null;
  const remainingSeconds = Math.ceil((expiresAt - nowMs) / 1000);
  if (remainingSeconds <= 0) return "租約已過期";
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  return minutes > 0 ? `剩餘 ${minutes}m ${seconds}s` : `剩餘 ${seconds}s`;
}

export function shortWorktreePath(path: string | null | undefined): string | null {
  if (!path) return null;
  const parts = path.split("/").filter(Boolean);
  return parts.slice(-2).join("/") || path;
}

export function LiveAgents({
  snapshot,
  failed,
  connectionState,
  selectedWorkId,
  onOpenTask,
  onRetry,
  initialExpanded,
}: LiveAgentsProps) {
  const [expanded, setExpanded] = useState(() => initialExpanded ?? readExpanded());
  const now = useNow(15_000);

  const agents = snapshot?.agents ?? [];
  const toggle = () => {
    setExpanded((prev) => {
      storeExpanded(!prev);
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
                  now={now}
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
  now,
  selectedWorkId,
  onOpenTask,
}: {
  agent: LiveAgent;
  now: number;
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
            key={`${task.workId}:${task.workerSessionId ?? ""}`}
            task={task}
            now={now}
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
  now,
  selected,
  onOpen,
}: {
  task: LiveAgentTask;
  now: number;
  selected: boolean;
  onOpen: () => void;
}) {
  // 已結案（done／cancelled）的工作不再有租約，即使欄位還留著過去時間也不該掛過期警示。
  const lease = isClosedWorkStatus(task.status) ? null : formatLeaseRemaining(task.leaseExpiresAt, now);
  const expired = lease === "租約已過期";
  const worktree = shortWorktreePath(task.worktreePath);
  const hasSwarmMeta = Boolean(task.workerSessionId || worktree || lease);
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
        {hasSwarmMeta && (
          <span className="live-swarm-meta">
            {task.workerSessionId && (
              <span className="mono live-session truncate" title={task.workerSessionId}>
                session: {task.workerSessionId}
              </span>
            )}
            {worktree && (
              <span className="mono live-worktree truncate" title={task.worktreePath ?? worktree}>
                {worktree}
              </span>
            )}
            {lease && (
              <span
                className={`badge lease-badge ${expired ? "lease-expired" : ""}`}
                title={task.leaseExpiresAt ?? undefined}
              >
                {lease}
              </span>
            )}
          </span>
        )}
      </button>
    </li>
  );
}
