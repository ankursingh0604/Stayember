// Model replies as formatted text: links, tables and the rest, and nothing unsafe.
import test from "node:test";
import assert from "node:assert/strict";
import { md } from "../public/markdown.js";

const TABLE = "| | OneNote | Notion |\n|---|---|---|\n| **Best for** | Lectures, maths | Group<br>projects |\n| Cost | $4–5/month | [Free](https://notion.com) |";

test("links are clickable and open in a new tab", () => {
  const html = md("- [Is OneNote free?](https://templacity.com/a?x=1&y=2)\n- see https://obsidian.md/pricing.");
  assert.match(html, /<a href="https:\/\/templacity\.com\/a\?x=1&amp;y=2"[^>]* target="_blank" rel="noopener noreferrer">Is OneNote free\?<\/a>/);
  assert.match(html, /<a href="https:\/\/obsidian\.md\/pricing"[^>]*>https:\/\/obsidian\.md\/pricing<\/a>\./);
  assert.match(md("[P](https://en.wikipedia.org/wiki/A_(b))"), /href="https:\/\/en\.wikipedia\.org\/wiki\/A_\(b\)"/);
});

test("tables become tables, also right under a line of text", () => {
  for (const src of [TABLE, `Here it is:\n${TABLE}`]) {
    const html = md(src);
    assert.equal(html.match(/<tr>/g).length, 3);
    assert.equal(html.match(/<th>/g).length, 3);
    assert.match(html, /<td><strong>Best for<\/strong><\/td><td>Lectures, maths<\/td><td>Group<br>projects<\/td>/);
    assert.match(html, /<td><a href="https:\/\/notion\.com"/);
    assert.ok(!html.includes("|"));
  }
});

test("headings, nested lists, quotes, code and dividers", () => {
  assert.match(md("# Big\n### Small"), /<h3>Big<\/h3><h4>Small<\/h4>/);
  assert.match(md("1. one\n   - inner\n2. two"), /<ol>\s*<li>one\s*<ul>\s*<li>inner<\/li>\s*<\/ul>\s*<\/li>\s*<li>two<\/li>\s*<\/ol>/);
  assert.match(md("Steps\n\n3. third"), /<ol start="3">/);
  assert.match(md("• a\n• b"), /<ul>\s*<li>a<\/li>\s*<li>b<\/li>/);
  assert.match(md("> quoted"), /<blockquote>\s*<p>quoted<\/p>/);
  assert.match(md("text\n---\nmore"), /<p>text<\/p>\s*<hr>\s*<p>more<\/p>/);
  assert.equal(md("```js\n• a <b> [x](https://y.z)\n```"), "<pre><code>• a &lt;b&gt; [x](https://y.z)</code></pre>");
  assert.match(md("one\ntwo ~5 to 10~ ~~gone~~"), /one<br>two ~5 to 10~ <del>gone<\/del>/);
  assert.match(md("- [x] done"), /☑ done/);
});

test("nothing unsafe reaches the page", () => {
  const bad = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "hi <b onclick=alert(1)>x</b>",
    "<!-- c --><iframe src=//e.x></iframe>",
    "[a](javascript:alert(1))",
    "[a](JaVaScRiPt&#58;alert(1))",
    "[a](data:text/html,<script>1</script>)",
    "[a](/api/accounts)",
    "![a](https://e.x/p.png)",
    '[a](https://e.x/"onmouseover="alert(1))',
    '![" onerror="x](https://e.x/)',
    "[a]: javascript:alert(1)\n\n[a]",
    "|a|\n|---|\n|<img src=x onerror=1>|",
    "```\n</code></pre><script>1</script>\n```",
    '```"><script>\nx\n```',
    "`<script>`",
  ];
  for (const src of bad) {
    const html = md(src);
    // The only tags allowed are plain ones, and links with exactly our attributes.
    const rest = html
      .replace(/<a href="(https?:\/\/|mailto:)[^"<>]*" title="[^"<>]*" target="_blank" rel="noopener noreferrer">/g, "")
      .replace(/<div class="table-wrap">|<\/?(p|a|br|pre|code|table|thead|tbody|tr|th|td|strong|em|div)>/g, "");
    assert.ok(!/<[a-z!/]/i.test(rest), `${src} -> ${html}`);
  }
});

test("a half-written link or table never flashes up as raw symbols", () => {
  const src = `Intro\n\n${TABLE}\n\n- [Obsidian](https://obsidian.md/pricing)\n`;
  for (let i = 1; i <= src.length; i++) {
    const text = md(src.slice(0, i), { streaming: true }).replace(/<[^>]*>/g, "");
    assert.ok(!text.includes("|"), `at ${i}: ${text}`);
    assert.ok(!text.includes("]("), `at ${i}: ${text}`);
  }
  assert.equal(md(src, { streaming: true }), md(src));
  assert.match(md("```\n| a | b", { streaming: true }), /\| a \| b/);
  assert.match(md("```js\nlet a", { streaming: true }), /^<pre><code>let a<\/code><\/pre>$/);
});
