// 需要 apps/web 的前端依賴。根目錄的 bun test 不會安裝它們，所以檔名不用 .test，
// 改由 apps/web 的 test 指令明確指定執行。
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownView } from "../../src/components/MarkdownView";

const render = (source: string) => renderToStaticMarkup(<MarkdownView source={source} />);

describe("Markdown 安全渲染", () => {
  test("HTML 一律以純文字呈現，不產生元素", () => {
    const html = render(
      '<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n行內 <b onclick="x()">粗</b>\n\n<iframe src="https://evil.test"></iframe>\n\n<svg/onload=alert(1)>',
    );
    expect(html).not.toMatch(/<(script|img|b|iframe|svg)\b/);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=");
  });

  test("程式碼區塊、語言標記與標題文字中的 HTML 不會逃逸", () => {
    const html = render('```"><script>\n</code></pre><script>x</script>\n```\n\n# <i>標題</i>');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<i>");
  });

  test("不安全的連結保留文字但不成為連結；實體編碼也擋得住", () => {
    const html = render(
      "[點我](javascript:alert(1)) [編碼](javascript&colon;alert(1)) [實體](&#106;avascript:alert(1))",
    );
    expect(html).toContain("點我");
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!.replaceAll("&amp;", "&"));
    for (const href of hrefs) {
      expect(new URL(href, "http://localhost/").protocol).toBe("http:");
    }
  });

  test("外部連結帶 noopener，圖片不會自動載入", () => {
    const html = render("[文件](https://a.test) ![示意圖](https://a.test/p.png)");
    expect(html).toContain('href="https://a.test" target="_blank" rel="noopener noreferrer"');
    expect(html).not.toContain("<img");
    expect(html).toContain("圖片：示意圖");
  });

  test("支援標題、強調、巢狀待辦、引用、表格與程式碼", () => {
    const html = render(
      "# 標題\n\n**粗** *斜* ~~刪~~ `碼`\n\n- [x] 完成\n  - [ ] 子項\n\n> 引用\n\n| a | b |\n|---|:-:|\n| 1 | 2 |\n\n```ts\nconst a = 1 < 2;\n```",
    );
    expect(html).toContain('<h3 class="md-h1">標題</h3>');
    expect(html).toContain("<strong>粗</strong>");
    expect(html).toContain("<em>斜</em>");
    expect(html).toContain("<del>刪</del>");
    expect(html).toContain("<code>碼</code>");
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(html).toContain("<blockquote><p>引用</p></blockquote>");
    expect(html).toContain('<td style="text-align:center">2</td>');
    expect(html).toContain('<pre data-lang="ts"><code>const a = 1 &lt; 2;</code></pre>');
  });

  test("實體字元與跳脫字元顯示成原字", () => {
    expect(render("A &amp; B \\*星號\\*")).toContain("A &amp; B *星號*");
  });
});
