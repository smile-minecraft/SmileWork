import { useCallback, useEffect, useRef, useState } from "react";
import {
  Archive,
  ArrowLeft,
  GitCompare,
  History,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
} from "lucide-react";
import { api, ApiError } from "../lib/api";
import { formatRelativeTime, splitComma, splitLines } from "../lib/format";
import type {
  KnowledgeDetailPayload,
  KnowledgeEntryView,
  KnowledgeKind,
  KnowledgeLayer,
  KnowledgeType,
} from "../lib/types";
import { MarkdownEditor } from "./MarkdownEditor";
import { Sheet } from "./Sheet";

interface KnowledgeWorkspaceProps {
  projectId: string | null;
  refreshSignal: number;
  onUnsavedChange: (unsaved: boolean) => void;
  /** 有未儲存修改時先向使用者確認；回傳是否可以離開。 */
  confirmLeave: () => boolean;
  onNotify: (message: string, isError?: boolean) => void;
}

function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    return `${err.message}${err.nextAction ? `（${err.nextAction}）` : ""}`;
  }
  return fallback;
}

export function KnowledgeWorkspace({
  projectId,
  refreshSignal,
  onUnsavedChange,
  confirmLeave,
  onNotify,
}: KnowledgeWorkspaceProps) {
  const [scope, setScope] = useState<"all" | "project" | "global">("all");
  const [statusFilter, setStatusFilter] = useState<"active" | "retired" | "all">("active");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<KnowledgeEntryView[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<KnowledgeDetailPayload | null>(null);
  const [loadingList, setLoadingList] = useState(false);

  // Editor state
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [pinned, setPinned] = useState(false);
  const [tagsText, setTagsText] = useState("");
  const [scopePathsText, setScopePathsText] = useState("");
  const [content, setContent] = useState("");
  const [reason, setReason] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const [diffView, setDiffView] = useState<{ version: number; diff: string } | null>(null);

  // Create modal
  const [showCreate, setShowCreate] = useState(false);
  const [newId, setNewId] = useState("");
  // 沒有專案時 project 層是 disabled 的，預設直接落在全域層才不會卡住。
  const [newLayer, setNewLayer] = useState<KnowledgeLayer>(projectId ? "project" : "global");
  const [newKind, setNewKind] = useState<KnowledgeKind>("memory");
  const [newType, setNewType] = useState<KnowledgeType>("decision");
  const [newTitle, setNewTitle] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newScopePaths, setNewScopePaths] = useState("");
  const [newContent, setNewContent] = useState("");

  const loadList = useCallback(async () => {
    setLoadingList(true);
    try {
      const effectiveScope = scope === "project" && !projectId ? "all" : scope;
      const res = await api.listKnowledge({
        projectId: projectId ?? undefined,
        scope: effectiveScope,
        status: statusFilter,
        query: query.trim() || undefined,
      });
      setItems(res.items);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "讀取知識清單失敗。", true);
    } finally {
      setLoadingList(false);
    }
  }, [projectId, scope, statusFilter, query, onNotify]);

  useEffect(() => {
    void loadList();
  }, [loadList, refreshSignal]);

  const selectedIdRef = useRef<number | null>(selectedId);
  selectedIdRef.current = selectedId;

  const loadDetail = useCallback(
    async (entryId: number) => {
      try {
        const res = await api.getKnowledge(entryId);
        // 連續點選不同項目時，丟掉較慢回來的舊回應。
        if (selectedIdRef.current !== entryId) return;
        setDetail(res);
        setTitle(res.entry.title);
        setDescription(res.entry.description);
        setPinned(res.entry.pinned);
        setTagsText(res.entry.tags.join(", "));
        setScopePathsText(res.entry.scopePaths.join("\n"));
        setContent(res.content);
        setReason("");
        setDirty(false);
        setConflict(null);
        setDiffView(null);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "讀取知識內容失敗。", true);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    setDetail(null);
    setDirty(false);
    if (selectedId !== null) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  useEffect(() => {
    onUnsavedChange(dirty);
    return () => onUnsavedChange(false);
  }, [dirty, onUnsavedChange]);

  const selectEntry = (entryId: number | null) => {
    if (entryId === selectedId || !confirmLeave()) return;
    setSelectedId(entryId);
  };

  const reportWriteError = (err: unknown) => {
    if (err instanceof ApiError && err.code.endsWith("VERSION_CONFLICT")) {
      setConflict(
        `版本衝突：這筆知識已被更新（${err.message}）。你的修改仍保留在畫面上，請先複製需要的內容再載入最新版。`,
      );
      return;
    }
    onNotify(describeError(err, "連線失敗，內容已保留，請稍後再試。"), true);
  };

  const handleSave = async () => {
    if (!detail) return;
    setSaving(true);
    setConflict(null);
    try {
      await api.updateKnowledge(detail.entry.id, {
        expectedVersion: detail.entry.version,
        title: title.trim(),
        description: description.trim(),
        pinned,
        tags: splitComma(tagsText),
        scopePaths: splitLines(scopePathsText),
        content,
        reason: reason.trim() || undefined,
      });
      onNotify("知識已儲存為新版本。");
      await Promise.all([loadDetail(detail.entry.id), loadList()]);
    } catch (err) {
      reportWriteError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleStatus = async () => {
    if (!detail || !confirmLeave()) return;
    const nextStatus = detail.entry.status === "active" ? "retired" : "active";
    setSaving(true);
    try {
      await api.setKnowledgeStatus(detail.entry.id, nextStatus, detail.entry.version);
      onNotify(nextStatus === "retired" ? "知識已標記為退役。" : "知識已重新啟用。");
      await Promise.all([loadDetail(detail.entry.id), loadList()]);
    } catch (err) {
      reportWriteError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleViewDiff = async (version: number) => {
    if (!detail) return;
    try {
      const res = await api.diffKnowledge(detail.entry.id, version);
      setDiffView({ version, diff: res.diff });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "無法載入差異。", true);
    }
  };

  const handleRevert = async (version: number) => {
    if (!detail || !confirmLeave()) return;
    setSaving(true);
    try {
      await api.revertKnowledge(detail.entry.id, version, detail.entry.version);
      onNotify(`已建立新版本並還原至 v${version} 內容。`);
      await Promise.all([loadDetail(detail.entry.id), loadList()]);
    } catch (err) {
      reportWriteError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleCreate = async () => {
    if (!newId.trim() || !newTitle.trim() || !newContent.trim()) {
      onNotify("請填寫知識識別碼、標題與內容。", true);
      return;
    }
    setSaving(true);
    try {
      const res = await api.createKnowledge({
        knowledgeId: newId.trim(),
        layer: newLayer,
        projectId: newLayer === "project" ? projectId : null,
        kind: newKind,
        type: newType,
        title: newTitle.trim(),
        description: newDesc.trim(),
        scopePaths: splitLines(newScopePaths),
        content: newContent,
      });
      setShowCreate(false);
      setNewId("");
      setNewTitle("");
      setNewDesc("");
      setNewScopePaths("");
      setNewContent("");
      onNotify("已建立知識項目。");
      await loadList();
      setDirty(false);
      setSelectedId(res.entry.id);
    } catch (err) {
      onNotify(describeError(err, "建立失敗，內容已保留，請稍後再試。"), true);
    } finally {
      setSaving(false);
    }
  };

  const createHasInput = [newId, newTitle, newDesc, newScopePaths, newContent].some(
    (text) => text.trim() !== "",
  );
  const requestCloseCreate = () => {
    if (!createHasInput || window.confirm("要放棄尚未建立的知識內容嗎？")) setShowCreate(false);
  };

  return (
    <div className="workspace">
      <div className={`workspace-toolbar ${selectedId !== null ? "hide-compact" : ""}`}>
        <div className="toolbar-row">
          <div className="search-box">
            <Search size={14} />
            <input
              className="input"
              type="search"
              aria-label="搜尋知識"
              placeholder="搜尋標題、ID、標籤或內文…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              if (!confirmLeave()) return;
              // 沒有專案時 project 層是 disabled 的，改預設選全域層才不會卡住。
              setNewLayer(projectId ? "project" : "global");
              setShowCreate(true);
            }}
          >
            <Plus size={14} /> 新增知識
          </button>
        </div>
        <div className="toolbar-filters open">
          <select
            className="select"
            aria-label="知識範圍"
            value={scope}
            onChange={(e) => setScope(e.target.value as "all" | "project" | "global")}
          >
            <option value="all">專案與全域</option>
            <option value="project" disabled={!projectId}>
              僅目前專案
            </option>
            <option value="global">僅全域</option>
          </select>
          <select
            className="select"
            aria-label="知識狀態"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "active" | "retired" | "all")}
          >
            <option value="active">啟用中</option>
            <option value="retired">已退役</option>
            <option value="all">全部狀態</option>
          </select>
        </div>
      </div>

      <div className={`two-col-workspace ${selectedId !== null ? "has-detail" : ""}`}>
        <div className="list-column">
          <div className="list-scroll">
            {loadingList && items.length === 0 ? (
              <div className="empty-state" role="status">
                載入知識庫中…
              </div>
            ) : items.length === 0 ? (
              <div className="empty-state">找不到符合條件的知識。</div>
            ) : (
              items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`list-item-btn ${selectedId === item.id ? "selected" : ""}`}
                  aria-current={selectedId === item.id || undefined}
                  onClick={() => selectEntry(item.id)}
                >
                  <span className="row-between">
                    <span className="list-item-title">
                      {item.pinned && <Pin size={12} aria-label="已置頂" />}
                      {item.title}
                    </span>
                    <span className="mono field-hint">v{item.currentVersion}</span>
                  </span>
                  <span className="inline-wrap">
                    <span className="tag-pill">{item.layer}</span>
                    <span className="tag-pill">{item.type}</span>
                    {item.status === "retired" && (
                      <span className="badge status-cancelled">退役</span>
                    )}
                  </span>
                  <span className="field-hint break-anywhere">
                    <span className="mono">{item.knowledgeId}</span> ·{" "}
                    {formatRelativeTime(item.updatedAt)}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="detail-column">
          {!detail ? (
            <div className="empty-state" role="status">
              {selectedId !== null ? (
                <>
                  <span>讀取知識內容中…</span>
                  <button
                    type="button"
                    className="btn only-compact"
                    onClick={() => selectEntry(null)}
                  >
                    <ArrowLeft size={14} /> 返回清單
                  </button>
                </>
              ) : (
                <>
                  <strong>選擇左側任一知識項目</strong>
                  <span className="field-hint">
                    可編輯 Markdown、檢視版本差異或還原歷史版本。
                  </span>
                </>
              )}
            </div>
          ) : (
            <>
              <div className="detail-header">
                <button
                  type="button"
                  className="btn btn-ghost btn-icon only-compact"
                  onClick={() => selectEntry(null)}
                  aria-label="返回知識清單"
                >
                  <ArrowLeft size={17} />
                </button>
                <div className="detail-heading">
                  <h2 className="truncate">{title || detail.entry.title}</h2>
                  <span className="inline-wrap">
                    <span className="tag-pill">{detail.entry.layer}</span>
                    <span className="tag-pill">{detail.entry.kind}</span>
                    <span className="tag-pill">{detail.entry.type}</span>
                    <span className="field-hint break-anywhere">
                      <span className="mono">{detail.entry.knowledgeId}</span> · v
                      {detail.entry.currentVersion} · 讀取 {detail.usage.readCount} 次
                    </span>
                  </span>
                </div>
                <div className="detail-actions">
                  <button
                    type="button"
                    className="btn"
                    disabled={saving}
                    onClick={() => void handleToggleStatus()}
                  >
                    <Archive size={14} />
                    {detail.entry.status === "active" ? "標記退役" : "重新啟用"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!dirty || saving}
                    onClick={() => void handleSave()}
                  >
                    {saving ? "儲存中…" : "儲存為新版本"}
                  </button>
                </div>
              </div>

              <div className="detail-scroll">
                {conflict && (
                  <div className="banner banner-error" role="alert">
                    <div className="banner-text">
                      <ShieldAlert size={16} />
                      <span>{conflict}</span>
                    </div>
                    <div className="banner-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          if (confirmLeave()) void loadDetail(detail.entry.id);
                        }}
                      >
                        <RefreshCw size={12} /> 載入最新版
                      </button>
                    </div>
                  </div>
                )}

                <div className="field-grid">
                  <label className="field">
                    <span className="field-label">標題</span>
                    <input
                      className="input"
                      value={title}
                      onChange={(e) => {
                        setTitle(e.target.value);
                        setDirty(true);
                      }}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">簡介</span>
                    <input
                      className="input"
                      value={description}
                      onChange={(e) => {
                        setDescription(e.target.value);
                        setDirty(true);
                      }}
                    />
                  </label>
                </div>

                <MarkdownEditor
                  key={detail.entry.id}
                  label="Markdown 內容"
                  size="large"
                  initialMode="split"
                  value={content}
                  onChange={(next) => {
                    setContent(next);
                    setDirty(true);
                  }}
                />

                <div className="field-grid">
                  <label className="field">
                    <span className="field-label">更新理由（寫入版本歷史）</span>
                    <input
                      className="input"
                      placeholder="簡述本次修改原因…"
                      value={reason}
                      onChange={(e) => {
                        setReason(e.target.value);
                        setDirty(true);
                      }}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">標籤（逗號分隔）</span>
                    <input
                      className="input"
                      value={tagsText}
                      onChange={(e) => {
                        setTagsText(e.target.value);
                        setDirty(true);
                      }}
                    />
                  </label>
                </div>

                <label className="field">
                  <span className="field-label">適用路徑 glob（scopePaths，每行一條）</span>
                  <textarea
                    className="textarea mono"
                    rows={2}
                    value={scopePathsText}
                    onChange={(e) => {
                      setScopePathsText(e.target.value);
                      setDirty(true);
                    }}
                  />
                </label>

                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={pinned}
                    onChange={(e) => {
                      setPinned(e.target.checked);
                      setDirty(true);
                    }}
                  />
                  <Pin size={13} /> 在清單置頂
                </label>

                {diffView && (
                  <div className="evidence-card">
                    <div className="row-between">
                      <strong>版本 v{diffView.version} 與前一版差異</strong>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setDiffView(null)}
                      >
                        關閉差異
                      </button>
                    </div>
                    <pre className="code-block">
                      {diffView.diff.split("\n").map((line, i) => (
                        <div
                          key={i}
                          className={
                            line.startsWith("+") && !line.startsWith("+++")
                              ? "diff-line-add"
                              : line.startsWith("-") && !line.startsWith("---")
                                ? "diff-line-del"
                                : line.startsWith("@@")
                                  ? "diff-line-hunk"
                                  : undefined
                          }
                        >
                          {line}
                        </div>
                      ))}
                    </pre>
                  </div>
                )}

                <div className="field">
                  <h3 className="field-label inline-wrap">
                    <History size={14} /> 版本歷史（共 {detail.versions.length} 版）
                  </h3>
                  <ul className="version-list">
                    {detail.versions.map((ver) => (
                      <li key={ver.version} className="version-row">
                        <div>
                          <div className="inline-wrap">
                            <strong className="mono">v{ver.version}</strong>
                            <span>{ver.actor}</span>
                            {ver.version === detail.entry.currentVersion && (
                              <span className="badge status-done">目前版本</span>
                            )}
                          </div>
                          <div className="field-hint break-anywhere">
                            {ver.reason || "無備註"} · {formatRelativeTime(ver.createdAt)} ·{" "}
                            {ver.bytes} B
                          </div>
                        </div>
                        <div className="version-actions">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleViewDiff(ver.version)}
                          >
                            <GitCompare size={13} /> 差異
                          </button>
                          {ver.version !== detail.entry.currentVersion && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={saving}
                              onClick={() => void handleRevert(ver.version)}
                            >
                              <RotateCcw size={13} /> 還原此版
                            </button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {showCreate && (
        <Sheet
          title={<strong>建立知識項目</strong>}
          label="建立知識項目"
          onClose={requestCloseCreate}
          footer={
            <>
              <button type="button" className="btn" onClick={requestCloseCreate}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving}
                onClick={() => void handleCreate()}
              >
                {saving ? "建立中…" : "建立"}
              </button>
            </>
          }
        >
          <div className="field-grid">
            <label className="field">
              <span className="field-label">knowledgeId（英數連字號）</span>
              <input
                className="input mono"
                value={newId}
                onChange={(e) => setNewId(e.target.value)}
                placeholder="api-rate-limit-policy"
                autoCapitalize="none"
                autoCorrect="off"
              />
            </label>
            <label className="field">
              <span className="field-label">層級</span>
              <select
                className="select"
                value={newLayer}
                onChange={(e) => setNewLayer(e.target.value as KnowledgeLayer)}
              >
                <option value="project" disabled={!projectId}>
                  專案層（project）
                </option>
                <option value="global">全域層（global）</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">種類（kind）</span>
              <select
                className="select"
                value={newKind}
                onChange={(e) => setNewKind(e.target.value as KnowledgeKind)}
              >
                <option value="memory">記憶（memory）</option>
                <option value="skill">技能（skill）</option>
                <option value="document">文件（document）</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">分類（type）</span>
              <select
                className="select"
                value={newType}
                onChange={(e) => setNewType(e.target.value as KnowledgeType)}
              >
                <option value="decision">決策（decision）</option>
                <option value="pitfall">踩坑（pitfall）</option>
                <option value="lesson">教訓（lesson）</option>
                <option value="reference">參考（reference）</option>
                <option value="preference">偏好（preference）</option>
                <option value="document">文件（document）</option>
              </select>
            </label>
          </div>
          <label className="field">
            <span className="field-label">標題</span>
            <input
              className="input"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">簡短摘要</span>
            <input className="input" value={newDesc} onChange={(e) => setNewDesc(e.target.value)} />
          </label>
          <MarkdownEditor
            label="Markdown 內容"
            initialMode="edit"
            value={newContent}
            onChange={setNewContent}
          />
          <label className="field">
            <span className="field-label">適用路徑 glob（每行一條，選填）</span>
            <textarea
              className="textarea mono"
              rows={2}
              value={newScopePaths}
              onChange={(e) => setNewScopePaths(e.target.value)}
            />
          </label>
        </Sheet>
      )}
    </div>
  );
}
