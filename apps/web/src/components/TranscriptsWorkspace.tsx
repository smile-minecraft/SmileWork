import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, Search } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { formatRelativeTime } from "../lib/format";
import type { TranscriptHit, TranscriptTurn } from "../lib/types";

interface TranscriptsWorkspaceProps {
  projectPath: string | null;
  onNotify: (message: string, isError?: boolean) => void;
  /** 從 Scorecard／WorkInspector 跳轉時直接載入指定 session。 */
  initialSessionRef?: string | null;
  initialQuery?: string | null;
  /** 重複跳轉到同一 session 時用來重新觸發載入。 */
  initialSessionToken?: number;
}

export function TranscriptsWorkspace({
  projectPath,
  onNotify,
  initialSessionRef,
  initialQuery,
  initialSessionToken,
}: TranscriptsWorkspaceProps) {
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

  const openSession = useCallback(async (sessionRef: string, fromTurn = 1, append = false) => {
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
  }, [onNotify]);

  // 從其他工作區帶 session 進來時，直接讀取該對話並保留 ref 供搜尋框顯示。
  useEffect(() => {
    if (!initialSessionRef) return;
    setQuery(initialQuery ?? initialSessionRef);
    setSearchedOnce(false);
    setHits([]);
    void openSession(initialSessionRef);
  }, [initialSessionRef, initialQuery, initialSessionToken, openSession]);

  return (
    <div className="workspace">
      <form
        className={`workspace-toolbar ${activeSession ? "hide-compact" : ""}`}
        onSubmit={handleSearch}
      >
        <div className="toolbar-row">
          <div className="search-box">
            <Search size={14} />
            <input
              className="input"
              type="search"
              aria-label="搜尋對話索引"
              placeholder="輸入關鍵字搜尋對話…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <button
            type="submit"
            className="btn btn-primary"
            disabled={searching || !query.trim()}
          >
            {searching ? "搜尋中…" : "搜尋"}
          </button>
        </div>
        <div className="toolbar-filters open">
          <select
            className="select"
            aria-label="對話來源"
            value={source}
            onChange={(e) => setSource(e.target.value)}
          >
            <option value="">所有宿主</option>
            <option value="claude">Claude Code</option>
            <option value="codex">Codex</option>
            <option value="opencode">OpenCode</option>
            <option value="pi">Pi</option>
          </select>

          {projectPath && (
            <label className="check-label">
              <input
                type="checkbox"
                checked={limitToProject}
                onChange={(e) => setLimitToProject(e.target.checked)}
              />
              僅限目前專案
            </label>
          )}
        </div>
      </form>

      <div className={`two-col-workspace ${activeSession ? "has-detail" : ""}`}>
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
                  <div className="row-between">
                    <span className="tag-pill">
                      {hit.source} · #{hit.turn} ({hit.role})
                    </span>
                    <span className="field-hint">{formatRelativeTime(hit.at)}</span>
                  </div>
                  <div className="snippet">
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
              <div className="detail-header">
                <button
                  type="button"
                  className="btn btn-ghost btn-icon only-compact"
                  onClick={() => setActiveSession(null)}
                  aria-label="返回搜尋結果"
                >
                  <ArrowLeft size={17} />
                </button>
                <div className="detail-heading">
                  <h2 className="truncate">{activeSession.source} 對話紀錄</h2>
                  <span className="mono field-hint truncate" title={activeSession.sessionRef}>
                    {activeSession.sessionRef}
                  </span>
                </div>
              </div>

              <div className="detail-scroll">
                {activeSession.turns.map((turn) => (
                  <div key={turn.turn} className="evidence-card">
                    <div className="event-row-top">
                      <span>
                        <strong className="mono">#{turn.turn}</strong> · {turn.role}
                        {turn.toolName ? ` (${turn.toolName})` : ""}
                      </span>
                      <span className="field-hint">{formatRelativeTime(turn.at)}</span>
                    </div>
                    <pre className="code-block transcript-turn">{turn.text}</pre>
                  </div>
                ))}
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
            </>
          )}
        </div>
      </div>
    </div>
  );
}
