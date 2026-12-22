// Turns model replies into safe HTML. marked (public/vendor) reads the Markdown; the rules here decide what may
// reach the page: no HTML from the reply, only web and mail links, and no pictures loaded from other sites.
import { Marked } from "./vendor/marked.esm.js";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const SAFE_LINK = /^(https?:\/\/|mailto:)/i;

function anchor(href, label) {
  if (!SAFE_LINK.test(href || "")) return label;
  return `<a href="${esc(href)}" title="${esc(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

const marked = new Marked({
  gfm: true,
  breaks: true,
  // Returning undefined turns a rule off, so its text shows as written. Returning false keeps marked's own rule.
  tokenizer: {
    html: () => undefined,
    // Models use <br> inside table cells; every other tag is shown as text.
    tag(src) {
      const br = /^<br\s*\/?>/i.exec(src);
      return br ? { type: "br", raw: br[0] } : undefined;
    },
    // Text right above a "---" line is not a heading; models mean a divider.
    lheading: () => undefined,
    // "[Note]: word" is text unless it really points to a web address.
    def: (src) => (/^ {0,3}\[[^\]\n]+\]:\s*<?(https?:|mailto:)/i.test(src) ? false : undefined),
    // Only ~~double~~ strikes through, so "~5 to 10~" stays as written.
    del: (src) => (src.startsWith("~~") ? false : undefined),
  },
  renderer: {
    html: ({ text }) => esc(text),
    heading({ tokens, depth }) {
      const tag = depth <= 2 ? "h3" : "h4";
      return `<${tag}>${this.parser.parseInline(tokens)}</${tag}>`;
    },
    code: ({ text }) => `<pre><code>${esc(text)}</code></pre>`,
    link({ href, tokens }) {
      return anchor(href, this.parser.parseInline(tokens));
    },
    image: ({ href, text }) => anchor(href, esc(text || href)),
    checkbox: ({ checked }) => (checked ? "☑ " : "☐ "),
    table(token) {
      return `<div class="table-wrap">${tableHtml.call(this, token)}</div>`;
    },
  },
});

function tableHtml({ header, rows }) {
  const row = (cells, tag) =>
    `<tr>${cells.map((c) => `<${tag}${c.align ? ` class="${c.align}"` : ""}>${this.parser.parseInline(c.tokens)}</${tag}>`).join("")}</tr>`;
  return `<table><thead>${row(header, "th")}</thead><tbody>${rows.map((r) => row(r, "td")).join("")}</tbody></table>`;
}

// Splits off code blocks, so the clean-ups below never touch code. Odd parts are code.
const splitCode = (src) => src.split(/(^ *(?:```|~~~)[^\n]*(?:\n[\s\S]*?(?:^ *(?:```|~~~) *$|$(?![\s\S]))|$(?![\s\S])))/m);

// While a reply is still arriving, a half-written link or table would flash up as raw symbols.
function holdBack(text) {
  // A table's first line can't be told from text until the |---| line below it is complete.
  text = text.replace(/(^|\n) *\|[^\n]*(\n *\|?[ \t:|-]*)?$/, (all, start, _rule, at) => {
    const before = text.slice(0, at).split("\n").pop();
    return /^ *\|/.test(before) ? all : start;
  });
  // [label](https://exam… shows just the label until the closing bracket arrives.
  return text.replace(/!?\[([^\[\]\n]*)\]\([^()\s]*$/, "$1");
}

export function md(src, { streaming = false } = {}) {
  const parts = splitCode(String(src || "").replace(/\r\n?/g, "\n"));
  const text = parts.map((part, i) => {
    if (i % 2) return part;
    const bullets = part.replace(/^(\s*)•\s+/gm, "$1- ");
    return streaming && i === parts.length - 1 ? holdBack(bullets) : bullets;
  });
  return marked.parse(text.join(""));
}
