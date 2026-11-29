import { useEffect, useRef, useState } from "react";
import type { DirtyScope, EventItem, LiveAgentsSnapshot } from "./types";

export type ConnectionState = "connecting" | "connected" | "reconnecting";

interface RealtimeMessage {
  type: "connected" | "events" | "dirty" | "agents" | "pong";
  projectId?: string;
  projectIds?: string[];
  events?: EventItem[];
  scopes?: DirtyScope[];
  snapshot?: LiveAgentsSnapshot;
  timestamp?: string;
}

export interface UseRealtimeOptions {
  projectId: string | null;
  onEvents: (projectId: string, events: EventItem[]) => void;
  onDirty: (scopes: DirtyScope[], projectIds: string[]) => void;
  onAgents: (snapshot: LiveAgentsSnapshot) => void;
  /** 斷線期間的推播不會補送，重新連上後由呼叫端重新載入。 */
  onReconnect: () => void;
}

export function useRealtime(options: UseRealtimeOptions) {
  const [state, setState] = useState<ConnectionState>("connecting");
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  useEffect(() => {
    let closedByUser = false;
    let attempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closedByUser) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const pid = callbacksRef.current.projectId;
      const query = pid ? `?projectId=${encodeURIComponent(pid)}` : "";
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws${query}`);
      wsRef.current = ws;

      ws.onopen = () => {
        const isReconnect = attempt > 0;
        attempt = 0;
        setState("connected");
        setLastSyncAt(new Date().toISOString());
        // 連線網址帶的是建立連線當下的專案，等待期間可能已經切換。
        ws.send(
          JSON.stringify({ type: "subscribe", projectId: callbacksRef.current.projectId }),
        );
        if (isReconnect) callbacksRef.current.onReconnect();
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as RealtimeMessage;
          if (msg.timestamp) setLastSyncAt(msg.timestamp);
          if (msg.type === "events" && msg.projectId && msg.events?.length) {
            callbacksRef.current.onEvents(msg.projectId, msg.events);
          } else if (msg.type === "dirty" && msg.scopes?.length) {
            callbacksRef.current.onDirty(msg.scopes, msg.projectIds ?? []);
          } else if (msg.type === "agents" && msg.snapshot) {
            callbacksRef.current.onAgents(msg.snapshot);
          }
        } catch {
          // 忽略格式異常的訊息
        }
      };

      ws.onclose = () => {
        wsRef.current = null;
        if (closedByUser) return;
        setState("reconnecting");
        const delay = Math.min(8000, 600 * 2 ** Math.min(attempt, 4));
        attempt += 1;
        reconnectTimer = setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();

    return () => {
      closedByUser = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, []);

  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "subscribe", projectId: options.projectId }));
    }
  }, [options.projectId]);

  return { state, lastSyncAt };
}
