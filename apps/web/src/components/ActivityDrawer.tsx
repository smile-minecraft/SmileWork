import { Activity, X } from "lucide-react";
import { EVENT_KIND_LABELS, formatRelativeTime, STATUS_LABELS } from "../lib/format";
import type { EventItem, WorkStatus } from "../lib/types";

interface ActivityDrawerProps {
  events: EventItem[];
  freshEventIds: ReadonlySet<string>;
  onSelectWork: (workId: string) => void;
  onClose: () => void;
}

export function ActivityDrawer({
  events,
  freshEventIds,
  onSelectWork,
  onClose,
}: ActivityDrawerProps) {
  return (
    <aside className="activity-drawer" aria-label="即時活動時間軸">
      <div className="drawer-header">
        <span className="drawer-title">
          <Activity size={14} />
          即時工作動態
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-icon btn-sm"
          onClick={onClose}
          aria-label="收合動態列"
        >
          <X size={14} />
        </button>
      </div>

      <div className="event-list">
        {events.length === 0 ? (
          <div className="empty-state">
            <span>尚無活動紀錄</span>
            <span className="field-hint">當代理建立、認領、驗證或更新工作時，這裡會即時顯示。</span>
          </div>
        ) : (
          events.map((event) => {
            const kindLabel = EVENT_KIND_LABELS[event.kind] ?? event.kind;
            const transition =
              event.fromStatus && event.toStatus
                ? `${STATUS_LABELS[event.fromStatus as WorkStatus] ?? event.fromStatus} → ${
                    STATUS_LABELS[event.toStatus as WorkStatus] ?? event.toStatus
                  }`
                : null;

            return (
              <button
                key={event.eventId}
                type="button"
                className={`event-row ${freshEventIds.has(event.eventId) ? "fresh" : ""}`}
                onClick={() => {
                  if (event.workId) onSelectWork(event.workId);
                }}
                disabled={!event.workId}
              >
                <div className="event-row-top">
                  <span className="event-actor">
                    {event.actor}
                    {event.actorModel ? (
                      <span className="agent-meta"> ({event.actorModel})</span>
                    ) : null}
                  </span>
                  <span className="event-time">
                    #{event.sequence} · {formatRelativeTime(event.createdAt)}
                  </span>
                </div>
                <div className="event-summary">
                  <strong>{kindLabel}</strong>
                  {transition ? ` · ${transition}` : ""}
                  {event.summary ? ` — ${event.summary}` : ""}
                </div>
                {event.workId && (
                  <span className="mono field-hint" style={{ fontSize: "11px" }}>
                    {event.workId}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
