import { useState, type FormEvent } from "react";
import { Search } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { formatRelativeTime } from "../lib/format";
import type { TranscriptHit, TranscriptTurn } from "../lib/types";

interface TranscriptsWorkspaceProps {
  projectPath: string | null;
  onNotify: (message: string, isError?: boolean) => void;
}

export function TranscriptsWorkspace({ projectPath, onNotify }: TranscriptsWorkspaceProps) {
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("");
  const [limitToProject, setLimitToProject] = useState(true);
  const [searching, setSearching] = useState(false);
  const [hits, setHits] = useState<TranscriptHit[]>([]);
  const [searchedOnce, setSearchedOnce] = useState(false);

  const [activeSession, setActiveSession] = useState<{
    sessionRef: string;
    source: string;
    projectPath: string | null;
    turns: TranscriptTurn[];
    nextTurn: number | null;
  } | null>(null);
  const [loadingSession, setLoadingSession] = useState(false);

  const handleSearch = async (e: FormEvent) => {
    e.preventDefault();
    if (!query.trim()) return;
    setSearching(true);
    setSearchedOnce(true);
    try {
      const res = await api.searchTranscripts({
        query: query.trim(),
        projectPath: limitToProject && projectPath ? projectPath : undefined,
        source: source || undefined,
        limit: 30,
      });
      setHits(res.hits);
    } catch (err) {
      if (err instanceof ApiError) {
        onNotify(`${err.message}${err.nextAction ? `（${err.nextAction}）` : ""}`, true);
      } else {
        onNotify("搜尋對話紀錄失敗。", true);
      }
    } finally {
      setSearching(false);
    }
  };

  const openSession = async (sessionRef: string, fromTurn = 1, append = false) => {
    setLoadingSession(true);
    try {
      const res = await api.readTranscriptSession(sessionRef, fromTurn, 15);
      setActiveSession((prev) =>
        append && prev && prev.sessionRef === res.sessionRef
          ? {
              ...res,
              turns: [...prev.turns, ...res.turns],
            }
          : res,
      );
    } catch (err) {
      if (err instanceof ApiError) onNotify(err.message, true);
    } finally {
      setLoadingSession(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <form className="workspace-toolbar" onSubmit={handleSearch}>
        <div className="toolbar-group" style={{ flex: 1 }}>
          <div className="search-box" style={{ flex: 1, maxWidth: 420 }}>
            <Search size={14} />
            <input
              className="input"
              style={{ width: "100%" }}
              placeholder="輸入關鍵字按 Enter 搜尋跨宿主對話索引…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <select className="select" value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">所有宿主</option>
            <option value="claude">Claude Code</option>
            <option value="codex">Codex</option>
            <option value="opencode">OpenCode</option>
            <option value="pi">Pi</option>
          </select>

          {projectPath && (
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={limitToProject}
                onChange={(e) => setLimitToProject(e.target.checked)}
              />
              僅限目前專案
            </label>
          )}

          <button type="submit" className="btn btn-primary btn-sm" disabled={searching || !query.trim()}>
            {searching ? "搜尋中…" : "搜尋"}
          </button>
        </div>
      </form>

      <div className="two-col-workspace">
        <div className="list-column">
          <div className="list-scroll">
            {!searchedOnce ? (
              <div className="empty-state">
                <strong>按需搜尋對話索引</strong>
                <span className="field-hint">
                  為了不造成大型對話資料庫卡頓，這裡只在你主動輸入關鍵字時分頁查詢現有索引。
                </span>
              </div>
            ) : hits.length === 0 ? (
              <div className="empty-state">找不到符合關鍵字的對話片段。</div>
            ) : (
              hits.map((hit, idx) => (
                <button
                  key={`${hit.sessionRef}:${hit.turn}:${idx}`}
                  type="button"
                  className={`list-item-btn ${
                    activeSession?.sessionRef === hit.sessionRef ? "selected" : ""
                  }`}
                  onClick={() => void openSession(hit.sessionRef, Math.max(1, hit.turn - 2))}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                    <span className="tag-pill">
                      {hit.source} · #{hit.turn} ({hit.role})
                    </span>
                    <span className="field-hint">{formatRelativeTime(hit.at)}</span>
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--ink-secondary)", lineHeight: 1.45 }}>
                    {hit.snippet}
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="detail-column">
          {!activeSession ? (
            <div className="empty-state">選擇左側任一命中片段以閱讀完整對話上下文。</div>
          ) : (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div>
                  <strong>{activeSession.source} 對話紀錄</strong>
                  <div className="mono field-hint" style={{ fontSize: 11.5 }}>
                    {activeSession.sessionRef}
                  </div>
                </div>
                {activeSession.nextTurn && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={loadingSession}
                    onClick={() =>
                      void openSession(activeSession.sessionRef, activeSession.nextTurn!, true)
                    }
                  >
                    {loadingSession ? "載入中…" : `載入後續回合（從 #${activeSession.nextTurn}）`}
                  </button>
                )}
              </div>

              {activeSession.turns.map((turn) => (
                <div key={turn.turn} className="evidence-card">
                  <div className="event-row-top">
                    <span>
                      <strong className="mono">#{turn.turn}</strong> · {turn.role}
                      {turn.toolName ? ` (${turn.toolName})` : ""}
                    </span>
                    <span className="field-hint">{formatRelativeTime(turn.at)}</span>
                  </div>
                  <pre className="code-block" style={{ maxHeight: 280 }}>
                    {turn.text}
                  </pre>
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
