import { createElement, memo, useMemo, type ReactNode } from "react";
import { lexer, type MarkedToken, type Token, type Tokens } from "marked";
import { safeHref } from "../lib/safe-href";

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": "\u00a0",
};

function decodeEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity]!);
}

function renderTokens(tokens: Token[] | undefined): ReactNode[] {
  return (tokens ?? []).map((token, index) => renderToken(token as MarkedToken, index));
}

function renderLink(href: string, title: string | null | undefined, children: ReactNode, key: number) {
  const safe = safeHref(href);
  if (safe === null) {
    return (
      <span key={key} className="md-blocked-link" title="連結格式不安全，已停用">
        {children}
      </span>
    );
  }
  return (
    <a key={key} href={safe} title={title ?? undefined} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function renderListItem(item: Tokens.ListItem, key: number) {
  return (
    <li key={key} className={item.task ? "md-task" : undefined}>
      {item.task ? (
        <>
          <input
            type="checkbox"
            checked={Boolean(item.checked)}
            readOnly
            disabled
            aria-label={item.checked ? "已完成" : "未完成"}
          />
          <div>{renderTokens(item.tokens.filter((token) => token.type !== "checkbox"))}</div>
        </>
      ) : (
        renderTokens(item.tokens)
      )}
    </li>
  );
}

function renderToken(token: MarkedToken, key: number): ReactNode {
  switch (token.type) {
    case "space":
    case "def":
      return null;
    case "heading":
      // 內容區塊嵌在介面標題之下，往下降兩級，避免打亂頁面大綱。
      return createElement(
        `h${Math.min(6, token.depth + 2)}`,
        { key, className: `md-h${token.depth}` },
        ...renderTokens(token.tokens),
      );
    case "paragraph":
      return <p key={key}>{renderTokens(token.tokens)}</p>;
    case "text":
      return token.tokens ? (
        <span key={key}>{renderTokens(token.tokens)}</span>
      ) : (
        decodeEntities(token.text)
      );
    case "escape":
      return token.text;
    case "strong":
      return <strong key={key}>{renderTokens(token.tokens)}</strong>;
    case "em":
      return <em key={key}>{renderTokens(token.tokens)}</em>;
    case "del":
      return <del key={key}>{renderTokens(token.tokens)}</del>;
    case "codespan":
      return <code key={key}>{token.text}</code>;
    case "br":
      return <br key={key} />;
    case "hr":
      return <hr key={key} />;
    case "code":
      return (
        <pre key={key} data-lang={token.lang || undefined}>
          <code>{token.text}</code>
        </pre>
      );
    case "blockquote":
      return <blockquote key={key}>{renderTokens(token.tokens)}</blockquote>;
    case "list":
      return token.ordered ? (
        <ol key={key} start={typeof token.start === "number" ? token.start : undefined}>
          {token.items.map(renderListItem)}
        </ol>
      ) : (
        <ul key={key}>{token.items.map(renderListItem)}</ul>
      );
    case "table":
      return (
        <div key={key} className="md-table-scroll">
          <table>
            <thead>
              <tr>
                {token.header.map((cell, i) => (
                  <th key={i} style={{ textAlign: cell.align ?? undefined }}>
                    {renderTokens(cell.tokens)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {token.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, i) => (
                    <td key={i} style={{ textAlign: cell.align ?? undefined }}>
                      {renderTokens(cell.tokens)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "link":
      return renderLink(token.href, token.title, renderTokens(token.tokens), key);
    case "image":
      // 本機面板不代替使用者向外部抓圖，圖片以連結呈現。
      return renderLink(token.href, token.title, `圖片：${token.text || token.href}`, key);
    default:
      // html 與未知語法都當純文字顯示，由 React 負責跳脫。
      return <span key={key}>{"text" in token ? String(token.text) : token.raw}</span>;
  }
}

/** 以 marked 的語法樹直接建立 React 元素，不經過 HTML 字串。 */
export const MarkdownView = memo(function MarkdownView({ source }: { source: string }) {
  const content = useMemo(() => renderTokens(lexer(source)), [source]);
  return <div className="md-view">{content}</div>;
});
