/**
 * BibTeX (.bib) and LaTeX (.tex) document parsers so researchers can lint
 * academic manuscripts directly alongside Markdown and plain-text drafts.
 */

import type { StructuredCitation } from "./types.js";
import { extractDoiFromText, extractPmidFromText, extractUrlFromText } from "./bibliographic-audit.js";

export interface BibTeXEntry {
  entryType: string;
  citeKey: string;
  fields: Record<string, string>;
}

function cleanBibValue(raw: string): string {
  return raw
    .replace(/\\&/g, "&")
    .replace(/\\%/g, "%")
    .replace(/\\_/g, "_")
    .replace(/\\text[a-z]+\{([^}]*)\}/gi, "$1")
    .replace(/[{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parse a BibTeX (.bib) string into structured entries (supports nested braces,
 * quoted values, bare numbers/months, and `@article`/`@inproceedings`/`@misc`/etc.).
 */
export function parseBibTeX(bibContent: string): BibTeXEntry[] {
  const entries: BibTeXEntry[] = [];
  const text = bibContent.replace(/\r\n?/g, "\n");
  const headerRe = /@([a-zA-Z]+)\s*[{(]\s*([^,\s]+)\s*,/g;
  let match: RegExpExecArray | null;

  while ((match = headerRe.exec(text)) !== null) {
    const entryType = match[1].toLowerCase();
    if (entryType === "comment" || entryType === "preamble" || entryType === "string") continue;
    const citeKey = match[2].trim();
    const openChar = text[match.index + match[1].length + 1]?.trim() === "(" ? "(" : "{";
    const closeChar = openChar === "(" ? ")" : "}";

    let pos = headerRe.lastIndex;
    let depth = 1;
    const startBody = pos;
    while (pos < text.length && depth > 0) {
      const ch = text[pos];
      if (ch === openChar) depth++;
      else if (ch === closeChar) depth--;
      pos++;
    }
    const body = text.slice(startBody, Math.max(startBody, pos - 1));
    const fields: Record<string, string> = {};

    let i = 0;
    while (i < body.length) {
      while (i < body.length && /[\s,]/.test(body[i])) i++;
      const nameStart = i;
      while (i < body.length && /[a-zA-Z0-9_-]/.test(body[i])) i++;
      const fieldName = body.slice(nameStart, i).toLowerCase();
      while (i < body.length && /\s/.test(body[i])) i++;
      if (!fieldName || body[i] !== "=") {
        while (i < body.length && body[i] !== ",") i++;
        continue;
      }
      i++; // skip '='
      while (i < body.length && /\s/.test(body[i])) i++;

      let rawValue = "";
      if (body[i] === "{") {
        let braceDepth = 1;
        i++;
        const vStart = i;
        while (i < body.length && braceDepth > 0) {
          if (body[i] === "{") braceDepth++;
          else if (body[i] === "}") braceDepth--;
          i++;
        }
        rawValue = body.slice(vStart, Math.max(vStart, i - 1));
      } else if (body[i] === '"') {
        i++;
        const vStart = i;
        while (i < body.length && !(body[i] === '"' && body[i - 1] !== "\\")) i++;
        rawValue = body.slice(vStart, i);
        if (body[i] === '"') i++;
      } else {
        const vStart = i;
        while (i < body.length && body[i] !== ",") i++;
        rawValue = body.slice(vStart, i);
      }

      const cleaned = cleanBibValue(rawValue);
      if (cleaned) fields[fieldName] = cleaned;
    }

    entries.push({ entryType, citeKey, fields });
    headerRe.lastIndex = pos;
  }

  return entries;
}

/** Convert parsed BibTeX entries into numbered `StructuredCitation[]`. */
export function bibTeXToStructuredCitations(bibContent: string): StructuredCitation[] {
  const entries = parseBibTeX(bibContent);
  return entries.map((entry, idx) => {
    const f = entry.fields;
    const rawDoi = f.doi || extractDoiFromText(f.url) || undefined;
    const doi = rawDoi ? (extractDoiFromText(rawDoi) ?? rawDoi) : undefined;
    const pmid = f.pmid ? (extractPmidFromText(f.pmid) ?? f.pmid) : extractPmidFromText(f.url) ?? undefined;
    const arxivUrl =
      !f.url && f.eprint && /^\d{4}\.\d{4,5}(?:v\d+)?$/i.test(f.eprint)
        ? `https://arxiv.org/abs/${f.eprint}`
        : undefined;
    const url = f.url || (doi ? `https://doi.org/${doi}` : arxivUrl);
    const authors = f.author ? f.author.replace(/\s+and\s+/gi, ", ") : undefined;
    const journal = f.journal || f.booktitle || f.publisher || undefined;
    return {
      id: `bibkey-${entry.citeKey}`,
      citeKey: entry.citeKey,
      number: idx + 1,
      title: f.title || entry.citeKey,
      authors,
      journal,
      year: f.year,
      doi,
      pmid,
      url,
    };
  });
}

/**
 * Normalize a LaTeX (.tex) document + optional BibTeX (.bib) string into plain
 * prose with numeric `[N]` citation markers and `StructuredCitation[]`.
 * Preserves unknown `\cite{missing_key}` markers as orphan `[999...]` indicators
 * so missing bibliography entries are caught cleanly by the audit.
 */
export function normalizeLatexDocument(
  texContent: string,
  bibContent?: string
): {
  text: string;
  citations: StructuredCitation[];
  missingCiteKeys: string[];
} {
  // Strip LaTeX line comments (ignoring escaped \%)
  let clean = texContent
    .replace(/\r\n?/g, "\n")
    .replace(/(^|[^\\])%.*$/gm, "$1");

  const citations: StructuredCitation[] = bibContent
    ? bibTeXToStructuredCitations(bibContent)
    : [];

  // Also parse inline \begin{thebibliography} ... \bibitem{key} ...
  const bibEnvMatch = clean.match(
    /\\begin\{thebibliography\}[\s\S]*?\\end\{thebibliography\}/i
  );
  if (bibEnvMatch) {
    const bibEnv = bibEnvMatch[0];
    clean = clean.replace(bibEnv, "");
    const itemRe = /\\bibitem(?:\[[^\]]*\])?\{([^}]+)\}([\s\S]*?)(?=\\bibitem|\\end\{thebibliography\})/gi;
    let bm: RegExpExecArray | null;
    while ((bm = itemRe.exec(bibEnv)) !== null) {
      const key = bm[1].trim();
      if (citations.some((c) => c.citeKey === key)) continue;
      const raw = bm[2].replace(/\\[a-zA-Z]+\*?\{([^}]*)\}/g, "$1").replace(/\s+/g, " ").trim();
      citations.push({
        id: `bibitem-${key}`,
        citeKey: key,
        number: citations.length + 1,
        title: raw,
        doi: extractDoiFromText(raw) ?? undefined,
        pmid: extractPmidFromText(raw) ?? undefined,
        url: extractUrlFromText(raw) ?? undefined,
      });
    }
  }

  // Isolate document body if \begin{document} exists
  const docBody = clean.match(/\\begin\{document\}([\s\S]*?)\\end\{document\}/i);
  if (docBody) clean = docBody[1];

  const keyToNumber = new Map<string, number>();
  for (const c of citations) {
    if (c.citeKey) keyToNumber.set(c.citeKey, c.number);
  }

  const missingCiteKeys: string[] = [];
  const missingKeyToOrphanNum = new Map<string, number>();
  let nextOrphanNum = Math.max(900, citations.length + 100);

  // Rewrite \cite{...}, \citep{...}, \citet{...}, \autocite{...} -> [1, 2]
  clean = clean.replace(
    /\\(?:auto|text|paren|foot)?cite[pt*a-z]*(?:\[[^\]]*\])*\{([^}]+)\}/gi,
    (_whole, rawKeys: string) => {
      const nums: number[] = [];
      for (const rawKey of rawKeys.split(",")) {
        const key = rawKey.trim();
        if (!key) continue;
        const known = keyToNumber.get(key);
        if (known !== undefined) {
          nums.push(known);
        } else {
          if (!missingKeyToOrphanNum.has(key)) {
            missingKeyToOrphanNum.set(key, nextOrphanNum++);
            missingCiteKeys.push(key);
          }
          nums.push(missingKeyToOrphanNum.get(key)!);
        }
      }
      return nums.length > 0 ? `[${nums.join(", ")}]` : "";
    }
  );

  // Unwrap common LaTeX formatting commands while preserving prose
  clean = clean
    .replace(/\\(?:section|subsection|subsubsection|paragraph)\*?\{([^}]*)\}/gi, "\n\n## $1\n\n")
    .replace(/\\(?:textbf|textit|emph|texttt|underline|text)\{([^}]*)\}/gi, "$1")
    .replace(/\\(?:label|ref|eqref|bibliography|bibliographystyle|maketitle|tableofcontents)\{[^}]*\}/gi, "")
    .replace(/\\(?:begin|end)\{(?:abstract|itemize|enumerate|quote|figure|table|center)\}(?:\[[^\]]*\])?/gi, "\n")
    .replace(/\\item\b/gi, "\n- ")
    .replace(/~/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { text: clean, citations, missingCiteKeys };
}
