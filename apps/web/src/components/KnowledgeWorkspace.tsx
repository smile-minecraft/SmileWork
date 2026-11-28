import { useCallback, useEffect, useState } from "react";
import { Archive, GitCompare, History, Pin, Plus, RotateCcw, Search, X } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { formatRelativeTime, splitComma, splitLines } from "../lib/format";
import type {
  KnowledgeDetailPayload,
  KnowledgeEntryView,
  KnowledgeKind,
  KnowledgeLayer,
  KnowledgeType,
} from "../lib/types";

interface KnowledgeWorkspaceProps {
  projectId: string | null;
  refreshSignal: number;
  onNotify: (message: string, isError?: boolean) => void;
}

export function KnowledgeWorkspace({
  projectId,
  refreshSignal,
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
  const [diffView, setDiffView] = useState<{ version: number; diff: string } | null>(null);

  // Create modal
  const [showCreate, setShowCreate] = useState(false);
  const [newId, setNewId] = useState("");
  const [newLayer, setNewLayer] = useState<KnowledgeLayer>("project");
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

  const loadDetail = useCallback(
    async (entryId: number) => {
      try {
        const res = await api.getKnowledge(entryId);
        setDetail(res);
        setTitle(res.entry.title);
        setDescription(res.entry.description);
        setPinned(res.entry.pinned);
        setTagsText(res.entry.tags.join(", "));
        setScopePathsText(res.entry.scopePaths.join("\n"));
        setContent(res.content);
        setReason("");
        setDirty(false);
        setDiffView(null);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "讀取知識內容失敗。", true);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    if (selectedId !== null) {
      void loadDetail(selectedId);
    } else {
      setDetail(null);
    }
  }, [selectedId, loadDetail]);

  const handleSave = async () => {
    if (!detail) return;
    setSaving(true);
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
      if (err instanceof ApiError) {
        onNotify(`${err.message}${err.nextAction ? `（${err.nextAction}）` : ""}`, true);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleStatus = async () => {
    if (!detail) return;
    const nextStatus = detail.entry.status === "active" ? "retired" : "active";
    setSaving(true);
    try {
      await api.setKnowledgeStatus(detail.entry.id, nextStatus, detail.entry.version);
      onNotify(nextStatus === "retired" ? "知識已標記為退役。" : "知識已重新啟用。");
      await Promise.all([loadDetail(detail.entry.id), loadList()]);
    } catch (err) {
      if (err instanceof ApiError) onNotify(err.message, true);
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
    if (!detail) return;
    setSaving(true);
    try {
      await api.revertKnowledge(detail.entry.id, version, detail.entry.version);
      onNotify(`已建立新版本並還原至 v${version} 內容。`);
      await Promise.all([loadDetail(detail.entry.id), loadList()]);
    } catch (err) {
      if (err instanceof ApiError) onNotify(err.message, true);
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
      setSelectedId(res.entry.id);
    } catch (err) {
      if (err instanceof ApiError) {
        onNotify(`${err.message}${err.nextAction ? `（${err.nextAction}）` : ""}`, true);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div className="workspace-toolbar">
        <div className="toolbar-group">
          <div className="search-box">
            <Search size={14} />
            <input
              className="input"
              placeholder="搜尋知識標題、ID、標籤或內文…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <select
            className="select"
            value={scope}
            onChange={(e) => setScope(e.target.value as "all" | "project" | "global")}
          >
            <option value="all">全部範圍（專案 + 全域）</option>
            <option value="project" disabled={!projectId}>
              僅目前專案
            </option>
            <option value="global">僅全域</option>
          </select>
          <select
            className="select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "active" | "retired" | "all")}
          >
            <option value="active">啟用中</option>
            <option value="retired">已退役</option>
            <option value="all">全部狀態</option>
          </select>
        </div>

        <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowCreate(true)}>
          <Plus size={14} /> 新增知識
        </button>
      </div>

      <div className="two-col-workspace">
        <div className="list-column">
          <div className="list-scroll">
            {loadingList && items.length === 0 ? (
              <div className="empty-state">載入知識庫中…</div>
            ) : items.length === 0 ? (
              <div className="empty-state">找不到符合條件的知識。</div>
            ) : (
              items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`list-item-btn ${selectedId === item.id ? "selected" : ""}`}
                  onClick={() => setSelectedId(item.id)}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <span style={{ fontWeight: 600, fontSize: 13.5, wordBreak: "break-word" }}>
                      {item.pinned ? "📌 " : ""}
                      {item.title}
                    </span>
                    <span className="mono field-hint" style={{ fontSize: 11 }}>
                      v{item.currentVersion}
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                    <span className="tag-pill">{item.layer}</span>
                    <span className="tag-pill">{item.type}</span>
                    {item.status === "retired" && <span className="badge status-cancelled">退役</span>}
                  </div>
                  <div className="mono field-hint" style={{ fontSize: 11 }}>
                    {item.knowledgeId} · {formatRelativeTime(item.updatedAt)}
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="detail-column">
          {!detail ? (
            <div className="empty-state">
              <strong>選擇左側任一知識項目</strong>
              <span className="field-hint">可即時編輯 Markdown、檢視版本差異或一鍵還原歷史版本。</span>
            </div>
          ) : (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
                <div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                    <span className="tag-pill">{detail.entry.layer}</span>
                    <span className="tag-pill">{detail.entry.kind}</span>
                    <span className="tag-pill">{detail.entry.type}</span>
                    <span className="mono field-hint" style={{ fontSize: 12 }}>
                      {detail.entry.knowledgeId} · 版本 v{detail.entry.currentVersion} · 讀取 {detail.usage.readCount} 次
                    </span>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="btn btn-sm" onClick={() => void handleToggleStatus()}>
                    <Archive size={13} />
                    {detail.entry.status === "active" ? "標記退役" : "重新啟用"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!dirty || saving}
                    onClick={() => void handleSave()}
                  >
                    {saving ? "儲存中…" : "儲存為新版本"}
                  </button>
                </div>
              </div>

              <div className="field-grid">
                <div className="field">
                  <label className="field-label">標題</label>
                  <input
                    className="input"
                    value={title}
                    onChange={(e) => {
                      setTitle(e.target.value);
                      setDirty(true);
                    }}
                  />
                </div>
                <div className="field">
                  <label className="field-label">簡介</label>
                  <input
                    className="input"
                    value={description}
                    onChange={(e) => {
                      setDescription(e.target.value);
                      setDirty(true);
                    }}
                  />
                </div>
              </div>

              <div className="field-grid">
                <div className="field">
                  <label className="field-label">標籤（逗號分隔）</label>
                  <input
                    className="input"
                    value={tagsText}
                    onChange={(e) => {
                      setTagsText(e.target.value);
                      setDirty(true);
                    }}
                  />
                </div>
                <div className="field">
                  <label className="field-label">更新理由（寫入版本歷史）</label>
                  <input
                    className="input"
                    placeholder="簡述本次修改原因…"
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value);
                      setDirty(true);
                    }}
                  />
                </div>
              </div>

              <div className="field">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <label className="field-label">適用路徑 glob（scopePaths，每行一條）</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={pinned}
                      onChange={(e) => {
                        setPinned(e.target.checked);
                        setDirty(true);
                      }}
                    />
                    <Pin size={12} /> 置頂
                  </label>
                </div>
                <textarea
                  className="textarea mono"
                  rows={2}
                  value={scopePathsText}
                  onChange={(e) => {
                    setScopePathsText(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>

              <div className="field">
                <label className="field-label">Markdown 內容</label>
                <textarea
                  className="textarea mono"
                  rows={14}
                  value={content}
                  onChange={(e) => {
                    setContent(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>

              {diffView && (
                <div className="evidence-card">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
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
                <span className="field-label" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <History size={14} /> 版本歷史（共 {detail.versions.length} 版）
                </span>
                {detail.versions.map((ver) => (
                  <div
                    key={ver.version}
                    className="evidence-card"
                    style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}
                  >
                    <div>
                      <div>
                        <strong className="mono">v{ver.version}</strong> · {ver.actor}
                        {ver.version === detail.entry.currentVersion && (
                          <span className="badge status-done" style={{ marginLeft: 6 }}>
                            目前版本
                          </span>
                        )}
                      </div>
                      <div className="field-hint">
                        {ver.reason || "無備註"} · {formatRelativeTime(ver.createdAt)} · {ver.bytes} B
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleViewDiff(ver.version)}
                      >
                        <GitCompare size={13} /> Diff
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
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {showCreate && (
        <div className="modal-backdrop" onClick={() => setShowCreate(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <strong>建立知識項目</strong>
              <button
                type="button"
                className="btn btn-ghost btn-icon btn-sm"
                onClick={() => setShowCreate(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="field-grid">
                <div className="field">
                  <label className="field-label">knowledgeId（英數連字號）</label>
                  <input
                    className="input mono"
                    value={newId}
                    onChange={(e) => setNewId(e.target.value)}
                    placeholder="api-rate-limit-policy"
                  />
                </div>
                <div className="field">
                  <label className="field-label">層級</label>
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
                </div>
                <div className="field">
                  <label className="field-label">種類（kind）</label>
                  <select
                    className="select"
                    value={newKind}
                    onChange={(e) => setNewKind(e.target.value as KnowledgeKind)}
                  >
                    <option value="memory">記憶（memory）</option>
                    <option value="skill">技能（skill）</option>
                    <option value="document">文件（document）</option>
                  </select>
                </div>
                <div className="field">
                  <label className="field-label">分類（type）</label>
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
                </div>
              </div>
              <div className="field">
                <label className="field-label">標題</label>
                <input
                  className="input"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label">簡短摘要</label>
                <input
                  className="input"
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label">適用路徑 glob（每行一條，選填）</label>
                <textarea
                  className="textarea mono"
                  rows={2}
                  value={newScopePaths}
                  onChange={(e) => setNewScopePaths(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label">Markdown 內容</label>
                <textarea
                  className="textarea mono"
                  rows={8}
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowCreate(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving}
                onClick={() => void handleCreate()}
              >
                建立
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
