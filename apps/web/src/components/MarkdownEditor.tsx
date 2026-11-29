import {
  useDeferredValue,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type UIEvent,
} from "react";
import {
  Bold,
  Code,
  Heading,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  Maximize2,
  Minimize2,
  Quote,
  SquareCode,
  type LucideIcon,
} from "lucide-react";
import {
  applyMarkdownCommand,
  changedRange,
  continueList,
  type MarkdownCommand,
  type TextState,
} from "../lib/markdown-commands";
import { COMPACT_QUERY, useMediaQuery } from "../lib/useMediaQuery";
import { MarkdownView } from "./MarkdownView";

export type MarkdownMode = "edit" | "split" | "preview";

const MODE_LABELS: Record<MarkdownMode, string> = {
  edit: "編輯",
  split: "分割",
  preview: "預覽",
};

const TOOLS: Array<{ command: MarkdownCommand; label: string; icon: LucideIcon; shortcut?: string }> = [
  { command: "heading", label: "標題", icon: Heading },
  { command: "bold", label: "粗體", icon: Bold, shortcut: "b" },
  { command: "italic", label: "斜體", icon: Italic, shortcut: "i" },
  { command: "code", label: "行內程式碼", icon: Code, shortcut: "e" },
  { command: "codeBlock", label: "程式碼區塊", icon: SquareCode },
  { command: "bulletList", label: "項目清單", icon: List },
  { command: "orderedList", label: "編號清單", icon: ListOrdered },
  { command: "taskList", label: "待辦核取方塊", icon: ListTodo },
  { command: "quote", label: "引用", icon: Quote },
  { command: "link", label: "連結", icon: Link2, shortcut: "k" },
];

interface MarkdownEditorProps {
  label: string;
  value: string;
  onChange: (next: string) => void;
  /** 桌面的起始檢視；手機沒有分割檢視，會改用預覽。 */
  initialMode: MarkdownMode;
  size?: "compact" | "large";
  placeholder?: string;
  /** 只用來顯示字數與超限提示，由伺服器負責驗證。 */
  maxLength?: number;
}

export function MarkdownEditor({
  label,
  value,
  onChange,
  initialMode,
  size = "compact",
  placeholder,
  maxLength,
}: MarkdownEditorProps) {
  const id = useId();
  const compact = useMediaQuery(COMPACT_QUERY);
  const [chosenMode, setChosenMode] = useState<MarkdownMode>(initialMode);
  const [expanded, setExpanded] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const deferredValue = useDeferredValue(value);

  const modes: MarkdownMode[] = compact ? ["edit", "preview"] : ["edit", "split", "preview"];
  const mode: MarkdownMode =
    compact && chosenMode === "split" ? (value.trim() ? "preview" : "edit") : chosenMode;
  const overLimit = maxLength !== undefined && value.length > maxLength;

  useEffect(() => {
    if (expanded) textareaRef.current?.focus();
  }, [expanded]);

  const commit = (next: TextState) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const { from, to, text } = changedRange(value, next.value);
    textarea.focus();
    textarea.setSelectionRange(from, to);
    // execCommand 是唯一能保留原生復原紀錄的寫入方式，不支援時才直接更新狀態。
    const inserted =
      from === to && text === ""
        ? true
        : document.execCommand(text === "" ? "delete" : "insertText", false, text);
    if (!inserted) {
      onChange(next.value);
      requestAnimationFrame(() => textarea.setSelectionRange(next.start, next.end));
      return;
    }
    textarea.setSelectionRange(next.start, next.end);
  };

  const readState = (): TextState => {
    const textarea = textareaRef.current;
    return {
      value,
      start: textarea?.selectionStart ?? value.length,
      end: textarea?.selectionEnd ?? value.length,
    };
  };

  const handleTextKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 注音等輸入法選字時的 Enter 不能被當成換行。
    if (event.nativeEvent.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
      const tool = TOOLS.find((item) => item.shortcut === event.key.toLowerCase());
      if (tool) {
        event.preventDefault();
        commit(applyMarkdownCommand(readState(), tool.command));
      }
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
      const next = continueList(readState());
      if (next) {
        event.preventDefault();
        commit(next);
      }
    }
  };

  const handleRootKeyDown = (event: KeyboardEvent) => {
    if (expanded && event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
      expandButtonRef.current?.focus();
    }
  };

  const syncPreviewScroll = (event: UIEvent<HTMLTextAreaElement>) => {
    const preview = previewRef.current;
    if (!preview) return;
    const source = event.currentTarget;
    const range = source.scrollHeight - source.clientHeight;
    if (range <= 0) return;
    preview.scrollTop =
      (source.scrollTop / range) * (preview.scrollHeight - preview.clientHeight);
  };

  return (
    <div
      className={`md-editor md-${size} ${expanded ? "expanded" : ""}`}
      role="group"
      aria-labelledby={`${id}-label`}
      onKeyDown={handleRootKeyDown}
    >
      <div className="md-editor-head">
        <label id={`${id}-label`} className="field-label" htmlFor={`${id}-text`}>
          {label}
        </label>
        <div className="md-editor-controls">
          <div className="segmented" role="group" aria-label={`${label}檢視模式`}>
            {modes.map((item) => (
              <button
                key={item}
                type="button"
                className={mode === item ? "active" : ""}
                aria-pressed={mode === item}
                onClick={() => setChosenMode(item)}
              >
                {MODE_LABELS[item]}
              </button>
            ))}
          </div>
          <button
            ref={expandButtonRef}
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            onClick={() => setExpanded((prev) => !prev)}
            aria-pressed={expanded}
            aria-label={expanded ? "結束全螢幕編輯" : "全螢幕編輯"}
            title={expanded ? "結束全螢幕編輯（Esc）" : "全螢幕編輯"}
          >
            {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        </div>
      </div>

      <div className="md-frame">
        {mode !== "preview" && (
          <div className="md-toolbar" role="toolbar" aria-label="Markdown 格式">
            {TOOLS.map(({ command, label: toolLabel, icon: Icon, shortcut }) => (
              <button
                key={command}
                type="button"
                className="md-tool"
                title={shortcut ? `${toolLabel}（⌘/Ctrl+${shortcut.toUpperCase()}）` : toolLabel}
                aria-label={toolLabel}
                // 保住文字框的選取範圍與手機鍵盤。
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => commit(applyMarkdownCommand(readState(), command))}
              >
                <Icon size={16} />
              </button>
            ))}
          </div>
        )}

        <div className={`md-body md-mode-${mode}`}>
          {/* 預覽時只隱藏而不卸載，保留游標位置與復原紀錄。 */}
          <textarea
            ref={textareaRef}
            id={`${id}-text`}
            className="md-textarea mono"
            hidden={mode === "preview"}
            value={value}
            placeholder={placeholder}
            spellCheck={false}
            aria-invalid={overLimit || undefined}
            aria-describedby={maxLength !== undefined ? `${id}-count` : undefined}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={handleTextKeyDown}
            onScroll={mode === "split" ? syncPreviewScroll : undefined}
          />
          {mode !== "edit" && (
            <div
              ref={previewRef}
              className="md-preview"
              role="region"
              aria-label={`${label}預覽`}
              tabIndex={0}
            >
              {deferredValue.trim() ? (
                <MarkdownView source={deferredValue} />
              ) : (
                <p className="field-hint">目前沒有內容可以預覽。</p>
              )}
            </div>
          )}
        </div>
      </div>

      {maxLength !== undefined && (overLimit || value.length > maxLength * 0.8) && (
        <span
          id={`${id}-count`}
          className={overLimit ? "field-error" : "field-hint"}
          role={overLimit ? "alert" : undefined}
        >
          {value.length.toLocaleString()} / {maxLength.toLocaleString()} 字
          {overLimit ? "，超過上限，儲存會被拒絕" : ""}
        </span>
      )}
    </div>
  );
}
