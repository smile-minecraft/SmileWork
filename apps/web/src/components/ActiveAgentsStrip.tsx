import { formatRelativeTime } from "../lib/format";
import type { AgentPresence } from "../lib/types";

interface ActiveAgentsStripProps {
  agents: AgentPresence[];
  selectedOwner: string;
  onSelectOwner: (owner: string) => void;
}

export function ActiveAgentsStrip({
  agents,
  selectedOwner,
  onSelectOwner,
}: ActiveAgentsStripProps) {
  if (agents.length === 0) return null;

  return (
    <div className="agents-strip" aria-label="活躍代理狀態">
      <span className="agents-strip-title">代理動態</span>
      <button
        type="button"
        className={`agent-chip ${selectedOwner === "" ? "active" : ""}`}
        onClick={() => onSelectOwner("")}
      >
        <span className="agent-name">全部代理</span>
        <span className="agent-meta">{agents.length}</span>
      </button>

      {agents.map((agent) => {
        const isSelected = selectedOwner === agent.actor;
        const dotClass =
          agent.inProgress > 0 ? "busy" : agent.review > 0 ? "review" : "";
        const statusSummary = [
          agent.inProgress > 0 ? `進行 ${agent.inProgress}` : null,
          agent.review > 0 ? `審查 ${agent.review}` : null,
          agent.blocked > 0 ? `受阻 ${agent.blocked}` : null,
        ]
          .filter(Boolean)
          .join(" / ");

        return (
          <button
            key={agent.actor}
            type="button"
            className={`agent-chip ${isSelected ? "active" : ""}`}
            onClick={() => onSelectOwner(isSelected ? "" : agent.actor)}
            title={
              agent.lastSummary
                ? `最近動作：${agent.lastSummary}（${formatRelativeTime(agent.lastSeenAt)}）`
                : `最近活動：${formatRelativeTime(agent.lastSeenAt)}`
            }
          >
            <span className={`agent-dot ${dotClass}`} />
            <span className="agent-name">{agent.actor}</span>
            {statusSummary && <span className="agent-meta">{statusSummary}</span>}
            <span className="agent-meta">{formatRelativeTime(agent.lastSeenAt)}</span>
          </button>
        );
      })}
    </div>
  );
}
