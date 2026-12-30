/**
 * Authoritative Bibliographic Audit (CrossRef + OpenAlex + PubMed + Exa)
 *
 * Two-stage existence and metadata audit for scholarly and web references:
 *   1. Direct identifier lookup (PMID -> PubMed eSummary; DOI -> CrossRef, then OpenAlex).
 *      If an explicit DOI/PMID fails with 404, still runs a bibliographic title search so
 *      a mistyped identifier can be distinguished from a hallucinated paper and fixed in 1 click.
 *   2. Bibliographic search (OpenAlex + CrossRef) by title, first author, and year when no
 *      identifier is present or the supplied identifier does not exist.
 *   3. Web URL verification via Exa Contents (when configured) or direct HTTP probe,
 *      returning clean verbatim page text for downstream claim verification.
 */

import { abstractFromInvertedIndex, decodeEntities } from "./source-excerpts.js";
import {
  exaGetContents,
  findExaContent,
  isExaConfigured,
  type ExaClientOptions,
} from "./exa.js";
import { DEFAULT_USER_AGENT } from "./version.js";
import { cancelResponseBody, isSafePublicHttpUrl, safeFetch } from "./net-safety.js";

export type BibliographicSeverity =
  | "verified"
  | "minor_inconsistency"
  | "major_inconsistency"
  | "unverifiable";

export type BibliographicRegistry = "crossref" | "openalex" | "pubmed" | "url" | "exa";

export interface BibliographicDiscrepancy {
  field: "title" | "authors" | "year" | "journal" | "doi" | "pmid" | "existence";
  severity: "minor" | "major";
  expected: string;
  found: string;
  message: string;
}

export interface CanonicalCitationRecord {
  title: string;
  authors: string[];
  authorSummary: string;
  year?: string;
  journal?: string;
  doi?: string;
  pmid?: string;
  url?: string;
  abstract?: string;
  oaPdfUrl?: string;
  registry: BibliographicRegistry;
  registryId?: string;
}

export interface BibliographicAuditInput {
  id: string;
  label?: string;
  rawText?: string;
  title?: string;
  authors?: string;
  year?: string;
  journal?: string;
  doi?: string;
  pmid?: string;
  url?: string;
}

export interface BibliographicAuditResult {
  id: string;
  label?: string;
  rawText?: string;
  status: BibliographicSeverity;
  matchedBy: BibliographicRegistry | null;
  confidence: number;
  discrepancies: BibliographicDiscrepancy[];
  canonical: CanonicalCitationRecord | null;
  suggestedCitation?: string;
}

export interface BibliographicAuditOptions {
  maxItems?: number;
  concurrency?: number;
  /** Enable Exa Contents fallback for web URLs and bot-blocked pages (auto-enabled when apiKey or EXA_API_KEY is set). */
  useExa?: boolean;
  exa?: ExaClientOptions;
  mailto?: string;
}

const DEFAULT_MAILTO = "support@bintex.life";
const LOOKUP_TIMEOUT_MS = 6500;
const AUDIT_CONCURRENCY = 3;

const TITLE_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "into",
  "is", "it", "of", "on", "or", "that", "the", "to", "with", "via", "using",
]);

const KNOWN_VENUE_ALIASES: Array<[RegExp, string]> = [
  [/\b(?:n\s*engl\s*j\s*med|nejm|new\s+england\s+journal\s+of\s+medicine)\b/i, "nejm"],
  [/\b(?:proc\s*natl\s*acad\s*sci|pnas|proceedings\s+of\s+the\s+national\s+academy\s+of\s+sciences)\b/i, "pnas"],
  [/\b(?:jama|journal\s+of\s+the\s+american\s+medical\s+association)\b/i, "jama"],
  [/\b(?:bmj|british\s+medical\s+journal)\b/i, "bmj"],
  [/\b(?:neurips|nips|(?:advances\s+in\s+)?neural\s+information\s+processing\s+systems)\b/i, "neurips"],
  [/\b(?:icml|international\s+conference\s+on\s+machine\s+learning)\b/i, "icml"],
  [/\b(?:iclr|international\s+conference\s+on\s+learning\s+representations)\b/i, "iclr"],
  [/\b(?:cvpr|computer\s+vision\s+and\s+pattern\s+recognition)\b/i, "cvpr"],
  [/\b(?:acl|association\s+for\s+computational\s+linguistics)\b/i, "acl"],
  [/\b(?:emnlp|empirical\s+methods\s+in\s+natural\s+language\s+processing)\b/i, "emnlp"],
  [/\b(?:arxiv|corr)\b/i, "arxiv"],
  [/\b(?:biorxiv)\b/i, "biorxiv"],
  [/\b(?:medrxiv)\b/i, "medrxiv"],
];

// ============================================================================
// Pure extraction, normalization & scoring helpers
// ============================================================================

const ARXIV_ID_CORE =
  "(?:\\d{4}\\.\\d{4,5}|[a-z-]+(?:\\.[a-z]{2})?\\/\\d{7})";
const ARXIV_URL_RE = new RegExp(
  `arxiv\\.org\\/(?:abs|pdf|html)\\/(${ARXIV_ID_CORE})(?:v\\d+)?(?:\\.pdf)?(?=$|[\\s"'<>)\\]},;?#])`,
  "i"
);
const ARXIV_EXPLICIT_RE = new RegExp(
  `\\barxiv[:\\s]+(${ARXIV_ID_CORE})(?:v\\d+)?(?=$|[\\s"'<>)\\]},;.?#])`,
  "i"
);

export function extractArxivIdFromText(text: string | undefined | null): string | null {
  if (!text) return null;
  const urlMatch = text.match(ARXIV_URL_RE);
  if (urlMatch) return urlMatch[1];
  const explicitMatch = text.match(ARXIV_EXPLICIT_RE);
  if (explicitMatch) return explicitMatch[1];
  return null;
}

/**
 * Forward-scan a DOI candidate starting at `10.xxxx/...`, keeping balanced
 * internal parentheses/brackets (Elsevier PII, JSTOR/AMS) and SICI `<digits...>`
 * segments while stopping cleanly at the first unmatched enclosing delimiter,
 * query string, fragment, or prose punctuation.
 */
function scanBalancedDoi(candidate: string): string {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let end = candidate.length;

  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate[i];
    if (/\s/.test(ch) || ch === '"' || ch === "'" || ch === "?" || ch === "#") {
      end = i;
      break;
    }
    if (ch === "(") {
      parenDepth++;
    } else if (ch === ")") {
      if (parenDepth === 0) {
        end = i;
        break;
      }
      parenDepth--;
    } else if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]") {
      if (bracketDepth === 0) {
        end = i;
        break;
      }
      bracketDepth--;
    } else if (ch === "{") {
      braceDepth++;
    } else if (ch === "}") {
      if (braceDepth === 0) {
        end = i;
        break;
      }
      braceDepth--;
    } else if (ch === "<") {
      // Allow Wiley/AMS/JSTOR SICI internal angle-bracket segments (e.g. <1661::AID-SIM968>)
      const sici = candidate.slice(i).match(/^<\d[^<>\s"']*>/);
      if (sici) {
        i += sici[0].length - 1;
      } else {
        end = i;
        break;
      }
    } else if (ch === ">") {
      end = i;
      break;
    }
  }

  let doi = candidate.slice(0, end).replace(/[.,;:]+$/, "");
  // Trim trailing unbalanced opening delimiters left by broken punctuation
  while (doi.endsWith("(") || doi.endsWith("[") || doi.endsWith("{")) {
    doi = doi.slice(0, -1).replace(/[.,;:]+$/, "");
  }
  return doi;
}

export function extractDoiFromText(text: string | undefined | null): string | null {
  if (!text) return null;
  const m = text.match(
    /(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*|(?<![0-9A-Za-z.$]))(10\.\d{4,9}\/\S+)/i
  );
  if (m) {
    const doi = scanBalancedDoi(m[1]);
    const slashIdx = doi.indexOf("/");
    if (slashIdx !== -1 && doi.length > slashIdx + 1) {
      return doi;
    }
  }
  const arxivId = extractArxivIdFromText(text);
  if (arxivId) return `10.48550/arXiv.${arxivId}`;
  return null;
}

export function extractPmidFromText(text: string | undefined | null): string | null {
  if (!text) return null;
  const urlMatch = text.match(
    /(?:pubmed\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov\/pubmed)\/(\d{1,9})(?=$|[/?#\s"'<>)\]},;.])/i
  );
  if (urlMatch) return urlMatch[1];
  const explicitMatch = text.match(/\bPMID[:\s#]*(\d{1,9})\b/i);
  if (explicitMatch) return explicitMatch[1];
  return null;
}

export function extractUrlFromText(text: string | undefined | null): string | null {
  if (!text) return null;
  const m = text.match(/https?:\/\/\S+/i);
  if (!m) return null;
  const raw = m[0];
  let parenDepth = 0;
  let bracketDepth = 0;
  let end = raw.length;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"' || ch === "'" || ch === "<" || ch === ">" || ch === "}") {
      end = i;
      break;
    }
    if (ch === "(") {
      parenDepth++;
    } else if (ch === ")") {
      if (parenDepth === 0) {
        end = i;
        break;
      }
      parenDepth--;
    } else if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]") {
      if (bracketDepth === 0) {
        end = i;
        break;
      }
      bracketDepth--;
    }
  }

  let url = raw.slice(0, end).replace(/[.,;:'"]+$/, "");
  while (url.endsWith(")")) {
    const opens = (url.match(/\(/g) ?? []).length;
    const closes = (url.match(/\)/g) ?? []).length;
    if (closes > opens) {
      url = url.slice(0, -1).replace(/[.,;:'"]+$/, "");
    } else {
      break;
    }
  }
  return url || null;
}

function stripAccents(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function normalizeTitle(value: string | undefined | null): string {
  if (!value) return "";
  return stripAccents(value)
    .toLowerCase()
    .replace(/<[^<>]+>/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function titleTokens(value: string | undefined | null): string[] {
  return normalizeTitle(value)
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !TITLE_STOP_WORDS.has(w));
}

/** Symmetric token-overlap + prefix/containment similarity in [0, 1]. */
export function titleSimilarity(
  a: string | undefined | null,
  b: string | undefined | null
): number {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (Math.min(na.length, nb.length) >= 20 && (na.includes(nb) || nb.includes(na))) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    if (ratio >= 0.65) {
      return Math.max(0.88, ratio);
    }
  }
  const ta = new Set(titleTokens(a));
  const tb = new Set(titleTokens(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let overlap = 0;
  for (const token of ta) {
    if (tb.has(token)) overlap++;
  }
  const jaccard = overlap / (ta.size + tb.size - overlap);
  const containment = overlap / Math.min(ta.size, tb.size);
  return Math.min(1, jaccard * 0.65 + containment * 0.35);
}

/** Extract normalized surnames from an author string like "Vaswani, A., Shazeer, N." or "A. Vaswani et al." */
export function extractSurnames(authors: string | string[] | undefined | null): string[] {
  if (!authors) return [];
  const rawList = Array.isArray(authors)
    ? authors
    : authors
        .replace(/\bet\s+al\.?/gi, "")
        .replace(/\s+&\s+|\s+and\s+/gi, ";")
        .split(/[;]+/)
        .flatMap((chunk) => {
          const trimmed = chunk.trim();
          if (!trimmed) return [];
          const commaParts = trimmed.split(",").map((p) => p.trim()).filter(Boolean);
          if (commaParts.length >= 2 && /^[A-Z]\.?(\s*[A-Z]\.?)*$/.test(commaParts[1])) {
            const paired: string[] = [];
            for (let i = 0; i < commaParts.length; i += 2) {
              paired.push(commaParts[i]);
            }
            return paired;
          }
          // Handle BibTeX / APA single-author "Surname, Given [M.]" chunks
          if (
            commaParts.length === 2 &&
            !/\s/.test(commaParts[0]) &&
            /^[A-Z][a-zA-Z.'-]*(?:\s+[A-Z][a-zA-Z.'-]*){0,2}$/.test(commaParts[1])
          ) {
            return [commaParts[0]];
          }
          return commaParts;
        });

  const surnames: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    const clean = stripAccents(entry)
      .replace(/\b(?:dr|prof|jr|sr|ii|iii|phd|md)\b\.?/gi, "")
      .replace(/[^a-zA-Z\s'-]/g, " ")
      .trim();
    if (!clean) continue;
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    let candidate = parts[parts.length - 1];
    // Swap to first token ONLY for uppercase trailing initials (e.g. "Jumper J", "Jumper JM"),
    // NOT mixed-case 2-letter surnames like "Wei Li" or "Jie Wu".
    if (/^[A-Z]{1,2}$/.test(candidate) && parts.length >= 2) {
      candidate = parts[0];
    }
    const lower = candidate.toLowerCase();
    if (lower.length >= 2 && !seen.has(lower)) {
      seen.add(lower);
      surnames.push(lower);
    }
  }
  return surnames;
}

function normalizeVenue(venue: string | undefined | null): string {
  if (!venue) return "";
  const clean = stripAccents(venue).trim();
  for (const [pattern, alias] of KNOWN_VENUE_ALIASES) {
    if (pattern.test(clean)) return alias;
  }
  return clean.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function venuesCompatible(
  a: string | undefined | null,
  b: string | undefined | null
): boolean {
  const na = normalizeVenue(a);
  const nb = normalizeVenue(b);
  if (!na || !nb) return true;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const ta = new Set(na.split(/\s+/).filter((w) => w.length >= 3 && !TITLE_STOP_WORDS.has(w)));
  const tb = new Set(nb.split(/\s+/).filter((w) => w.length >= 3 && !TITLE_STOP_WORDS.has(w)));
  if (ta.size === 0 || tb.size === 0) return true;
  let shared = 0;
  for (const tok of ta) {
    if (tb.has(tok)) shared++;
  }
  return shared >= 1;
}

function splitReferenceSegments(text: string): string[] {
  // Protect leading initials (e.g. "A. Vaswani, N. Shazeer") from being treated as sentence breaks,
  // while still allowing trailing Vancouver initials like "Pritzel A. Title..." to split.
  const protectedText = text.replace(
    /(^|[,;&]\s+|\band\s+|\b[A-Z]\.\s+)([A-Z])\.\s+(?=[A-Z])/g,
    "$1$2__INIT__ "
  );
  return protectedText
    .split(/(?<=[.?!])\s+/)
    .map((p) => p.replace(/__INIT__/g, ".").trim())
    .filter(Boolean);
}

/** Parse a raw bibliography line (Vancouver / APA / MLA / IEEE / numbered) into structured fields. */
export function parseReferenceString(raw: string): Omit<BibliographicAuditInput, "id"> {
  const trimmed = raw.trim();
  const doi = extractDoiFromText(trimmed) ?? undefined;
  const pmid = extractPmidFromText(trimmed) ?? undefined;
  const url = extractUrlFromText(trimmed) ?? undefined;

  let body = trimmed.replace(/^(?:\[\d+\]|\d+[.)])\s*/, "").trim();
  // Strip URL / DOI / PMID / arXiv tokens cleanly without leaving trailing slashes or unmatched parens
  body = body
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\bdoi:\s*\S+/gi, "")
    .replace(/(?<![0-9A-Za-z.$])10\.\d{4,9}\/\S+/gi, "")
    .replace(/\bPMID[:\s#]*\d{1,9}\b\.?/gi, "")
    .replace(
      new RegExp(`\\barXiv[:\\s]+${ARXIV_ID_CORE}(?:v\\d+)?\\b\\.?`, "gi"),
      ""
    )
    .replace(/\(\s*\)|\[\s*\]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[\s,;:]+$/, "")
    .trim();

  const yearMatches = Array.from(body.matchAll(/\b((?:19|20)\d{2})[a-z]?\b/g));
  const year = yearMatches.length > 0 ? yearMatches[0][1] : undefined;

  let authors: string | undefined;
  let title: string | undefined;
  let journal: string | undefined;

  const apaMatch = body.match(/^(.+?)\s*\(((?:19|20)\d{2}[a-z]?)\)\.?\s+(.+)$/);
  if (apaMatch) {
    authors = apaMatch[1].replace(/[.,\s]+$/, "").trim() || undefined;
    const rest = apaMatch[3].trim();
    const quoteMatch = rest.match(/^[""“]([^""”]{8,})[""”]\.?\s*(.*)$/);
    if (quoteMatch) {
      title = quoteMatch[1].trim();
      journal = quoteMatch[2].replace(/^In\s+/i, "").split(/[,;(:]|\d/)[0]?.trim() || undefined;
    } else {
      const parts = splitReferenceSegments(rest);
      title = parts[0]?.replace(/\.$/, "").trim() || undefined;
      if (parts[1]) {
        journal =
          parts[1]
            .replace(/^In\s+/i, "")
            .split(/[,;(:]|\d/)[0]
            ?.replace(/\.$/, "")
            .trim() || undefined;
      }
    }
  } else {
    const quoted = body.match(/^(.+?)[.,]?\s+[""“]([^""”]{8,})[""”][.,]?\s*(.*)$/);
    if (quoted) {
      authors = quoted[1].replace(/[.,\s]+$/, "").trim() || undefined;
      title = quoted[2].trim();
      const tail = quoted[3].replace(/\b(?:19|20)\d{2}\b/g, "").trim();
      journal = tail.split(/[,;(:]|\d/)[0]?.replace(/\.$/, "").trim() || undefined;
    } else {
      const segments = splitReferenceSegments(body);
      if (segments.length >= 2) {
        authors = segments[0].replace(/\.$/, "").trim();
        title = segments[1].replace(/\.$/, "").trim();
        if (segments[2]) {
          journal =
            segments[2]
              .replace(/\b(?:19|20)\d{2}\b/g, "")
              .split(/[,;(:]|\d/)[0]
              ?.replace(/\.$/, "")
              .trim() || undefined;
        }
      } else if (segments.length === 1) {
        title = segments[0].replace(/\b(?:19|20)\d{2}\b/g, "").replace(/\.$/, "").trim() || undefined;
      }
    }
  }

  if (journal && (journal.length < 2 || /^\d+$/.test(journal))) {
    journal = undefined;
  }

  return { rawText: trimmed, title, authors, year, journal, doi, pmid, url };
}

export function formatAuthorSummary(authors: string[]): string {
  if (authors.length === 0) return "";
  if (authors.length === 1) return authors[0];
  if (authors.length === 2) return `${authors[0]} & ${authors[1]}`;
  if (authors.length === 3) return `${authors[0]}, ${authors[1]}, & ${authors[2]}`;
  return `${authors[0]} et al.`;
}

export function formatSuggestedCitation(canonical: CanonicalCitationRecord): string {
  const parts: string[] = [];
  if (canonical.authorSummary) parts.push(`${canonical.authorSummary.replace(/\.$/, "")}.`);
  if (canonical.year) parts.push(`(${canonical.year}).`);
  if (canonical.title) parts.push(`${canonical.title.replace(/\.$/, "")}.`);
  if (canonical.journal) parts.push(`${canonical.journal.replace(/\.$/, "")}.`);
  if (canonical.doi) parts.push(`https://doi.org/${canonical.doi}`);
  else if (canonical.pmid) parts.push(`PMID: ${canonical.pmid}`);
  else if (canonical.url) parts.push(canonical.url);
  return parts.join(" ").trim();
}

/**
 * Pure field-by-field comparison between a draft reference and an authoritative
 * canonical record from CrossRef / OpenAlex / PubMed.
 */
export function compareMetadataToCanonical(
  input: BibliographicAuditInput,
  canonical: CanonicalCitationRecord,
  options: { suppliedIdentifierNotFound?: { field: "doi" | "pmid"; value: string } } = {}
): {
  status: BibliographicSeverity;
  confidence: number;
  discrepancies: BibliographicDiscrepancy[];
} {
  const discrepancies: BibliographicDiscrepancy[] = [];

  if (options.suppliedIdentifierNotFound) {
    const { field, value } = options.suppliedIdentifierNotFound;
    const label = field.toUpperCase();
    const replacement = field === "doi" ? canonical.doi : canonical.pmid;
    discrepancies.push({
      field,
      severity: "major",
      expected: replacement || "Not assigned",
      found: value,
      message: replacement
        ? `${label} ${value} does not exist; matched paper uses ${label} ${replacement}.`
        : `${label} ${value} does not exist in authoritative registries.`,
    });
  }

  // 1. Title check
  const sim = input.title ? titleSimilarity(input.title, canonical.title) : 1;
  if (input.title && canonical.title) {
    if (sim < 0.62) {
      discrepancies.push({
        field: "title",
        severity: "major",
        expected: canonical.title,
        found: input.title,
        message: `Title does not match the registered work ("${canonical.title}").`,
      });
    } else if (sim < 0.86) {
      discrepancies.push({
        field: "title",
        severity: "minor",
        expected: canonical.title,
        found: input.title,
        message: `Title wording differs slightly from ${
          canonical.registry === "crossref"
            ? "CrossRef"
            : canonical.registry === "openalex"
              ? "OpenAlex"
              : canonical.registry === "pubmed"
                ? "PubMed"
                : canonical.registry.toUpperCase()
        }.`,
      });
    }
  }

  // 2. Year check
  const inputYearNum = input.year ? parseInt(input.year, 10) : NaN;
  const canonicalYearNum = canonical.year ? parseInt(canonical.year, 10) : NaN;
  if (
    Number.isFinite(inputYearNum) &&
    Number.isFinite(canonicalYearNum) &&
    inputYearNum !== canonicalYearNum
  ) {
    const delta = Math.abs(inputYearNum - canonicalYearNum);
    discrepancies.push({
      field: "year",
      severity: delta >= 2 ? "major" : "minor",
      expected: String(canonicalYearNum),
      found: String(inputYearNum),
      message:
        delta === 1
          ? `Published in ${canonicalYearNum} (draft cites ${inputYearNum}; may reflect preprint vs. final year).`
          : `Published in ${canonicalYearNum}, not ${inputYearNum}.`,
    });
  }

  // 3. Author check
  const inputSurnames = extractSurnames(input.authors);
  const canonicalSurnames = extractSurnames(canonical.authors);
  if (inputSurnames.length > 0 && canonicalSurnames.length > 0) {
    const canonicalSet = new Set(canonicalSurnames);
    const matchedSurnames = inputSurnames.filter((s) => canonicalSet.has(s));
    const firstMatches = canonicalSurnames[0] === inputSurnames[0];
    if (matchedSurnames.length === 0) {
      discrepancies.push({
        field: "authors",
        severity: "major",
        expected: canonical.authorSummary || canonical.authors.slice(0, 3).join(", "),
        found: input.authors || "",
        message: `Authors do not match the matched publication (${canonical.authorSummary || canonical.authors[0]}).`,
      });
    } else if (!firstMatches) {
      if (canonicalSet.has(inputSurnames[0])) {
        discrepancies.push({
          field: "authors",
          severity: "minor",
          expected: canonical.authorSummary || canonical.authors[0],
          found: input.authors || "",
          message: `First author is ${canonical.authors[0]} (draft leads with ${
            input.authors?.split(/[,;]/)[0]?.trim() || inputSurnames[0]
          }).`,
        });
      } else {
        discrepancies.push({
          field: "authors",
          severity: "major",
          expected: canonical.authorSummary || canonical.authors[0],
          found: input.authors || "",
          message: `First author (${
            input.authors?.split(/[,;]/)[0]?.trim() || inputSurnames[0]
          }) is not listed on the matched publication (${canonical.authorSummary || canonical.authors[0]}).`,
        });
      }
    }
  }

  // 4. Venue / journal check
  if (input.journal && canonical.journal && !venuesCompatible(input.journal, canonical.journal)) {
    discrepancies.push({
      field: "journal",
      severity: "minor",
      expected: canonical.journal,
      found: input.journal,
      message: `Venue is "${canonical.journal}" (draft lists "${input.journal}").`,
    });
  }

  // 5. DOI consistency check when matched via another identifier (e.g. PMID)
  if (
    input.doi &&
    canonical.doi &&
    options.suppliedIdentifierNotFound?.field !== "doi"
  ) {
    const normInputDoi = (extractDoiFromText(input.doi) ?? input.doi).trim().toLowerCase();
    const normCanonicalDoi = (extractDoiFromText(canonical.doi) ?? canonical.doi)
      .trim()
      .toLowerCase();
    if (normInputDoi && normCanonicalDoi && normInputDoi !== normCanonicalDoi) {
      discrepancies.push({
        field: "doi",
        severity: "major",
        expected: canonical.doi,
        found: input.doi,
        message: `DOI ${input.doi} does not match the registered DOI (${canonical.doi}).`,
      });
    }
  }

  const hasMajor = discrepancies.some((d) => d.severity === "major");
  const hasMinor = discrepancies.some((d) => d.severity === "minor");
  const status: BibliographicSeverity = hasMajor
    ? "major_inconsistency"
    : hasMinor
      ? "minor_inconsistency"
      : "verified";

  return {
    status,
    confidence: Number(sim.toFixed(2)),
    discrepancies,
  };
}

// ============================================================================
// Upstream registry fetchers (CrossRef, OpenAlex, PubMed, Exa / URL fallback)
// ============================================================================

interface FetchResult<T> {
  kind: "found" | "not_found" | "error";
  data?: T;
}

function stripJatsTitleElements(raw: string): string {
  const lower = raw.toLowerCase();
  let out = "";
  let pos = 0;
  while (pos < raw.length) {
    const open = lower.indexOf("<jats:title", pos);
    if (open === -1) {
      out += raw.slice(pos);
      break;
    }
    const openEnd = raw.indexOf(">", open + 11);
    if (openEnd === -1) {
      out += raw.slice(pos);
      break;
    }
    const close = lower.indexOf("</jats:title>", openEnd + 1);
    if (close === -1) {
      out += raw.slice(pos);
      break;
    }
    out += raw.slice(pos, open) + " ";
    pos = close + 13;
  }
  return out;
}

function stripJatsMarkup(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = decodeEntities(
    stripJatsTitleElements(raw).replace(/<[^<>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, 2200) : undefined;
}

interface CrossRefWork {
  DOI?: string;
  title?: string[];
  author?: Array<{ family?: string; given?: string; name?: string }>;
  "container-title"?: string[];
  issued?: { "date-parts"?: number[][] };
  published?: { "date-parts"?: number[][] };
  "published-print"?: { "date-parts"?: number[][] };
  "published-online"?: { "date-parts"?: number[][] };
  URL?: string;
  abstract?: string;
}

function mapCrossRefWork(work: CrossRefWork): CanonicalCitationRecord | null {
  const title = work.title?.[0]?.replace(/\s+/g, " ").trim();
  if (!title) return null;
  const authors = (work.author ?? [])
    .map((a) => {
      if (a.family && a.given) return `${a.given} ${a.family}`.trim();
      return (a.family || a.name || "").trim();
    })
    .filter(Boolean);
  const yearNum =
    work.issued?.["date-parts"]?.[0]?.[0] ??
    work["published-print"]?.["date-parts"]?.[0]?.[0] ??
    work["published-online"]?.["date-parts"]?.[0]?.[0] ??
    work.published?.["date-parts"]?.[0]?.[0];
  const doi = work.DOI?.trim() || undefined;
  return {
    title,
    authors,
    authorSummary: formatAuthorSummary(authors),
    year: yearNum ? String(yearNum) : undefined,
    journal: work["container-title"]?.[0]?.trim() || undefined,
    doi,
    url: doi ? `https://doi.org/${doi}` : work.URL || undefined,
    abstract: stripJatsMarkup(work.abstract),
    registry: "crossref",
    registryId: doi,
  };
}

interface OpenAlexWork {
  id?: string;
  doi?: string;
  display_name?: string;
  publication_year?: number;
  authorships?: Array<{ author?: { display_name?: string } }>;
  primary_location?: {
    landing_page_url?: string;
    pdf_url?: string;
    source?: { display_name?: string };
  };
  open_access?: { oa_url?: string };
  ids?: { pmid?: string; doi?: string };
  abstract_inverted_index?: Record<string, number[]> | null;
}

function mapOpenAlexWork(work: OpenAlexWork): CanonicalCitationRecord | null {
  const title = work.display_name?.replace(/\s+/g, " ").trim();
  if (!title) return null;
  const authors = (work.authorships ?? [])
    .map((a) => a.author?.display_name?.trim() || "")
    .filter(Boolean);
  const rawDoi = work.doi || work.ids?.doi;
  const doi = extractDoiFromText(rawDoi) ?? undefined;
  const pmid = extractPmidFromText(work.ids?.pmid) ?? undefined;
  const oaPdfUrl = work.primary_location?.pdf_url || work.open_access?.oa_url || undefined;
  return {
    title,
    authors,
    authorSummary: formatAuthorSummary(authors),
    year: work.publication_year ? String(work.publication_year) : undefined,
    journal: work.primary_location?.source?.display_name?.trim() || undefined,
    doi,
    pmid,
    url: doi
      ? `https://doi.org/${doi}`
      : work.primary_location?.landing_page_url || work.id || undefined,
    abstract: abstractFromInvertedIndex(work.abstract_inverted_index, 2200) ?? undefined,
    oaPdfUrl,
    registry: "openalex",
    registryId: work.id,
  };
}

const NATIVE_FETCH = globalThis.fetch;
const RETRYABLE_REGISTRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_REGISTRY_RETRIES = 2;
const CROSSREF_SEARCH_MIN_INTERVAL_MS = 180;

let crossRefSearchQueue: Promise<void> = Promise.resolve();
let lastCrossRefSearchAt = 0;

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(4000, Math.round(seconds * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - Date.now();
    if (delta > 0) return Math.min(4000, delta);
  }
  return null;
}

async function scheduleCrossRefSearchSlot<T>(task: () => Promise<T>): Promise<T> {
  if (globalThis.fetch !== NATIVE_FETCH) return task();
  let release!: () => void;
  const prev = crossRefSearchQueue;
  crossRefSearchQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    const waitMs = Math.max(
      0,
      lastCrossRefSearchAt + CROSSREF_SEARCH_MIN_INTERVAL_MS - Date.now()
    );
    if (waitMs > 0) await sleep(waitMs);
    lastCrossRefSearchAt = Date.now();
    return await task();
  } finally {
    release();
  }
}

async function fetchRegistryResponse(
  url: string,
  options: { timeoutMs?: number; maxRetries?: number } = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? MAX_REGISTRY_RETRIES;
  const isMocked = globalThis.fetch !== NATIVE_FETCH;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, {
      headers: { "User-Agent": DEFAULT_USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!RETRYABLE_REGISTRY_STATUSES.has(res.status) || attempt === maxRetries) {
      return res;
    }
    const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
    await cancelResponseBody(res);
    if (!isMocked) {
      const backoffMs =
        retryAfterMs ?? 500 * (attempt + 1) + Math.floor(Math.random() * 250);
      await sleep(backoffMs);
    }
  }
  throw new Error("Unreachable retry loop state");
}

async function lookupCrossRefByDoi(
  doi: string,
  mailto = DEFAULT_MAILTO
): Promise<FetchResult<CanonicalCitationRecord>> {
  try {
    const res = await fetchRegistryResponse(
      `https://api.crossref.org/works/${encodeURIComponent(doi)}?mailto=${encodeURIComponent(mailto)}`
    );
    if (res.status === 404) {
      await cancelResponseBody(res);
      return { kind: "not_found" };
    }
    if (!res.ok) {
      await cancelResponseBody(res);
      return { kind: "error" };
    }
    const json = (await res.json()) as { message?: CrossRefWork };
    const record = json.message ? mapCrossRefWork(json.message) : null;
    return record ? { kind: "found", data: record } : { kind: "not_found" };
  } catch {
    return { kind: "error" };
  }
}

async function lookupOpenAlexByDoi(
  doi: string,
  mailto = DEFAULT_MAILTO
): Promise<FetchResult<CanonicalCitationRecord>> {
  try {
    const key = typeof process !== "undefined" ? process.env?.OPENALEX_API_KEY : undefined;
    const select =
      "id,doi,display_name,publication_year,authorships,primary_location,open_access,ids,abstract_inverted_index";
    const url =
      `https://api.openalex.org/works/doi:${encodeURIComponent(doi)}` +
      `?select=${select}&mailto=${encodeURIComponent(mailto)}` +
      (key ? `&api_key=${encodeURIComponent(key)}` : "");
    const res = await fetchRegistryResponse(url);
    if (res.status === 404) {
      await cancelResponseBody(res);
      return { kind: "not_found" };
    }
    if (!res.ok) {
      await cancelResponseBody(res);
      return { kind: "error" };
    }
    const work = (await res.json()) as OpenAlexWork;
    const record = mapOpenAlexWork(work);
    return record ? { kind: "found", data: record } : { kind: "not_found" };
  } catch {
    return { kind: "error" };
  }
}

async function lookupPubMedByPmid(pmid: string): Promise<FetchResult<CanonicalCitationRecord>> {
  try {
    const res = await fetchRegistryResponse(
      `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${encodeURIComponent(pmid)}&retmode=json`
    );
    if (!res.ok) {
      await cancelResponseBody(res);
      return { kind: "error" };
    }
    const json = (await res.json()) as {
      result?: { uids?: string[]; [uid: string]: unknown };
    };
    const entry = json.result?.[pmid] as
      | {
          error?: string;
          title?: string;
          authors?: Array<{ name?: string }>;
          pubdate?: string;
          fulljournalname?: string;
          source?: string;
          articleids?: Array<{ idtype?: string; value?: string }>;
        }
      | undefined;
    if (!entry || entry.error || !entry.title) return { kind: "not_found" };
    const doiId = entry.articleids?.find((a) => a.idtype === "doi")?.value;
    const doi = extractDoiFromText(doiId) ?? undefined;
    const yearMatch = entry.pubdate?.match(/\b((?:19|20)\d{2})\b/);
    const authors = (entry.authors ?? []).map((a) => a.name?.trim() || "").filter(Boolean);
    return {
      kind: "found",
      data: {
        title: entry.title.replace(/\.$/, "").trim(),
        authors,
        authorSummary: formatAuthorSummary(authors),
        year: yearMatch?.[1],
        journal: (entry.fulljournalname || entry.source || "").trim() || undefined,
        doi,
        pmid,
        url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
        registry: "pubmed",
        registryId: pmid,
      },
    };
  } catch {
    return { kind: "error" };
  }
}

async function searchOpenAlexWorks(
  query: string,
  mailto = DEFAULT_MAILTO
): Promise<FetchResult<CanonicalCitationRecord[]>> {
  const trimmed = query.trim().slice(0, 220);
  if (trimmed.length < 8) return { kind: "not_found", data: [] };
  try {
    const key = typeof process !== "undefined" ? process.env?.OPENALEX_API_KEY : undefined;
    const select =
      "id,doi,display_name,publication_year,authorships,primary_location,open_access,ids,abstract_inverted_index";
    const url =
      `https://api.openalex.org/works?search=${encodeURIComponent(trimmed)}&per_page=3` +
      `&select=${select}&mailto=${encodeURIComponent(mailto)}` +
      (key ? `&api_key=${encodeURIComponent(key)}` : "");
    const res = await fetchRegistryResponse(url);
    if (!res.ok) {
      await cancelResponseBody(res);
      return { kind: "error" };
    }
    const json = (await res.json()) as { results?: OpenAlexWork[] };
    const mapped = (json.results ?? [])
      .map(mapOpenAlexWork)
      .filter((r): r is CanonicalCitationRecord => Boolean(r));
    return mapped.length > 0 ? { kind: "found", data: mapped } : { kind: "not_found", data: [] };
  } catch {
    return { kind: "error" };
  }
}

async function searchCrossRefWorks(
  query: string,
  mailto = DEFAULT_MAILTO
): Promise<FetchResult<CanonicalCitationRecord[]>> {
  const trimmed = query.trim().slice(0, 240);
  if (trimmed.length < 8) return { kind: "not_found", data: [] };
  try {
    const url = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(
      trimmed
    )}&rows=3&mailto=${encodeURIComponent(mailto)}`;
    const res = await scheduleCrossRefSearchSlot(() => fetchRegistryResponse(url));
    if (!res.ok) {
      await cancelResponseBody(res);
      return { kind: "error" };
    }
    const json = (await res.json()) as { message?: { items?: CrossRefWork[] } };
    const mapped = (json.message?.items ?? [])
      .map(mapCrossRefWork)
      .filter((r): r is CanonicalCitationRecord => Boolean(r));
    return mapped.length > 0 ? { kind: "found", data: mapped } : { kind: "not_found", data: [] };
  } catch {
    return { kind: "error" };
  }
}

async function checkWebUrlReachable(url: string): Promise<boolean> {
  if (!isSafePublicHttpUrl(url)) return false;
  try {
    let res = await safeFetch(url, {
      method: "HEAD",
      timeoutMs: 5000,
      headers: { "User-Agent": DEFAULT_USER_AGENT },
    });
    const status = res.status;
    await cancelResponseBody(res);
    if (status === 405 || status === 501) {
      res = await safeFetch(url, {
        method: "GET",
        timeoutMs: 5000,
        headers: { "User-Agent": DEFAULT_USER_AGENT },
      });
      const getStatus = res.status;
      await cancelResponseBody(res);
      return getStatus >= 200 && getStatus < 300;
    }
    return status >= 200 && status < 300;
  } catch {
    return false;
  }
}

/** Score a search candidate against input title, authors, and year. */
export function scoreCandidateMatch(
  input: BibliographicAuditInput,
  candidate: CanonicalCitationRecord
): number {
  const titleScore = input.title
    ? titleSimilarity(input.title, candidate.title)
    : input.rawText
      ? titleSimilarity(input.rawText, candidate.title)
      : 0;
  if (titleScore < 0.4) return titleScore * 0.5;

  let bonus = 0;
  const inputSurnames = extractSurnames(input.authors);
  const candSurnames = new Set(extractSurnames(candidate.authors));
  if (inputSurnames.length > 0 && candSurnames.size > 0) {
    if (candSurnames.has(inputSurnames[0])) bonus += 0.12;
    else if (inputSurnames.some((s) => candSurnames.has(s))) bonus += 0.06;
  }
  if (input.year && candidate.year) {
    const diff = Math.abs(parseInt(input.year, 10) - parseInt(candidate.year, 10));
    if (diff === 0) bonus += 0.08;
    else if (diff === 1) bonus += 0.03;
  }
  return Math.min(1, titleScore + bonus);
}

/** Resolve a scholarly DOI via OpenAlex / CrossRef by title alone. */
export async function resolveScholarlyDoiByTitle(
  title: string | undefined | null,
  mailto = DEFAULT_MAILTO
): Promise<string | null> {
  if (!title || title.trim().length < 24) return null;
  const oa = await searchOpenAlexWorks(title, mailto);
  const oaHit = oa.data?.[0];
  if (oaHit && oaHit.doi && titleSimilarity(title, oaHit.title) >= 0.85) {
    return oaHit.doi;
  }
  const cr = await searchCrossRefWorks(title, mailto);
  const crHit = cr.data?.[0];
  if (crHit && crHit.doi && titleSimilarity(title, crHit.title) >= 0.85) {
    return crHit.doi;
  }
  return null;
}

/**
 * Audit a single reference against PubMed, CrossRef, OpenAlex, and (for web URLs)
 * native Exa Contents or HTTP reachability.
 */
export async function auditSingleReference(
  rawInput: BibliographicAuditInput,
  options: BibliographicAuditOptions = {}
): Promise<BibliographicAuditResult> {
  const mailto = options.mailto || DEFAULT_MAILTO;
  const parsed = rawInput.rawText ? parseReferenceString(rawInput.rawText) : {};
  const definedRawInput: Partial<BibliographicAuditInput> = {};
  for (const [k, v] of Object.entries(rawInput)) {
    if (v !== undefined) {
      (definedRawInput as Record<string, unknown>)[k] = v;
    }
  }
  const normalizedRawDoi = rawInput.doi
    ? (extractDoiFromText(rawInput.doi) ?? rawInput.doi.trim()) || undefined
    : undefined;
  const normalizedRawPmid = rawInput.pmid
    ? (extractPmidFromText(rawInput.pmid) ??
        (/^\d{1,9}$/.test(rawInput.pmid.trim()) ? rawInput.pmid.trim() : rawInput.pmid.trim())) ||
      undefined
    : undefined;

  const input: BibliographicAuditInput = {
    ...parsed,
    ...definedRawInput,
    id: rawInput.id,
    doi: normalizedRawDoi || extractDoiFromText(rawInput.url) || parsed.doi,
    pmid: normalizedRawPmid || extractPmidFromText(rawInput.url) || parsed.pmid,
    url: rawInput.url || parsed.url,
  };

  let canonical: CanonicalCitationRecord | null = null;
  let suppliedIdentifierNotFound: { field: "doi" | "pmid"; value: string } | undefined;
  let sawUpstreamError = false;
  let anyUpstreamResponded = false;

  // 1. Direct identifier lookup
  if (input.pmid) {
    const pm = await lookupPubMedByPmid(input.pmid);
    if (pm.kind === "found" && pm.data) {
      canonical = pm.data;
      anyUpstreamResponded = true;
      if (canonical.doi && !canonical.abstract) {
        const oa = await lookupOpenAlexByDoi(canonical.doi, mailto);
        if (oa.kind === "found" && oa.data) {
          canonical = {
            ...canonical,
            abstract: oa.data.abstract ?? canonical.abstract,
            oaPdfUrl: oa.data.oaPdfUrl ?? canonical.oaPdfUrl,
          };
        }
      } else if (!canonical.doi && input.doi) {
        // PubMed record lacks a DOI, but the draft supplied one — verify it exists.
        const cr = await lookupCrossRefByDoi(input.doi, mailto);
        if (cr.kind === "not_found") {
          const oa = await lookupOpenAlexByDoi(input.doi, mailto);
          if (oa.kind === "not_found") {
            suppliedIdentifierNotFound = { field: "doi", value: input.doi };
          }
        }
      }
    } else if (pm.kind === "not_found") {
      anyUpstreamResponded = true;
      suppliedIdentifierNotFound = { field: "pmid", value: input.pmid };
    } else {
      sawUpstreamError = true;
    }
  }

  if (!canonical && input.doi) {
    const cr = await lookupCrossRefByDoi(input.doi, mailto);
    if (cr.kind === "found" && cr.data) {
      canonical = cr.data;
      anyUpstreamResponded = true;
      if (!canonical.abstract) {
        const oa = await lookupOpenAlexByDoi(input.doi, mailto);
        if (oa.kind === "found" && oa.data?.abstract) {
          canonical = {
            ...canonical,
            abstract: oa.data.abstract,
            oaPdfUrl: oa.data.oaPdfUrl ?? canonical.oaPdfUrl,
          };
        }
      }
    } else {
      if (cr.kind === "not_found") anyUpstreamResponded = true;
      else sawUpstreamError = true;

      const oa = await lookupOpenAlexByDoi(input.doi, mailto);
      if (oa.kind === "found" && oa.data) {
        canonical = oa.data;
        anyUpstreamResponded = true;
      } else if (oa.kind === "not_found") {
        anyUpstreamResponded = true;
        if (cr.kind === "not_found") {
          suppliedIdentifierNotFound = { field: "doi", value: input.doi };
        }
      } else {
        sawUpstreamError = true;
      }
    }
  }

  // 2. Bibliographic search (OpenAlex + CrossRef)
  const searchQuery = [input.title, input.authors?.split(/[,;]/)[0], input.year]
    .filter(Boolean)
    .join(" ")
    .trim();

  if (!canonical && searchQuery.length >= 10) {
    const openAlexQuery =
      input.title && input.title.trim().length >= 8 ? input.title : searchQuery;
    const [oaSearch, crSearch] = await Promise.all([
      searchOpenAlexWorks(openAlexQuery, mailto),
      searchCrossRefWorks(searchQuery, mailto),
    ]);
    const candidates: CanonicalCitationRecord[] = [];
    if (oaSearch.kind !== "error") anyUpstreamResponded = true;
    else sawUpstreamError = true;
    if (crSearch.kind !== "error") anyUpstreamResponded = true;
    else sawUpstreamError = true;

    if (oaSearch.data) candidates.push(...oaSearch.data);
    if (crSearch.data) candidates.push(...crSearch.data);

    let best: CanonicalCitationRecord | null = null;
    let bestScore = 0;
    for (const candidate of candidates) {
      const score = scoreCandidateMatch(input, candidate);
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }

    const rawTitleSim = best && input.title ? titleSimilarity(input.title, best.title) : bestScore;
    if (best && bestScore >= 0.62 && rawTitleSim >= 0.56) {
      canonical = best;
    }
  }

  // 3. Authoritative scholarly match -> field-by-field audit
  if (canonical) {
    const comparison = compareMetadataToCanonical(input, canonical, {
      suppliedIdentifierNotFound,
    });
    return {
      id: input.id,
      label: input.label,
      rawText: input.rawText,
      status: comparison.status,
      matchedBy: canonical.registry,
      confidence: comparison.confidence,
      discrepancies: comparison.discrepancies,
      canonical,
      suggestedCitation: formatSuggestedCitation(canonical),
    };
  }

  // 4. Explicit non-existent DOI/PMID with no fallback match -> major inconsistency
  if (suppliedIdentifierNotFound) {
    const { field, value } = suppliedIdentifierNotFound;
    return {
      id: input.id,
      label: input.label,
      rawText: input.rawText,
      status: "major_inconsistency",
      matchedBy: null,
      confidence: 0,
      discrepancies: [
        {
          field,
          severity: "major",
          expected: "Valid registered identifier",
          found: value,
          message: `${field.toUpperCase()} ${value} does not exist and no matching publication was found in CrossRef or OpenAlex.`,
        },
      ],
      canonical: null,
    };
  }

  // 5. Non-scholarly URL fallback: prefer Exa Contents when enabled (extracts verbatim page text too!)
  if (input.url && !input.doi && !input.pmid) {
    const safeUrl = isSafePublicHttpUrl(input.url);
    const useExa = safeUrl && options.useExa !== false && isExaConfigured(options.exa);
    if (useExa) {
      const exaContents = await exaGetContents([input.url], {
        ...options.exa,
        maxCharacters: 3000,
      });
      const hit = findExaContent(exaContents, input.url);
      if (hit && (hit.text || hit.title)) {
        const yearMatch = hit.publishedDate?.match(/\b((?:19|20)\d{2})\b/);
        return {
          id: input.id,
          label: input.label,
          rawText: input.rawText,
          status: "verified",
          matchedBy: "exa",
          confidence: 0.85,
          discrepancies: [],
          canonical: {
            title: hit.title || input.title || input.url,
            authors: hit.author ? [hit.author] : input.authors ? [input.authors] : [],
            authorSummary: hit.author || input.authors || "",
            year: yearMatch?.[1] || input.year,
            url: hit.url || input.url,
            abstract: hit.text?.slice(0, 2200),
            registry: "exa",
            registryId: hit.url,
          },
        };
      }
    }

    const ok = safeUrl ? await checkWebUrlReachable(input.url) : false;
    if (ok) {
      return {
        id: input.id,
        label: input.label,
        rawText: input.rawText,
        status: "verified",
        matchedBy: "url",
        confidence: 0.7,
        discrepancies: [],
        canonical: {
          title: input.title || input.url,
          authors: input.authors ? [input.authors] : [],
          authorSummary: input.authors || "",
          year: input.year,
          url: input.url,
          registry: "url",
        },
      };
    }
    return {
      id: input.id,
      label: input.label,
      rawText: input.rawText,
      status: "major_inconsistency",
      matchedBy: null,
      confidence: 0,
      discrepancies: [
        {
          field: "existence",
          severity: "major",
          expected: "Reachable public HTTP(S) URL or Exa indexed content",
          found: input.url,
          message: safeUrl
            ? "The cited URL could not be reached and no matching paper was found in CrossRef or OpenAlex."
            : "The cited URL uses a disallowed scheme or private/local host and was not fetched.",
        },
      ],
      canonical: null,
    };
  }

  // 6. All queried upstreams responded cleanly (no partial outage), looked academic, zero match -> major inconsistency
  const looksAcademic = Boolean(
    input.title && input.title.length >= 16 && (input.authors || input.year || input.journal)
  );
  if (anyUpstreamResponded && !sawUpstreamError && looksAcademic) {
    return {
      id: input.id,
      label: input.label,
      rawText: input.rawText,
      status: "major_inconsistency",
      matchedBy: null,
      confidence: 0,
      discrepancies: [
        {
          field: "existence",
          severity: "major",
          expected: "Indexed publication in CrossRef, OpenAlex, or PubMed",
          found: input.title || input.rawText || "",
          message:
            "No matching publication found in CrossRef or OpenAlex — verify that this reference exists.",
        },
      ],
      canonical: null,
    };
  }

  // 7. Honest unverifiable fallback
  return {
    id: input.id,
    label: input.label,
    rawText: input.rawText,
    status: "unverifiable",
    matchedBy: null,
    confidence: 0,
    discrepancies: sawUpstreamError
      ? [
          {
            field: "existence",
            severity: "minor",
            expected: "Registry response",
            found: "Upstream timeout",
            message:
              "One or more registries (CrossRef/OpenAlex/PubMed) did not respond cleanly; retry to verify this reference.",
          },
        ]
      : [],
    canonical: null,
  };
}

/** Audit a batch of references with bounded concurrency. */
export async function auditBibliographicReferences(
  inputs: BibliographicAuditInput[],
  options: BibliographicAuditOptions = {}
): Promise<BibliographicAuditResult[]> {
  const rawMax = options.maxItems;
  const maxItems = Math.max(
    0,
    Math.min(
      inputs.length,
      rawMax !== undefined && Number.isFinite(rawMax) ? Math.floor(rawMax) : 30
    )
  );
  const sliced = inputs.slice(0, maxItems);
  if (sliced.length === 0) return [];
  const results = new Array<BibliographicAuditResult>(sliced.length);
  const rawConc = options.concurrency;
  const safeConc = Math.max(
    1,
    rawConc !== undefined && Number.isFinite(rawConc) ? Math.floor(rawConc) : AUDIT_CONCURRENCY
  );
  const workerCount = Math.min(safeConc, sliced.length);
  let cursor = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < sliced.length) {
        const index = cursor++;
        results[index] = await auditSingleReference(sliced[index], options);
      }
    })
  );

  return results;
}
