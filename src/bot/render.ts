// Dependency-free markdown -> Telegram HTML renderer, modeled on the output
// shape of opencode-telegram-bot's render pipeline: bold/italic/strike,
// inline code, fenced code, headings, blockquotes, links, task lists.
// Input markdown arrives from LLM output and may be mid-stream, so unclosed
// fences are tolerated (auto-closed) and any renderer error falls back to
// escaped plain text instead of failing the message.

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Convert a markdown string to Telegram-compatible HTML.
 * Returns text safe to send with parse_mode: HTML.
 */
export function markdownToTelegramHtml(md: string, options?: { expandableBlockquotes?: boolean }): string {
  const expandable = options?.expandableBlockquotes ?? false;
  if (!md) return "";
  try {
    const FENCE = "```";
    const FENCE_CLOSE = "\n" + FENCE + "\n";
    // Balance an unclosed fence (mid-stream): odd number of ``` markers
    const fenceCount = (md.match(/```/g) ?? []).length;
    const balanced = fenceCount % 2 === 1 ? md + FENCE_CLOSE : md;

    const parts: string[] = [];
    const fenceRe = /```(\S*)[ \t]*\n?([\s\S]*?)```/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = fenceRe.exec(balanced)) !== null) {
      const before = balanced.slice(last, m.index);
      if (before.trim()) parts.push(renderBlocks(before, expandable));
      const lang = m[1] ?? "";
      const body = escapeHtml(m[2] ?? "").replace(/\n$/, "");
      parts.push(lang ? `<pre><code class="language-${lang}">${body}</code></pre>` : `<pre><code>${body}</code></pre>`);
      last = m.index + m[0].length;
    }
    const tail = balanced.slice(last);
    if (tail.trim()) parts.push(renderBlocks(tail, expandable));
    return parts.join("\n").trim();
  } catch {
    return escapeHtml(md);
  }
}

function renderBlocks(text: string, expandable: boolean): string {
  const lines = text.replace(/\n{3,}/g, "\n\n").split("\n");
  const out: string[] = [];
  let paragraph: string[] = [];
  let quote: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    out.push(renderInline(paragraph.join("\n")));
    paragraph = [];
  };
  const flushQuote = () => {
    if (quote.length === 0) return;
    const open = expandable ? "<blockquote expandable>" : "<blockquote>";
    out.push(`${open}${renderInline(quote.join("\n"))}</blockquote>`);
    quote = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushQuote();
      out.push(`<b>${renderInline(escapeHtml(heading[2] ?? ""))}</b>`);
      continue;
    }

    if (line.startsWith(">")) {
      flushParagraph();
      quote.push(escapeHtml(line.replace(/^>\s?/, "")));
      continue;
    }
    flushQuote();

    // Horizontal rules and stray separators
    if (/^\s*(---+|===+|\*\*\*+)\s*$/.test(line)) {
      flushParagraph();
      out.push("—");
      continue;
    }

    // List items -> bullet lines; keep ordered numbers
    const ul = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (ul) {
      flushParagraph();
      let body = (ul[2] ?? "").trim();
      // Task lists
      const task = /^\[( |x|X)\]\s+(.*)$/.exec(body);
      if (task) {
        body = `${task[1]?.toLowerCase() === "x" ? "✅" : "🔲"} ${task[2] ?? ""}`;
      }
      out.push(`• ${renderInline(escapeHtml(body))}`);
      continue;
    }
    const ol = /^(\s*)(\d{1,3})[.)]\s+(.*)$/.exec(line);
    if (ol) {
      flushParagraph();
      out.push(`${ol[2]}. ${renderInline(escapeHtml((ol[3] ?? "").trim()))}`);
      continue;
    }

    if (line.trim() === "") {
      flushParagraph();
      continue;
    }
    paragraph.push(escapeHtml(line));
  }
  flushParagraph();
  flushQuote();
  return out.join("\n");
}

/**
 * Inline markdown on top of an ALREADY-HTML-ESCAPED string. Code spans are
 * replaced with sentinels first so their content never gets formatted.
 */
function renderInline(escapedText: string): string {
  const spans: string[] = [];
  // `code` spans (content is already HTML-escaped). Sentinel chars sit in a
  // private-use Unicode block so they can never collide with real text and
  // stay reachable in regexes.
  let text = escapedText.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    spans.push(`<code>${code}</code>`);
    return `\uE000${spans.length - 1}\uE001`;
  });

  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label: string, url: string) => `<a href="${url}">${label}</a>`);
  text = text.replace(/\*\*\*([^*\n]+)\*\*\*/g, "<b><i>$1</i></b>");
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  text = text.replace(/__([^_\n]+)__/g, "<b>$1</b>");
  text = text.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
  text = text.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<i>$2</i>");
  text = text.replace(/(^|\s)_([^_\n]+)_(?![\w])/g, "$1<i>$2</i>");

  return text.replace(/\uE000(\d+)\uE001/g, (_m, idx: string) => spans[Number(idx)] ?? "");
}
