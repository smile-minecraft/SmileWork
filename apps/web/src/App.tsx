import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, BookOpen, FolderKanban, MessageSquareText, Radio, type LucideIcon } from "lucide-react";
import { api, setApiActor } from "./lib/api";
import { formatBytes } from "./lib/format";
import type {
  DirtyScope,
  EventItem,
  LiveAgentsSnapshot,
  ProjectSummary,
  WorkItemView,
} from "./lib/types";
import { useMediaQuery, WIDE_QUERY } from "./lib/useMediaQuery";
import { useRealtime } from "./lib/useRealtime";
import { ActivityDrawer } from "./components/ActivityDrawer";
import { CreateWorkModal } from "./components/CreateWorkModal";
import { KnowledgeWorkspace } from "./components/KnowledgeWorkspace";
import { LiveAgents } from "./components/LiveAgents";
import { ScorecardWorkspace } from "./components/ScorecardWorkspace";
import { SignalsWorkspace } from "./components/SignalsWorkspace";
import { TopBar } from "./components/TopBar";
import { TranscriptsWorkspace } from "./components/TranscriptsWorkspace";
import { WorkWorkspace } from "./components/WorkWorkspace";

type Section = "work" | "scorecard" | "knowledge" | "signals" | "transcripts";

const SECTIONS: Array<{ id: Section; label: string; shortLabel: string; icon: LucideIcon }> = [
  { id: "work", label: "工作看板", shortLabel: "工作", icon: FolderKanban },
  { id: "scorecard", label: "評分總覽", shortLabel: "評分", icon: BarChart3 },
  { id: "knowledge", label: "知識庫", shortLabel: "知識", icon: BookOpen },
  { id: "signals", label: "訊號佇列", shortLabel: "訊號", icon: Radio },
  { id: "transcripts", label: "對話索引", shortLabel: "對話", icon: MessageSquareText },
];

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
  // 寬螢幕的動態列常駐；其他尺寸是蓋在內容上的抽屜，預設關閉。
  const wide = useMediaQuery(WIDE_QUERY);
  const [drawerPinned, setDrawerPinned] = useState(true);
  const [drawerOverlay, setDrawerOverlay] = useState(false);
  const drawerOpen = wide ? drawerPinned : drawerOverlay;
  const setDrawerOpen = wide ? setDrawerPinned : setDrawerOverlay;
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(() =>
    localStorage.getItem("smilework-ui-project"),
  );
  const [works, setWorks] = useState<WorkItemView[]>([]);
  const [liveAgents, setLiveAgents] = useState<LiveAgentsSnapshot | null>(null);
  const [liveAgentsFailed, setLiveAgentsFailed] = useState(false);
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
  const [scorecardTick, setScorecardTick] = useState(0);
  const [transcriptTarget, setTranscriptTarget] = useState<{
    sessionRef: string;
    token: number;
  } | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const selectedProjectIdRef = useRef<string | null>(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;

  // 目前編輯中的面板若有未儲存內容會設成 true；切換畫面前先確認，避免誤觸遺失。
  const unsavedRef = useRef(false);
  const handleUnsavedChange = useCallback((unsaved: boolean) => {
    unsavedRef.current = unsaved;
  }, []);
  const confirmLeave = useCallback((): boolean => {
    return !unsavedRef.current || window.confirm("有尚未儲存的修改，要放棄嗎？");
  }, []);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (unsavedRef.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const surface = getComputedStyle(document.documentElement).getPropertyValue("--bg-surface");
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", surface.trim());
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
        setEvents(eventsRes.events);
      } catch (err) {
        notify(err instanceof Error ? err.message : "無法載入工作資料。", true);
      }
    },
    [showCompleted, notify],
  );

  const applyLiveAgents = useCallback((incoming: LiveAgentsSnapshot) => {
    setLiveAgentsFailed(false);
    // HTTP 回應可能比 WebSocket 推播晚到，只採用較新的快照。
    setLiveAgents((prev) => (prev && prev.generatedAt > incoming.generatedAt ? prev : incoming));
  }, []);

  const loadLiveAgents = useCallback(async () => {
    try {
      applyLiveAgents(await api.liveAgents());
    } catch {
      setLiveAgentsFailed(true);
    }
  }, [applyLiveAgents]);

  useEffect(() => {
    void loadProjects();
    void loadLiveAgents();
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
  }, [loadProjects, loadLiveAgents]);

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
      if (scopes.includes("work")) {
        if (selectedProjectIdRef.current) void loadProjectData(selectedProjectIdRef.current);
        setScorecardTick((n) => n + 1);
      }
      if (scopes.includes("telemetry")) {
        setScorecardTick((n) => n + 1);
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

  const reloadAll = useCallback(() => {
    void loadProjects();
    void loadLiveAgents();
    if (selectedProjectIdRef.current) void loadProjectData(selectedProjectIdRef.current);
    setKnowledgeTick((n) => n + 1);
    setSignalsTick((n) => n + 1);
    setScorecardTick((n) => n + 1);
  }, [loadProjects, loadLiveAgents, loadProjectData]);

  const { state: connectionState } = useRealtime({
    projectId: selectedProjectId,
    onEvents: handleRealtimeEvents,
    onDirty: handleRealtimeDirty,
    onAgents: applyLiveAgents,
    onReconnect: reloadAll,
  });

  const liveProjectIds = useMemo(
    () => new Set(liveAgents?.agents.flatMap((a) => a.tasks.map((t) => t.projectId)) ?? []),
    [liveAgents],
  );

  const selectedProject = projects.find((p) => p.projectId === selectedProjectId) ?? null;
  const activeWorkCount = works.filter(
    (w) => w.status !== "done" && w.status !== "cancelled",
  ).length;

  const handleManualRefresh = () => {
    reloadAll();
    notify("已重新同步最新資料。");
  };

  const switchProject = (projectId: string) => {
    if (projectId === selectedProjectId) return;
    setSelectedProjectId(projectId);
    setWorks([]);
    setEvents([]);
  };

  const openSection = (next: Section) => {
    if (next === section || !confirmLeave()) return;
    setSection(next);
  };

  const openProject = (projectId: string) => {
    if (projectId === selectedProjectId || !confirmLeave()) return;
    switchProject(projectId);
    setSelectedWorkId(null);
  };

  const openWork = (workId: string | null) => {
    if (workId === selectedWorkId || !confirmLeave()) return;
    setSelectedWorkId(workId);
  };

  const openTask = (projectId: string, workId: string) => {
    const alreadyOpen =
      section === "work" && projectId === selectedProjectId && workId === selectedWorkId;
    if (!alreadyOpen) {
      if (!confirmLeave()) return;
      switchProject(projectId);
      setSection("work");
      setSelectedWorkId(workId);
    }
    setDrawerOverlay(false);
  };

  const openTranscript = (sessionRef: string) => {
    if (!confirmLeave()) return;
    setTranscriptTarget((prev) => ({ sessionRef, token: (prev?.token ?? 0) + 1 }));
    setSection("transcripts");
    setDrawerOverlay(false);
  };

  const statusLines = [
    ...(statusMeta
      ? [
          `SmileWork v${statusMeta.version}`,
          `主資料庫 ${formatBytes(statusMeta.dbBytes)}`,
          ...(statusMeta.transcriptsBytes !== null
            ? [`對話索引 ${formatBytes(statusMeta.transcriptsBytes)}`]
            : []),
        ]
      : []),
    ...(selectedProject ? [selectedProject.rootPath] : []),
  ];

  return (
    <div className="app-shell">
      <TopBar
        projects={projects}
        liveProjectIds={liveProjectIds}
        selectedProjectId={selectedProjectId}
        onSelectProject={openProject}
        connectionState={connectionState}
        actor={actor}
        onChangeActor={handleActorChange}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
        drawerOpen={drawerOpen}
        onToggleDrawer={() => setDrawerOpen((o) => !o)}
        onOpenCreateWork={() => setShowCreateModal(true)}
        onRefresh={handleManualRefresh}
        meta={statusLines}
      />

      <div className={`app-body ${wide && drawerOpen ? "with-drawer" : ""}`}>
        <nav className="main-nav" aria-label="主導覽">
          <div className="nav-group">
            {SECTIONS.map(({ id, label, shortLabel, icon: Icon }) => (
              <button
                key={id}
                type="button"
                className={`nav-item ${section === id ? "active" : ""}`}
                aria-current={section === id ? "page" : undefined}
                onClick={() => openSection(id)}
              >
                <Icon size={17} />
                <span className="nav-label only-wide">{label}</span>
                <span className="nav-label only-compact">{shortLabel}</span>
                {id === "work" && activeWorkCount > 0 && (
                  <span className="nav-badge" aria-label={`${activeWorkCount} 筆進行中`}>
                    {activeWorkCount}
                  </span>
                )}
              </button>
            ))}
          </div>

          <div className="nav-footer">
            {statusLines.map((line) => (
              <span key={line} className="mono truncate" title={line}>
                {line}
              </span>
            ))}
          </div>
        </nav>

        <main className="main-pane">
          <LiveAgents
            snapshot={liveAgents}
            failed={liveAgentsFailed}
            connectionState={connectionState}
            selectedWorkId={section === "work" ? selectedWorkId : null}
            onOpenTask={openTask}
            onRetry={() => void loadLiveAgents()}
          />

          {section === "work" && selectedProjectId && (
            <WorkWorkspace
              projectId={selectedProjectId}
              works={works}
              selectedWorkId={selectedWorkId}
              onSelectWork={openWork}
              recentlyUpdatedWorkIds={recentlyUpdatedWorkIds}
              showCompleted={showCompleted}
              onToggleShowCompleted={setShowCompleted}
              onWorkMutated={() => {
                if (selectedProjectId) void loadProjectData(selectedProjectId);
                void loadProjects();
              }}
              onUnsavedChange={handleUnsavedChange}
              onNotify={notify}
              onOpenTranscript={openTranscript}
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

          {section === "scorecard" && (
            <ScorecardWorkspace
              projectId={selectedProjectId}
              refreshSignal={scorecardTick}
              onOpenWork={openTask}
              onOpenTranscript={openTranscript}
              onNotify={notify}
            />
          )}

          {section === "knowledge" && (
            <KnowledgeWorkspace
              projectId={selectedProjectId}
              refreshSignal={knowledgeTick}
              onUnsavedChange={handleUnsavedChange}
              confirmLeave={confirmLeave}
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
              initialSessionRef={transcriptTarget?.sessionRef ?? null}
              initialQuery={transcriptTarget?.sessionRef ?? null}
              initialSessionToken={transcriptTarget?.token}
            />
          )}
        </main>

        {drawerOpen && (
          <ActivityDrawer
            overlay={!wide}
            events={events}
            freshEventIds={freshEventIds}
            onSelectWork={(workId) => {
              if (selectedProjectId) openTask(selectedProjectId, workId);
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
            openTask(selectedProjectId, work.id);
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
