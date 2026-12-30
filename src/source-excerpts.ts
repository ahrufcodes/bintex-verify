/**
 * Bounded verbatim excerpts drawn directly from source text, never from
 * model-generated summaries.
 */

const GAP = "\n\n[... source text omitted ...]\n\n";
const STOP_WORDS = new Set(
  "the and for that this with from what which when where how into about have has are was were will would should could their there these those using use only page pages source sources read report research please".split(
    " "
  )
);
/** Currency figures ($19, €450) are quantitative facts excerpts should keep. */
const CURRENCY_FIGURE = /\p{Sc}\s*\d/u;

/** Rebuild an abstract from OpenAlex's inverted index (word -> positions). */
export function abstractFromInvertedIndex(
  inverted: Record<string, number[]> | null | undefined,
  maxChars = 2200
): string | null {
  if (!inverted || typeof inverted !== "object") return null;
  const MAX_POSITION = 50_000;
  const MAX_TOKENS = 50_000;
  const slotMap = new Map<number, string>();
  for (const [word, positions] of Object.entries(inverted)) {
    if (!word || !Array.isArray(positions)) continue;
    for (const position of positions) {
      if (Number.isInteger(position) && position >= 0 && position <= MAX_POSITION) {
        slotMap.set(position, word);
        if (slotMap.size >= MAX_TOKENS) break;
      }
    }
    if (slotMap.size >= MAX_TOKENS) break;
  }
  if (slotMap.size === 0) return null;
  const ordered = [...slotMap.entries()].sort((a, b) => a[0] - b[0]);
  const text = ordered.map(([, word]) => word).join(" ").trim();
  return text ? text.slice(0, maxChars) : null;
}

/** Fragments identify locations within the same fetched page; paths and queries do not. */
export function sameSourceUrl(first: string, second: string): boolean {
  try {
    const a = new URL(first);
    const b = new URL(second);
    if (![a, b].every((url) => url.protocol === "http:" || url.protocol === "https:")) {
      return false;
    }
    a.hash = "";
    b.hash = "";
    return a.href === b.href;
  } catch {
    return false;
  }
}

function terms(text: string): string[] {
  return [
    ...new Set(
      (text.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) || []).filter(
        (word) => !STOP_WORDS.has(word)
      )
    ),
  ];
}

function excerptData(text: string): { text: string; segments: string[] } {
  return {
    text,
    segments: text
      .split("[... source text omitted ...]")
      .map((segment) => segment.trim())
      .filter(Boolean),
  };
}

function selectEvidenceExcerptData(
  content: string,
  query: string,
  maxChars: number
): { text: string; segments: string[] } {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  const text = content.trim();
  if (!limit) return excerptData("");
  if (text.length <= limit) return excerptData(text);
  const keywords = terms(query);
  if (limit < 80) {
    const first = keywords
      .map((word) => text.toLowerCase().indexOf(word))
      .filter((i) => i >= 0);
    const start = first.length ? Math.max(0, Math.min(...first) - Math.floor(limit / 4)) : 0;
    const body = text.slice(start, start + Math.max(0, limit - 2));
    return {
      text: `${start ? "…" : ""}${body}…`.slice(0, limit),
      segments: excerptData(body).segments,
    };
  }

  const chunks: Array<{ start: number; end: number; words: Set<string> }> = [];
  const chunkSize = Math.min(600, Math.floor(limit / 3));
  for (const match of text.matchAll(/\S[\s\S]*?(?=\n\s*\n|$)/g)) {
    const end = match.index + match[0].length;
    for (let start = match.index; start < end; ) {
      let stop = Math.min(end, start + chunkSize);
      if (stop < end) {
        const boundary = text.lastIndexOf(" ", stop);
        if (boundary > start + chunkSize / 2) stop = boundary;
      }
      chunks.push({ start, end: stop, words: new Set(terms(text.slice(start, stop))) });
      start = stop;
      while (start < end && /\s/.test(text[start])) start++;
    }
  }
  const frequency = new Map(
    keywords.map((word) => [word, chunks.filter((chunk) => chunk.words.has(word)).length])
  );
  const ranked = chunks
    .map((chunk, index) => ({
      index,
      score: keywords.reduce(
        (sum, word) => sum + (chunk.words.has(word) ? 1 / (frequency.get(word) || 1) : 0),
        0
      ),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  function render(selected: Set<number>): string {
    const indexes = [...selected].sort((a, b) => a - b);
    let output = "";
    let previousEnd = 0;
    for (const index of indexes) {
      const chunk = chunks[index];
      const gap = text.slice(previousEnd, chunk.start);
      output += /\S/.test(gap) ? GAP : gap;
      output += text.slice(chunk.start, chunk.end);
      previousEnd = chunk.end;
    }
    if (/\S/.test(text.slice(previousEnd))) output += GAP;
    return output.trim();
  }

  const selected = new Set<number>();
  const currencyChunks: number[] = [];
  for (const [index, chunk] of chunks.entries()) {
    if (CURRENCY_FIGURE.test(text.slice(chunk.start, chunk.end))) currencyChunks.push(index);
  }
  for (const index of currencyChunks) {
    const next = new Set([...selected, index]);
    if (render(next).length <= limit) selected.add(index);
  }
  for (const { index } of ranked) {
    for (const candidate of [index, index - 1, index + 1]) {
      if (candidate < 0 || candidate >= chunks.length || selected.has(candidate)) continue;
      const next = new Set([...selected, candidate]);
      if (render(next).length <= limit) selected.add(candidate);
    }
  }
  return excerptData(render(selected));
}

/**
 * Select relevant paragraph windows with neighbouring context. Keep their
 * original order and mark gaps; maxChars includes the omission markers.
 */
export function selectEvidenceExcerpt(
  content: string,
  query: string,
  maxChars: number
): string {
  return selectEvidenceExcerptData(content, query, maxChars).text;
}

export function readableMarkdown(raw: string): { title?: string; content: string } {
  const title = raw.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
  const marker = /^Markdown Content:[ \t]*\r?\n/m.exec(raw);
  let content = (marker ? raw.slice(marker.index + marker[0].length) : raw).trim();
  const heading = /^(?:#\s+[^\n]+|[^\n]+\n={3,}\s*)$/m.exec(content);
  if (heading && /\[Skip to main content\]|^Navigation\s*$/m.test(content.slice(0, heading.index))) {
    const prefix = content.slice(0, heading.index);
    const code = /^\s*```/m.exec(prefix);
    const prose = /^(?![>#*\[\-])[^\n]{100,}[.!?]\s*$/m.exec(prefix);
    const start = Math.min(
      heading.index,
      code?.index ?? heading.index,
      prose?.index ?? heading.index
    );
    content = content.slice(start).trim();
  }
  return { title: title || content.match(/^#\s+(.+)$/m)?.[1]?.trim(), content };
}

export function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, entity: string) => {
    if (!entity.startsWith("#")) return named[entity.toLowerCase()] || whole;
    const code =
      entity[1].toLowerCase() === "x"
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code)
      : whole;
  });
}

function stripHtmlCommentsLinear(html: string): string {
  let out = "";
  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf("<!--", pos);
    if (open === -1) {
      out += html.slice(pos);
      break;
    }
    const close = html.indexOf("-->", open + 4);
    if (close === -1) {
      out += html.slice(pos);
      break;
    }
    out += html.slice(pos, open);
    pos = close + 3;
  }
  return out;
}

function stripHtmlElementLinear(html: string, tagName: string): string {
  const lower = html.toLowerCase();
  const openPrefix = `<${tagName}`;
  const closePrefix = `</${tagName}`;
  let out = "";
  let pos = 0;
  while (pos < html.length) {
    const open = lower.indexOf(openPrefix, pos);
    if (open === -1) {
      out += html.slice(pos);
      break;
    }
    const afterName = lower[open + openPrefix.length];
    if (afterName && /[a-z0-9_-]/.test(afterName)) {
      out += html.slice(pos, open + openPrefix.length);
      pos = open + openPrefix.length;
      continue;
    }
    const openEnd = html.indexOf(">", open + openPrefix.length);
    if (openEnd === -1) {
      out += html.slice(pos);
      break;
    }
    const close = lower.indexOf(closePrefix, openEnd + 1);
    if (close === -1) {
      out += html.slice(pos);
      break;
    }
    const closeEnd = html.indexOf(">", close + closePrefix.length);
    if (closeEnd === -1) {
      out += html.slice(pos);
      break;
    }
    out += html.slice(pos, open);
    pos = closeEnd + 1;
  }
  return out;
}

function extractHtmlElementInnerLinear(html: string, tagName: string): string | null {
  const lower = html.toLowerCase();
  const openPrefix = `<${tagName}`;
  const closePrefix = `</${tagName}`;
  let pos = 0;
  while (pos < html.length) {
    const open = lower.indexOf(openPrefix, pos);
    if (open === -1) return null;
    const afterName = lower[open + openPrefix.length];
    if (afterName && /[a-z0-9_-]/.test(afterName)) {
      pos = open + openPrefix.length;
      continue;
    }
    const openEnd = html.indexOf(">", open + openPrefix.length);
    if (openEnd === -1) return null;
    const close = lower.indexOf(closePrefix, openEnd + 1);
    if (close === -1) return null;
    return html.slice(openEnd + 1, close);
  }
  return null;
}

export function readableHtml(html: string): { title?: string; content: string } {
  let clean = stripHtmlCommentsLinear(html);
  clean = stripHtmlElementLinear(clean, "script");
  clean = stripHtmlElementLinear(clean, "style");
  const plain = (value: string) =>
    decodeEntities(
      value
        .replace(/<(?:br|hr)\b[^<>]*>|<\/(?:p|div|h[1-6]|pre|li|section|tr|td|th)>/gi, "\n\n")
        .replace(/<[^<>]+>/g, "")
    )
      .replace(/[\t \r]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const title = plain(
    extractHtmlElementInnerLinear(clean, "h1") ||
      extractHtmlElementInnerLinear(clean, "title") ||
      ""
  );
  let article =
    extractHtmlElementInnerLinear(clean, "article") ||
    extractHtmlElementInnerLinear(clean, "main") ||
    extractHtmlElementInnerLinear(clean, "body") ||
    clean;
  article = stripHtmlElementLinear(article, "nav");
  article = stripHtmlElementLinear(article, "aside");
  article = stripHtmlElementLinear(article, "footer");
  return {
    title: title || undefined,
    content: plain(article),
  };
}

export interface PromptSource {
  id: string;
  title: string;
  url?: string;
  content: string;
  truncated?: boolean;
}

export interface SourceExcerptRecord {
  id: string;
  url?: string;
  segments: string[];
}

export function formatSourceExcerpts(
  sources: PromptSource[],
  query: string,
  maxChars: number,
  maxPerSource = 6000
): string {
  return formatSourceExcerptsWithRecords(sources, query, maxChars, maxPerSource).text;
}

export function formatSourceExcerptsWithRecords(
  sources: PromptSource[],
  query: string,
  maxChars: number,
  maxPerSource = 6000
): { text: string; records: SourceExcerptRecord[] } {
  const limit = Math.max(0, Math.floor(maxChars));
  let output = "";
  const records: SourceExcerptRecord[] = [];
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index];
    const header = `${output ? "\n\n" : ""}[${source.id}] ${source.title.slice(0, 240)}${
      source.url ? `\nURL: ${source.url.slice(0, 2048)}` : ""
    }\n${source.truncated ? "Source was truncated during retrieval.\n" : ""}`;
    const available = limit - output.length - header.length;
    if (available < 80) break;
    const share = Math.floor(available / (sources.length - index));
    const excerpt = selectEvidenceExcerptData(source.content, query, Math.min(maxPerSource, share));
    if (!excerpt.text) continue;
    output += header + excerpt.text;
    if (excerpt.segments.length) {
      records.push({
        id: source.id,
        ...(source.url === undefined ? {} : { url: source.url }),
        segments: excerpt.segments,
      });
    }
  }
  return { text: output, records };
}
