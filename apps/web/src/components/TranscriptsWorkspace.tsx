import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, Search } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { formatRelativeTime } from "../lib/format";
import type {
  TranscriptHit,
  TranscriptSearchPayload,
  TranscriptSessionPayload,
} from "../lib/types";

interface TranscriptsWorkspaceProps {
  projectPath: string | null;
  onNotify: (message: string, isError?: boolean) => void;
  /** 從 Scorecard／WorkInspector 跳轉時直接載入指定 session。 */
  initialSessionRef?: string | null;
  initialQuery?: string | null;
  /** 重複跳轉到同一 session 時用來重新觸發載入。 */
  initialSessionToken?: number;
}

/** 後端舊資料可能沒帶 source；sessionRef 的格式是「來源:識別碼」，退回用前綴顯示。 */
export function sessionSourceLabel(session: { source?: string; sessionRef: string }): string {
  if (session.source) return session.source;
  const separator = session.sessionRef.indexOf(":");
  return separator > 0 ? session.sessionRef.slice(0, separator) : "未知來源";
}

export interface TranscriptHitListProps {
  results: TranscriptHit[];
  activeSessionRef: string | null;
  /** 沒有命中時顯示的訊息；索引還沒建好時不能講成「找不到」。 */
  emptyMessage: string;
  onOpen: (hit: TranscriptHit) => void;
}

/** 純顯示區塊：搜尋命中清單，與渲染測試共用同一份後端 search 回應。 */
export function TranscriptHitList({
  results,
  activeSessionRef,
  emptyMessage,
  onOpen,
}: TranscriptHitListProps) {
  if (results.length === 0) {
    return <div className="empty-state">{emptyMessage}</div>;
  }
  return (
    <>
      {results.map((hit, idx) => (
        <button
          key={`${hit.sessionRef}:${hit.turn}:${idx}`}
          type="button"
          className={`list-item-btn ${activeSessionRef === hit.sessionRef ? "selected" : ""}`}
          onClick={() => onOpen(hit)}
        >
          <div className="row-between">
            <span className="tag-pill">
              {hit.source} · #{hit.turn} ({hit.role})
            </span>
            <span className="field-hint">{formatRelativeTime(hit.at)}</span>
          </div>
          <div className="snippet">{hit.text}</div>
        </button>
      ))}
    </>
  );
}

export interface TranscriptSessionViewProps {
  session: TranscriptSessionPayload;
  loadingMore: boolean;
  onBack: () => void;
  onLoadMore: (fromTurn: number) => void;
}

/** 純顯示區塊：單一對話的訊息列表，與渲染測試共用同一份後端 session 回應。 */
export function TranscriptSessionView({
  session,
  loadingMore,
  onBack,
  onLoadMore,
}: TranscriptSessionViewProps) {
  const nextTurn = session.nextTurn;
  return (
    <>
      <div className="detail-header">
        <button
          type="button"
          className="btn btn-ghost btn-icon only-compact"
          onClick={onBack}
          aria-label="返回搜尋結果"
        >
          <ArrowLeft size={17} />
        </button>
        <div className="detail-heading">
          <h2 className="truncate">{sessionSourceLabel(session)} 對話紀錄</h2>
          <span className="mono field-hint truncate" title={session.sessionRef}>
            {session.sessionRef}
          </span>
        </div>
      </div>

      <div className="detail-scroll">
        {session.entries.map((entry, index) => (
          <div key={`${entry.turn}:${entry.role}:${index}`} className="evidence-card">
            <div className="event-row-top">
              <span>
                <strong className="mono">#{entry.turn}</strong> · {entry.role}
                {entry.toolName ? ` (${entry.toolName})` : ""}
              </span>
              <span className="field-hint">{formatRelativeTime(entry.at)}</span>
            </div>
            <pre className="code-block transcript-turn">{entry.text}</pre>
          </div>
        ))}
        {nextTurn !== null && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={loadingMore}
            onClick={() => onLoadMore(nextTurn)}
          >
            {loadingMore ? "載入中…" : `載入後續回合（從 #${nextTurn}）`}
          </button>
        )}
      </div>
    </>
  );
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
  const [results, setResults] = useState<TranscriptHit[]>([]);
  const [searchMeta, setSearchMeta] = useState<{
    indexing: boolean;
    indexReady: boolean;
    warnings: TranscriptSearchPayload["warnings"];
  } | null>(null);
  const [searchedOnce, setSearchedOnce] = useState(false);

  const [activeSession, setActiveSession] = useState<TranscriptSessionPayload | null>(null);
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
      setResults(res.results);
      setSearchMeta({
        indexing: res.indexing,
        indexReady: res.index.ready,
        warnings: res.warnings,
      });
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

  const openSession = useCallback(
    async (sessionRef: string, fromTurn = 1, append = false) => {
      setLoadingSession(true);
      try {
        const res = await api.readTranscriptSession(sessionRef, fromTurn, 15);
        setActiveSession((prev) =>
          append && prev && prev.sessionRef === res.sessionRef
            ? { ...res, entries: [...prev.entries, ...res.entries] }
            : res,
        );
      } catch (err) {
        if (err instanceof ApiError) onNotify(err.message, true);
      } finally {
        setLoadingSession(false);
      }
    },
    [onNotify],
  );

  // 從其他工作區帶 session 進來時，直接讀取該對話並保留 ref 供搜尋框顯示。
  useEffect(() => {
    if (!initialSessionRef) return;
    setQuery(initialQuery ?? initialSessionRef);
    setSearchedOnce(false);
    setResults([]);
    setSearchMeta(null);
    void openSession(initialSessionRef);
  }, [initialSessionRef, initialQuery, initialSessionToken, openSession]);

  const emptyMessage = searchMeta?.indexing
    ? "對話索引正在建立中，完成後再搜尋一次。"
    : searchMeta && !searchMeta.indexReady
      ? "對話索引尚未建立，請先執行一次 transcripts index 後再搜尋。"
      : "找不到符合關鍵字的對話片段。";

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
            <option value="workbee">WorkBee</option>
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
            {searchMeta && searchMeta.warnings.length > 0 && (
              <div className="field-hint">
                索引警告：
                {searchMeta.warnings
                  .map((warning) => `${warning.source}（${warning.occurrences} 次）`)
                  .join("、")}
              </div>
            )}
            {!searchedOnce ? (
              <div className="empty-state">
                <strong>按需搜尋對話索引</strong>
                <span className="field-hint">
                  為了不造成大型對話資料庫卡頓，這裡只在你主動輸入關鍵字時分頁查詢現有索引。
                </span>
              </div>
            ) : (
              <TranscriptHitList
                results={results}
                activeSessionRef={activeSession?.sessionRef ?? null}
                emptyMessage={emptyMessage}
                onOpen={(hit) => void openSession(hit.sessionRef, Math.max(1, hit.turn - 2))}
              />
            )}
          </div>
        </div>

        <div className="detail-column">
          {!activeSession ? (
            <div className="empty-state">選擇左側任一命中片段以閱讀完整對話上下文。</div>
          ) : (
            <TranscriptSessionView
              session={activeSession}
              loadingMore={loadingSession}
              onBack={() => setActiveSession(null)}
              onLoadMore={(fromTurn) =>
                void openSession(activeSession.sessionRef, fromTurn, true)
              }
            />
          )}
        </div>
      </div>
    </div>
  );
}
