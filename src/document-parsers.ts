/**
 * BibTeX (.bib) and LaTeX (.tex) document parsers so researchers can lint
 * academic manuscripts directly alongside Markdown and plain-text drafts.
 */

import type { StructuredCitation } from "./types.js";
import {
  extractArxivIdFromText,
  extractDoiFromText,
  extractPmidFromText,
  extractUrlFromText,
  parseReferenceString,
} from "./bibliographic-audit.js";

export interface BibTeXEntry {
  entryType: string;
  citeKey: string;
  fields: Record<string, string>;
}

function isEscaped(text: string, idx: number): boolean {
  let slashes = 0;
  for (let i = idx - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

function cleanBibValue(raw: string): string {
  let out = raw
    .replace(/\\&/g, "&")
    .replace(/\\%/g, "%")
    .replace(/\\_/g, "_")
    .replace(/\\href\{[^}]*\}\{([^}]*)\}/gi, "$1")
    .replace(/\\url\{([^}]*)\}/gi, "$1")
    .replace(/\{\\['"`^~=.uvHckbd]\s*\{?([a-zA-Z])\}?\}/g, "$1")
    .replace(/\\['"`^~=.]\{?([a-zA-Z])\}?/g, "$1")
    .replace(/\\ss\b/g, "ss");

  for (let pass = 0; pass < 3; pass++) {
    const next = out.replace(/\\(?:text[a-z]+|emph|textit|textbf|texttt)\{([^{}]*)\}/gi, "$1");
    if (next === out) break;
    out = next;
  }

  return out
    .replace(/[{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parse a BibTeX (.bib) string into structured entries (supports nested braces,
 * quoted values with internal braces, whitespace before `(`, bare numbers/months,
 * `#` concatenation, and skips `@comment`/`@preamble`/`@string` blocks safely).
 */
export function parseBibTeX(bibContent: string): BibTeXEntry[] {
  const entries: BibTeXEntry[] = [];
  const text = bibContent.replace(/\r\n?/g, "\n");
  const headerRe = /@([a-zA-Z]+)\s*([{(])/g;
  let match: RegExpExecArray | null;

  while ((match = headerRe.exec(text)) !== null) {
    const entryType = match[1].toLowerCase();
    const openChar = match[2];
    const closeChar = openChar === "(" ? ")" : "}";

    let pos = headerRe.lastIndex;
    let depth = 1;
    let inQuotes = false;
    let innerBraceDepth = 0;
    const startBlock = pos;

    while (pos < text.length && depth > 0) {
      const ch = text[pos];
      if (inQuotes) {
        if (ch === "{" && !isEscaped(text, pos)) {
          innerBraceDepth++;
        } else if (ch === "}" && innerBraceDepth > 0 && !isEscaped(text, pos)) {
          innerBraceDepth--;
        } else if (ch === '"' && innerBraceDepth === 0 && !isEscaped(text, pos)) {
          inQuotes = false;
        }
      } else {
        if (ch === '"' && depth === 1 && !isEscaped(text, pos)) {
          inQuotes = true;
        } else if (ch === openChar && !isEscaped(text, pos)) {
          depth++;
        } else if (ch === closeChar && !isEscaped(text, pos)) {
          depth--;
        }
      }
      pos++;
    }

    // Always advance past the full block (including @comment / @preamble / @string)
    headerRe.lastIndex = pos;

    if (entryType === "comment" || entryType === "preamble" || entryType === "string") {
      continue;
    }

    const blockEnd = depth === 0 ? pos - 1 : pos;
    const block = text.slice(startBlock, Math.max(startBlock, blockEnd));
    const commaIdx = block.indexOf(",");
    if (commaIdx === -1) continue;
    const citeKey = block.slice(0, commaIdx).trim();
    if (!citeKey || /\s/.test(citeKey)) continue;

    const body = block.slice(commaIdx + 1);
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

      const valueParts: string[] = [];
      while (i < body.length) {
        while (i < body.length && /\s/.test(body[i])) i++;
        let part = "";
        if (body[i] === "{") {
          let braceDepth = 1;
          i++;
          const vStart = i;
          while (i < body.length && braceDepth > 0) {
            if (body[i] === "{" && !isEscaped(body, i)) braceDepth++;
            else if (body[i] === "}" && !isEscaped(body, i)) braceDepth--;
            i++;
          }
          part = body.slice(vStart, Math.max(vStart, braceDepth === 0 ? i - 1 : i));
        } else if (body[i] === '"') {
          i++;
          const vStart = i;
          let qBraceDepth = 0;
          while (i < body.length) {
            if (body[i] === "{" && !isEscaped(body, i)) qBraceDepth++;
            else if (body[i] === "}" && qBraceDepth > 0 && !isEscaped(body, i)) qBraceDepth--;
            else if (body[i] === '"' && qBraceDepth === 0 && !isEscaped(body, i)) break;
            i++;
          }
          part = body.slice(vStart, i);
          if (body[i] === '"') i++;
        } else {
          const vStart = i;
          while (i < body.length && body[i] !== "," && body[i] !== "#") i++;
          part = body.slice(vStart, i).trim();
        }
        if (part) valueParts.push(part);
        while (i < body.length && /\s/.test(body[i])) i++;
        if (body[i] === "#") {
          i++;
          continue;
        }
        break;
      }

      const cleaned = cleanBibValue(valueParts.join(" "));
      if (cleaned) fields[fieldName] = cleaned;
    }

    entries.push({ entryType, citeKey, fields });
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
    const rawPmid = f.pmid
      ? (extractPmidFromText(f.pmid) ?? (/^\d{1,9}$/.test(f.pmid.trim()) ? f.pmid.trim() : undefined))
      : undefined;
    const pmid = rawPmid ?? extractPmidFromText(f.url) ?? undefined;
    const eprintArxivId = f.eprint
      ? extractArxivIdFromText(`arXiv:${f.eprint.trim()}`)
      : null;
    const arxivUrl = !f.url && eprintArxivId ? `https://arxiv.org/abs/${eprintArxivId}` : undefined;
    const url = f.url || (doi ? `https://doi.org/${doi}` : arxivUrl);
    const authors = f.author ? f.author.replace(/\s+and\s+/gi, "; ") : undefined;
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

function stripLatexComments(tex: string): string {
  return tex
    .split("\n")
    .map((line) => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] === "%" && !isEscaped(line, i)) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n");
}

/**
 * Normalize a LaTeX (.tex) document + optional BibTeX (.bib) string into plain
 * prose with numeric `[N]` citation markers and `StructuredCitation[]`.
 * Preserves unknown `\cite{missing_key}` markers as orphan `[900...]` indicators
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
  // Strip LaTeX line comments while preserving escaped \% and properly stripping comments after \\
  let clean = stripLatexComments(texContent.replace(/\r\n?/g, "\n"));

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
    const itemRe =
      /\\bibitem(?:\[[^\]]*\])?\{([^}]+)\}([\s\S]*?)(?=\\bibitem|\\end\{thebibliography\})/gi;
    let bm: RegExpExecArray | null;
    while ((bm = itemRe.exec(bibEnv)) !== null) {
      const key = bm[1].trim();
      if (citations.some((c) => c.citeKey === key)) continue;
      const raw = bm[2]
        .replace(/\\[a-zA-Z]+\*?\{([^}]*)\}/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
      const parsed = parseReferenceString(raw);
      citations.push({
        id: `bibitem-${key}`,
        citeKey: key,
        number: citations.length + 1,
        title: parsed.title || raw,
        authors: parsed.authors,
        journal: parsed.journal,
        year: parsed.year,
        doi: parsed.doi ?? extractDoiFromText(raw) ?? undefined,
        pmid: parsed.pmid ?? extractPmidFromText(raw) ?? undefined,
        url: parsed.url ?? extractUrlFromText(raw) ?? undefined,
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
