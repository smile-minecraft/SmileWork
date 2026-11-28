import { useCallback, useEffect, useRef, useState } from "react";
import { BookOpen, FolderKanban, MessageSquareText, Radio } from "lucide-react";
import { api, setApiActor } from "./lib/api";
import { formatBytes } from "./lib/format";
import type {
  AgentPresence,
  DirtyScope,
  EventItem,
  ProjectSummary,
  WorkItemView,
} from "./lib/types";
import { useRealtime } from "./lib/useRealtime";
import { ActivityDrawer } from "./components/ActivityDrawer";
import { CreateWorkModal } from "./components/CreateWorkModal";
import { KnowledgeWorkspace } from "./components/KnowledgeWorkspace";
import { SignalsWorkspace } from "./components/SignalsWorkspace";
import { TopBar } from "./components/TopBar";
import { TranscriptsWorkspace } from "./components/TranscriptsWorkspace";
import { WorkWorkspace } from "./components/WorkWorkspace";

type Section = "work" | "knowledge" | "signals" | "transcripts";

interface ToastItem {
  id: string;
  message: string;
  isError: boolean;
}

export function App() {
  const [section, setSection] = useState<Section>("work");
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const saved = localStorage.getItem("smilework-ui-theme");
    return saved === "dark" ? "dark" : "light";
  });
  const [actor, setActor] = useState<string>(() => {
    const saved = localStorage.getItem("smilework-ui-actor") || "human";
    setApiActor(saved);
    return saved;
  });
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(() =>
    localStorage.getItem("smilework-ui-project"),
  );
  const [works, setWorks] = useState<WorkItemView[]>([]);
  const [agents, setAgents] = useState<AgentPresence[]>([]);
  const [events, setEvents] = useState<EventItem[]>([]);
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);
  const [statusMeta, setStatusMeta] = useState<{
    version: string;
    dbBytes: number;
    transcriptsBytes: number | null;
  } | null>(null);

  const [freshEventIds, setFreshEventIds] = useState<Set<string>>(() => new Set());
  const [recentlyUpdatedWorkIds, setRecentlyUpdatedWorkIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [knowledgeTick, setKnowledgeTick] = useState(0);
  const [signalsTick, setSignalsTick] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const selectedProjectIdRef = useRef<string | null>(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("smilework-ui-theme", theme);
  }, [theme]);

  const notify = useCallback((message: string, isError = false) => {
    const id = crypto.randomUUID();
    setToasts((prev) => [...prev.slice(-3), { id, message, isError }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 4200);
  }, []);

  const handleActorChange = (next: string) => {
    setActor(next);
    setApiActor(next);
    localStorage.setItem("smilework-ui-actor", next);
  };

  const loadProjects = useCallback(async () => {
    try {
      const res = await api.listProjects();
      setProjects(res.projects);
      setSelectedProjectId((current) => {
        if (current && res.projects.some((p) => p.projectId === current)) return current;
        const first = res.projects[0]?.projectId ?? null;
        if (first) localStorage.setItem("smilework-ui-project", first);
        return first;
      });
    } catch (err) {
      notify(err instanceof Error ? err.message : "無法載入專案清單。", true);
    }
  }, [notify]);

  const loadProjectData = useCallback(
    async (projectId: string) => {
      try {
        const [worksRes, eventsRes] = await Promise.all([
          api.listWorks(projectId, { status: showCompleted ? "all" : undefined }),
          api.listEvents(projectId, 80),
        ]);
        if (selectedProjectIdRef.current !== projectId) return;
        setWorks(worksRes.items);
        setAgents(worksRes.agents);
        setEvents(eventsRes.events);
      } catch (err) {
        notify(err instanceof Error ? err.message : "無法載入工作資料。", true);
      }
    },
    [showCompleted, notify],
  );

  useEffect(() => {
    void loadProjects();
    void api
      .getStatus()
      .then((s) =>
        setStatusMeta({
          version: s.version.version,
          dbBytes: s.database.sizeBytes,
          transcriptsBytes: s.transcripts.sizeBytes,
        }),
      )
      .catch(() => {});
  }, [loadProjects]);

  useEffect(() => {
    if (!selectedProjectId) return;
    localStorage.setItem("smilework-ui-project", selectedProjectId);
    void loadProjectData(selectedProjectId);
  }, [selectedProjectId, loadProjectData]);

  const markHighlights = useCallback((incomingEvents: EventItem[]) => {
    const newEvIds = incomingEvents.map((e) => e.eventId);
    const touchedWorkIds = incomingEvents
      .map((e) => e.workId)
      .filter((id): id is string => Boolean(id));

    if (newEvIds.length > 0) {
      setFreshEventIds((prev) => new Set([...prev, ...newEvIds]));
      setTimeout(() => {
        setFreshEventIds((prev) => {
          const next = new Set(prev);
          for (const id of newEvIds) next.delete(id);
          return next;
        });
      }, 4500);
    }

    if (touchedWorkIds.length > 0) {
      setRecentlyUpdatedWorkIds((prev) => new Set([...prev, ...touchedWorkIds]));
      setTimeout(() => {
        setRecentlyUpdatedWorkIds((prev) => {
          const next = new Set(prev);
          for (const id of touchedWorkIds) next.delete(id);
          return next;
        });
      }, 4500);
    }
  }, []);

  const handleRealtimeEvents = useCallback(
    (projectId: string, incoming: EventItem[]) => {
      if (projectId !== selectedProjectIdRef.current) return;
      setEvents((prev) => {
        const seen = new Set(prev.map((e) => e.eventId));
        const uniqueNew = incoming.filter((e) => !seen.has(e.eventId));
        if (uniqueNew.length === 0) return prev;
        return [...uniqueNew.reverse(), ...prev].slice(0, 120);
      });
      markHighlights(incoming);
    },
    [markHighlights],
  );

  const handleRealtimeDirty = useCallback(
    (scopes: DirtyScope[]) => {
      if (scopes.includes("projects")) {
        void loadProjects();
      }
      if (scopes.includes("work") && selectedProjectIdRef.current) {
        void loadProjectData(selectedProjectIdRef.current);
      }
      if (scopes.includes("knowledge")) {
        setKnowledgeTick((n) => n + 1);
      }
      if (scopes.includes("signals")) {
        setSignalsTick((n) => n + 1);
      }
    },
    [loadProjects, loadProjectData],
  );

  const { state: connectionState } = useRealtime({
    projectId: selectedProjectId,
    onEvents: handleRealtimeEvents,
    onDirty: handleRealtimeDirty,
  });

  const selectedProject = projects.find((p) => p.projectId === selectedProjectId) ?? null;
  const activeWorkCount = works.filter(
    (w) => w.status !== "done" && w.status !== "cancelled",
  ).length;

  const handleManualRefresh = () => {
    void loadProjects();
    if (selectedProjectId) void loadProjectData(selectedProjectId);
    setKnowledgeTick((n) => n + 1);
    setSignalsTick((n) => n + 1);
    notify("已重新同步最新資料。");
  };

  return (
    <div className="app-shell">
      <TopBar
        projects={projects}
        selectedProjectId={selectedProjectId}
        onSelectProject={(pid) => {
          setSelectedProjectId(pid);
          setSelectedWorkId(null);
        }}
        connectionState={connectionState}
        actor={actor}
        onChangeActor={handleActorChange}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
        drawerOpen={drawerOpen}
        onToggleDrawer={() => setDrawerOpen((o) => !o)}
        onOpenCreateWork={() => setShowCreateModal(true)}
        onRefresh={handleManualRefresh}
      />

      <div className={`app-body ${drawerOpen ? "" : "drawer-collapsed"}`}>
        <nav className="nav-rail" aria-label="主導覽">
          <div className="nav-group">
            <button
              type="button"
              className={`nav-item ${section === "work" ? "active" : ""}`}
              onClick={() => setSection("work")}
            >
              <span className="nav-item-left">
                <FolderKanban size={16} />
                工作看板
              </span>
              <span className="nav-badge">{activeWorkCount}</span>
            </button>

            <button
              type="button"
              className={`nav-item ${section === "knowledge" ? "active" : ""}`}
              onClick={() => setSection("knowledge")}
            >
              <span className="nav-item-left">
                <BookOpen size={16} />
                知識庫
              </span>
            </button>

            <button
              type="button"
              className={`nav-item ${section === "signals" ? "active" : ""}`}
              onClick={() => setSection("signals")}
            >
              <span className="nav-item-left">
                <Radio size={16} />
                訊號佇列
              </span>
            </button>

            <button
              type="button"
              className={`nav-item ${section === "transcripts" ? "active" : ""}`}
              onClick={() => setSection("transcripts")}
            >
              <span className="nav-item-left">
                <MessageSquareText size={16} />
                對話索引
              </span>
            </button>
          </div>

          <div className="nav-footer">
            {statusMeta && (
              <>
                <span className="mono">SmileWork v{statusMeta.version}</span>
                <span>主資料庫：{formatBytes(statusMeta.dbBytes)}</span>
                {statusMeta.transcriptsBytes !== null && (
                  <span>對話索引：{formatBytes(statusMeta.transcriptsBytes)}</span>
                )}
              </>
            )}
            {selectedProject && (
              <span
                className="mono"
                style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                title={selectedProject.rootPath}
              >
                {selectedProject.rootPath}
              </span>
            )}
          </div>
        </nav>

        <main className="main-pane">
          {section === "work" && selectedProjectId && (
            <WorkWorkspace
              projectId={selectedProjectId}
              works={works}
              agents={agents}
              selectedWorkId={selectedWorkId}
              onSelectWork={setSelectedWorkId}
              recentlyUpdatedWorkIds={recentlyUpdatedWorkIds}
              showCompleted={showCompleted}
              onToggleShowCompleted={setShowCompleted}
              onWorkMutated={() => {
                if (selectedProjectId) void loadProjectData(selectedProjectId);
                void loadProjects();
              }}
              onNotify={notify}
            />
          )}

          {section === "work" && !selectedProjectId && (
            <div className="empty-state">
              <strong>尚未找到已登記的 SmileWork 專案</strong>
              <span className="field-hint">
                請先在專案中執行一次 smilework project list --project . 或透過 MCP 建立工作。
              </span>
            </div>
          )}

          {section === "knowledge" && (
            <KnowledgeWorkspace
              projectId={selectedProjectId}
              refreshSignal={knowledgeTick}
              onNotify={notify}
            />
          )}

          {section === "signals" && (
            <SignalsWorkspace
              projectId={selectedProjectId}
              refreshSignal={signalsTick}
              onNotify={notify}
            />
          )}

          {section === "transcripts" && (
            <TranscriptsWorkspace
              projectPath={selectedProject?.rootPath ?? null}
              onNotify={notify}
            />
          )}
        </main>

        {drawerOpen && (
          <ActivityDrawer
            events={events}
            freshEventIds={freshEventIds}
            onSelectWork={(workId) => {
              setSection("work");
              setSelectedWorkId(workId);
            }}
            onClose={() => setDrawerOpen(false)}
          />
        )}
      </div>

      {showCreateModal && selectedProjectId && (
        <CreateWorkModal
          projectId={selectedProjectId}
          defaultOwner={actor}
          onClose={() => setShowCreateModal(false)}
          onCreated={(work) => {
            setShowCreateModal(false);
            setSection("work");
            setSelectedWorkId(work.id);
            notify(`已建立工作：${work.title}`);
            void loadProjectData(selectedProjectId);
            void loadProjects();
          }}
        />
      )}

      {toasts.length > 0 && (
        <div className="toast-stack" role="status" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast ${toast.isError ? "error" : ""}`}>
              {toast.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
