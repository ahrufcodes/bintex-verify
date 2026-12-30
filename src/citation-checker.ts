/**
 * Two-Tier Document & Manuscript Citation Checker
 *
 * Tier 1 — Reference Existence & Metadata Audit:
 *   Checks every bibliography entry and attached citation against PubMed, CrossRef,
 *   OpenAlex, and (for web URLs) native Exa Contents or HTTP reachability.
 *   Flags Major vs Minor discrepancies and outputs 1-click canonical repairs.
 *
 * Tier 2 — Claim Entailment Audit with Verbatim Provenance:
 *   Extracts sentences carrying inline numeric ([1], [1, 2], [1-3]) or author-year
 *   ((Vaswani et al., 2017)) citations, catches orphan markers, hydrates source text
 *   (CrossRef JATS / OpenAlex inverted index / PubMed eFetch / Exa Contents), and
 *   verifies verbatim quote provenance deterministically.
 */

import {
  auditBibliographicReferences,
  extractDoiFromText,
  extractPmidFromText,
  extractSurnames,
  parseReferenceString,
  titleSimilarity,
  type BibliographicAuditInput,
  type BibliographicAuditResult,
  type BibliographicDiscrepancy,
  type BibliographicRegistry,
  type BibliographicSeverity,
  type CanonicalCitationRecord,
} from "./bibliographic-audit.js";
import {
  exaGetContents,
  findExaContent,
  isExaConfigured,
  type ExaClientOptions,
} from "./exa.js";
import { decodeEntities, selectEvidenceExcerpt } from "./source-excerpts.js";
import type { StructuredCitation } from "./types.js";
import { DEFAULT_USER_AGENT } from "./version.js";
import { cancelResponseBody, isSafePublicHttpUrl } from "./net-safety.js";

export const MAX_AUDIT_REFERENCES = 25;
export const MAX_AUDIT_CLAIMS = 20;
const CLAIM_BATCH_SIZE = 6;
const PUBMED_EFETCH_TIMEOUT_MS = 6500;
const VALID_CLAIM_VERDICTS = new Set<ClaimAuditVerdict>([
  "supported",
  "partial",
  "unsupported",
  "inconclusive",
]);

export type ClaimAuditVerdict =
  | "supported"
  | "partial"
  | "unsupported"
  | "inconclusive";

export interface ExtractedDraftReference {
  id: string;
  number: number;
  source: "bibliography_text" | "document_citation";
  rawText: string;
  title?: string;
  authors?: string;
  year?: string;
  journal?: string;
  doi?: string;
  pmid?: string;
  url?: string;
  citationId?: string;
}

export interface ExtractedDraftClaim {
  id: string;
  sentence: string;
  citationMarkers: string[];
  citedRefIds: string[];
  orphanMarkers: string[];
}

export interface DraftReferenceAudit {
  id: string;
  number: number;
  source: "bibliography_text" | "document_citation";
  citationId?: string;
  rawText: string;
  displayTitle: string;
  status: BibliographicSeverity;
  matchedBy: BibliographicRegistry | null;
  confidence: number;
  discrepancies: BibliographicDiscrepancy[];
  canonical: CanonicalCitationRecord | null;
  suggestedCitation?: string;
}

export interface DraftClaimAudit {
  id: string;
  sentence: string;
  citationMarkers: string[];
  citedRefIds: string[];
  orphanMarkers: string[];
  verdict: ClaimAuditVerdict;
  reason: string;
  evidenceQuote?: string;
  quoteVerified?: boolean;
  evidenceSourceRefId?: string;
  evidenceSourceTitle?: string;
  evidenceSourceUrl?: string;
}

export interface CitationCheckSummary {
  referencesTotal: number;
  referencesVerified: number;
  referencesMinor: number;
  referencesMajor: number;
  referencesUnverifiable: number;
  claimsTotal: number;
  claimsSupported: number;
  claimsPartial: number;
  claimsUnsupported: number;
  claimsInconclusive: number;
  orphanCitations: number;
}

export interface CitationCheckReport {
  checkedAt: string;
  summary: CitationCheckSummary;
  references: DraftReferenceAudit[];
  claims: DraftClaimAudit[];
  truncatedReferences: boolean;
  truncatedClaims: boolean;
  judgeErrors?: string[];
}

export interface SessionExcerptHint {
  pmid?: string;
  url?: string;
  title?: string;
  excerpt?: string;
}

export interface EntailmentJudgmentInput {
  id: string;
  claim: string;
  sources: Array<{
    refId: string;
    label: string;
    title: string;
    excerpt: string;
  }>;
}

export interface EntailmentJudgmentOutput {
  id: string;
  verdict: ClaimAuditVerdict;
  reason: string;
  sourceRefId?: string;
  quote?: string;
}

export type EntailmentJudgeFn = (
  batch: EntailmentJudgmentInput[]
) => Promise<EntailmentJudgmentOutput[]>;

// ============================================================================
// Pure Draft Extraction (Bibliography + In-Text Cited Claims)
// ============================================================================

const BIB_HEADING_RE =
  /^(?:#{1,4}\s*)?(?:references|bibliography|works\s+cited|literature\s+cited)\s*:?\s*$/i;

const NEXT_SECTION_HEADING_RE =
  /^(?:#{1,4}\s+\S|(?:appendix|appendices|supplementary|acknowledg(?:e)?ments|funding|conflicts?\s+of\s+interest|author\s+contributions)\b)/i;

export function splitBodyAndBibliography(plainText: string): {
  bodyText: string;
  bibliographyText: string;
} {
  const normalized = plainText.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let bibStartLine = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (BIB_HEADING_RE.test(lines[i].trim())) {
      bibStartLine = i;
      break;
    }
  }
  if (bibStartLine === -1) {
    return { bodyText: normalized, bibliographyText: "" };
  }

  let bibEndLine = lines.length;
  for (let i = bibStartLine + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed && NEXT_SECTION_HEADING_RE.test(trimmed)) {
      bibEndLine = i;
      break;
    }
  }

  const bodyLines = [...lines.slice(0, bibStartLine), ...lines.slice(bibEndLine)];
  const bibLines = lines.slice(bibStartLine + 1, bibEndLine);
  return {
    bodyText: bodyLines.join("\n").trim(),
    bibliographyText: bibLines.join("\n").trim(),
  };
}

export function parseBibliographyEntries(bibliographyText: string): ExtractedDraftReference[] {
  if (!bibliographyText.trim()) return [];
  const rawLines = bibliographyText.split("\n");
  const entries: Array<{ explicitNum: number | null; text: string }> = [];
  let current: { explicitNum: number | null; text: string } | null = null;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }

    const numbered = trimmed.match(/^(?:\[(\d+)\]|(\d+)[.)])\s+(.+)$/);
    if (numbered) {
      if (current) entries.push(current);
      const num = parseInt(numbered[1] || numbered[2], 10);
      current = { explicitNum: Number.isFinite(num) ? num : null, text: trimmed };
      continue;
    }

    const bulleted = trimmed.match(/^[-•*]\s+(.+)$/);
    if (bulleted) {
      if (current) entries.push(current);
      current = { explicitNum: null, text: bulleted[1].trim() };
      continue;
    }

    const looksLikeNewRef =
      Boolean(current) &&
      /[.?!)]$/.test(current!.text) &&
      (/^[A-Z][a-zA-Z'’-]+,\s*[A-Z]/.test(trimmed) ||
        /^[A-Z][a-zA-Z'’-]+\s+(?:et\s+al\.|[A-Z]\.?)\s*\(?(?:19|20)\d{2}/.test(trimmed) ||
        /^[A-Z]\.\s+[A-Z][a-zA-Z'’-]+/.test(trimmed));

    if (!current) {
      current = { explicitNum: null, text: trimmed };
    } else if (looksLikeNewRef) {
      entries.push(current);
      current = { explicitNum: null, text: trimmed };
    } else {
      current.text = `${current.text} ${trimmed}`.replace(/\s+/g, " ").trim();
    }
  }
  if (current) entries.push(current);

  const out: ExtractedDraftReference[] = [];
  let nextNum = 1;
  for (const entry of entries) {
    if (entry.text.length < 12) continue;
    const number = entry.explicitNum ?? nextNum;
    nextNum = Math.max(nextNum, number) + 1;
    const parsed = parseReferenceString(entry.text);
    out.push({
      id: `bib-${number}-${out.length + 1}`,
      number,
      source: "bibliography_text",
      rawText: entry.text,
      title: parsed.title,
      authors: parsed.authors,
      year: parsed.year,
      journal: parsed.journal,
      doi: parsed.doi,
      pmid: parsed.pmid,
      url: parsed.url,
    });
  }
  return out;
}

export function extractDraftReferences(
  plainText: string,
  documentCitations: StructuredCitation[] = []
): {
  bodyText: string;
  references: ExtractedDraftReference[];
} {
  const { bodyText, bibliographyText } = splitBodyAndBibliography(plainText);
  const bibRefs = parseBibliographyEntries(bibliographyText);
  const seenNumbers = new Set(bibRefs.map((r) => r.number));
  const seenPmids = new Set(bibRefs.map((r) => r.pmid).filter(Boolean));
  const merged: ExtractedDraftReference[] = [...bibRefs];

  for (const c of documentCitations) {
    const pmid =
      extractPmidFromText(c.pmid) ??
      (/^\d{6,9}$/.test(c.pmid || "") ? c.pmid : undefined);
    const doi =
      c.doi ||
      extractDoiFromText(c.url) ||
      extractDoiFromText(c.pmid) ||
      undefined;
    if (seenNumbers.has(c.number)) continue;
    if (pmid && seenPmids.has(pmid)) continue;
    const alreadyByTitle = c.title
      ? merged.some((m) => m.title && titleSimilarity(m.title, c.title) >= 0.85)
      : false;
    if (alreadyByTitle) continue;

    seenNumbers.add(c.number);
    if (pmid) seenPmids.add(pmid);

    const rawText = [
      c.authors ? `${c.authors.replace(/\.$/, "")}.` : "",
      c.year ? `(${c.year}).` : "",
      c.title ? `${c.title.replace(/\.$/, "")}.` : "",
      c.journal ? `${c.journal.replace(/\.$/, "")}.` : "",
      doi ? `https://doi.org/${doi}` : pmid ? `PMID: ${pmid}` : c.url || "",
    ]
      .filter(Boolean)
      .join(" ")
      .trim();

    merged.push({
      id: `doc-cite-${c.number}`,
      number: c.number,
      source: "document_citation",
      citationId: c.id,
      rawText: rawText || c.title || `Reference ${c.number}`,
      title: c.title || undefined,
      authors: c.authors || undefined,
      year: c.year || undefined,
      journal: c.journal || undefined,
      doi,
      pmid,
      url: c.url || undefined,
    });
  }

  merged.sort((a, b) => a.number - b.number);
  return { bodyText, references: merged };
}

function expandNumericCitations(raw: string): number[] {
  const out: number[] = [];
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const range = part.match(/^(\d+)\s*[-–—]\s*(\d+)$/);
    if (range) {
      const start = parseInt(range[1], 10);
      const end = parseInt(range[2], 10);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 50) {
        for (let n = start; n <= end; n++) out.push(n);
      }
      continue;
    }
    const num = parseInt(part, 10);
    if (Number.isFinite(num) && num > 0 && num < 5000) out.push(num);
  }
  return Array.from(new Set(out));
}

function splitProseSentences(bodyText: string): string[] {
  // Isolate Markdown heading lines from adjacent prose so single-newline headings
  // (e.g. "## Results\nClaim text [1].") never swallow the following paragraph.
  const separated = bodyText.replace(/(^|\n)(#{1,6}\s+[^\n]+)/g, "$1\n\n$2\n\n");
  const paragraphs = separated
    .split(/\n{2,}/)
    .map((p) => p.replace(/\n+/g, " ").replace(/\s+/g, " ").trim())
    .filter((p) => p.length >= 25 && !/^#{1,6}\s/.test(p));

  const sentences: string[] = [];
  for (const para of paragraphs) {
    const safe = para.replace(
      /\b(et al|e\.g|i\.e|vs|Dr|Prof|Fig|Eq|Ref|No|Vol)\./gi,
      "$1__DOT__"
    );
    const rawParts = safe.split(/(?<=[.!?])\s+(?=[A-Z0-9"“(\[])/);
    for (const part of rawParts) {
      const restored = part.replace(/__DOT__/g, ".").trim();
      if (restored.length >= 25) sentences.push(restored);
    }
  }
  return sentences;
}

const NUMERIC_CITE_RE = /\[(\d+(?:\s*[-–—,]\s*\d+)*)\](?!\()/g;
const AUTHOR_NAME_PART =
  "(?:(?:de|del|della|der|di|du|la|le|van|von)\\s+)*\\p{Lu}[\\p{L}'’-]+";
const AUTHOR_YEAR_ENTRY = `${AUTHOR_NAME_PART}(?:\\s+(?:et\\s+al\\.?|(?:&|and)\\s+${AUTHOR_NAME_PART}))?,\\s*(?:19|20)\\d{2}[a-z]?`;
const AUTHOR_YEAR_PAREN_RE = new RegExp(
  `\\((${AUTHOR_YEAR_ENTRY}(?:\\s*;\\s*${AUTHOR_YEAR_ENTRY})*)\\)`,
  "gu"
);

export function extractCitedClaimsFromDraft(
  bodyText: string,
  references: ExtractedDraftReference[]
): ExtractedDraftClaim[] {
  const refByNumber = new Map<number, ExtractedDraftReference>();
  for (const r of references) refByNumber.set(r.number, r);

  const refSurnames = references.map((r) => ({
    ref: r,
    surnames: new Set(extractSurnames(r.authors || r.rawText)),
  }));

  const sentences = splitProseSentences(bodyText);
  const claims: ExtractedDraftClaim[] = [];

  for (const sentence of sentences) {
    const markers: string[] = [];
    const citedRefIds: string[] = [];
    const orphanMarkers: string[] = [];
    const seenRefIds = new Set<string>();

    NUMERIC_CITE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = NUMERIC_CITE_RE.exec(sentence)) !== null) {
      const marker = m[0];
      markers.push(marker);
      const nums = expandNumericCitations(m[1]);
      for (const num of nums) {
        const ref = refByNumber.get(num);
        if (ref) {
          if (!seenRefIds.has(ref.id)) {
            seenRefIds.add(ref.id);
            citedRefIds.push(ref.id);
          }
        } else {
          orphanMarkers.push(`[${num}]`);
        }
      }
    }

    AUTHOR_YEAR_PAREN_RE.lastIndex = 0;
    while ((m = AUTHOR_YEAR_PAREN_RE.exec(sentence)) !== null) {
      const marker = m[0];
      markers.push(marker);
      const innerEntries = m[1].split(";").map((s) => s.trim()).filter(Boolean);
      for (const entry of innerEntries) {
        const pair = entry.match(/^((?:(?:de|del|della|der|di|du|la|le|van|von)\s+)*\p{Lu}[\p{L}'’-]+).*?((?:19|20)\d{2})/u);
        if (!pair) continue;
        const surnameTokens = pair[1].trim().split(/\s+/);
        const surname = surnameTokens[surnameTokens.length - 1]
          .toLowerCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "");
        const year = pair[2];
        const match =
          refSurnames.find((item) => item.surnames.has(surname) && item.ref.year === year) ??
          refSurnames.find((item) => item.surnames.has(surname));
        if (match) {
          if (!seenRefIds.has(match.ref.id)) {
            seenRefIds.add(match.ref.id);
            citedRefIds.push(match.ref.id);
          }
        } else {
          orphanMarkers.push(`(${entry})`);
        }
      }
    }

    if (markers.length === 0) continue;
    claims.push({
      id: `claim-${claims.length + 1}`,
      sentence,
      citationMarkers: Array.from(new Set(markers)),
      citedRefIds,
      orphanMarkers: Array.from(new Set(orphanMarkers)),
    });
  }

  return claims;
}

// ============================================================================
// Verbatim Quote Provenance Verification (0 LLM cost)
// ============================================================================

function normalizeForSubstringMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[“”"‘’']/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function verifyVerbatimQuoteDetailed(
  quote: string | undefined | null,
  sourceText: string,
  claim: string
): { quote?: string; matchedModelQuote: boolean } {
  const cleanSource = sourceText.trim();
  if (!cleanSource) return { quote: undefined, matchedModelQuote: false };

  if (quote && quote.trim().length >= 16) {
    const cleanQuote = quote.trim().replace(/^[“"']+|[”"']+$/g, "").trim();
    const normSource = normalizeForSubstringMatch(cleanSource);
    const normQuote = normalizeForSubstringMatch(cleanQuote);
    if (normQuote.length >= 16 && normSource.includes(normQuote)) {
      return { quote: cleanQuote.slice(0, 320), matchedModelQuote: true };
    }
  }

  const excerpt = selectEvidenceExcerpt(cleanSource, claim, 280).trim();
  return {
    quote: excerpt && excerpt.length >= 16 ? excerpt : undefined,
    matchedModelQuote: false,
  };
}

export function verifyVerbatimQuote(
  quote: string | undefined | null,
  sourceText: string,
  claim: string
): string | undefined {
  return verifyVerbatimQuoteDetailed(quote, sourceText, claim).quote;
}

// ============================================================================
// PubMed Abstract Batch Fetcher
// ============================================================================

async function fetchPubMedAbstracts(pmids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = Array.from(
    new Set(pmids.map((p) => p.trim()).filter((p) => /^\d{1,9}$/.test(p)))
  ).slice(0, 20);
  if (unique.length === 0) return out;

  try {
    const idParam = unique.map((p) => encodeURIComponent(p)).join(",");
    const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${idParam}&retmode=xml`;
    const res = await fetch(url, {
      headers: { "User-Agent": DEFAULT_USER_AGENT },
      signal: AbortSignal.timeout(PUBMED_EFETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      await cancelResponseBody(res);
      return out;
    }
    const xml = await res.text();
    const articles = xml.split(/<PubmedArticle[\s>]/i).slice(1);
    for (const chunk of articles) {
      const pmidMatch = chunk.match(/<PMID[^<>]*>(\d+)<\/PMID>/i);
      if (!pmidMatch) continue;
      const abstractParts = Array.from(
        chunk.matchAll(/<AbstractText[^<>]*>([\s\S]*?)<\/AbstractText>/gi)
      )
        .map((m) =>
          decodeEntities(m[1].replace(/<[^<>]+>/g, " "))
            .replace(/\s+/g, " ")
            .trim()
        )
        .filter(Boolean);
      if (abstractParts.length > 0) {
        out.set(pmidMatch[1], abstractParts.join(" ").slice(0, 2200));
      }
    }
  } catch {
    // Graceful degradation
  }
  return out;
}

function findSessionExcerpt(
  ref: ExtractedDraftReference,
  canonical: CanonicalCitationRecord | null,
  hints: SessionExcerptHint[]
): string | undefined {
  if (hints.length === 0) return undefined;
  const pmid = ref.pmid || canonical?.pmid;
  const url = (ref.url || canonical?.url || "").toLowerCase();
  const title = ref.title || canonical?.title;

  for (const hint of hints) {
    if (!hint.excerpt || hint.excerpt.trim().length < 40) continue;
    if (pmid && hint.pmid && hint.pmid === pmid) return hint.excerpt.trim().slice(0, 2200);
    if (url && hint.url && hint.url.toLowerCase() === url) return hint.excerpt.trim().slice(0, 2200);
    if (title && hint.title && titleSimilarity(title, hint.title) >= 0.85) {
      return hint.excerpt.trim().slice(0, 2200);
    }
  }
  return undefined;
}

// ============================================================================
// Main Orchestrator: Tier 1 + Tier 2
// ============================================================================

export interface CitationCheckParams {
  text: string;
  citations?: StructuredCitation[];
  sessionExcerpts?: SessionExcerptHint[];
  checkClaims?: boolean;
  judgeBatch?: EntailmentJudgeFn;
  /** When true, downgrade LLM `supported` verdicts to `inconclusive` if the judge's quote is not found verbatim in the source excerpt. */
  strictQuotes?: boolean;
  maxReferences?: number;
  maxClaims?: number;
  concurrency?: number;
  /** Enable Exa Contents hydration for web sources & abstracts (auto-enabled when apiKey or EXA_API_KEY is set). */
  useExa?: boolean;
  exa?: ExaClientOptions;
}

export async function runCitationCheck(
  params: CitationCheckParams
): Promise<CitationCheckReport> {
  const maxRefs =
    params.maxReferences !== undefined && Number.isFinite(params.maxReferences)
      ? Math.max(0, Math.floor(params.maxReferences))
      : MAX_AUDIT_REFERENCES;
  const maxClaims =
    params.maxClaims !== undefined && Number.isFinite(params.maxClaims)
      ? Math.max(0, Math.floor(params.maxClaims))
      : MAX_AUDIT_CLAIMS;

  const { bodyText, references: extractedRefs } = extractDraftReferences(
    params.text || "",
    params.citations ?? []
  );
  const truncatedReferences = extractedRefs.length > maxRefs;
  const refsToAudit = extractedRefs.slice(0, maxRefs);

  // Tier 1: Authoritative Reference Existence & Metadata Audit
  const auditInputs: BibliographicAuditInput[] = refsToAudit.map((r) => ({
    id: r.id,
    label: `[${r.number}]`,
    rawText: r.rawText,
    title: r.title,
    authors: r.authors,
    year: r.year,
    journal: r.journal,
    doi: r.doi,
    pmid: r.pmid,
    url: r.url,
  }));

  const tier1Raw: BibliographicAuditResult[] =
    auditInputs.length > 0
      ? await auditBibliographicReferences(auditInputs, {
          maxItems: maxRefs,
          concurrency: params.concurrency ?? 3,
          useExa: params.useExa,
          exa: params.exa,
        })
      : [];

  const tier1ById = new Map<string, BibliographicAuditResult>();
  for (const item of tier1Raw) tier1ById.set(item.id, item);

  const auditedReferences: DraftReferenceAudit[] = refsToAudit.map((ref) => {
    const res = tier1ById.get(ref.id);
    return {
      id: ref.id,
      number: ref.number,
      source: ref.source,
      citationId: ref.citationId,
      rawText: ref.rawText,
      displayTitle: res?.canonical?.title || ref.title || ref.rawText.slice(0, 120),
      status: res?.status ?? "unverifiable",
      matchedBy: res?.matchedBy ?? null,
      confidence: res?.confidence ?? 0,
      discrepancies: res?.discrepancies ?? [],
      canonical: res?.canonical ?? null,
      suggestedCitation: res?.suggestedCitation,
    };
  });

  const auditedById = new Map<string, DraftReferenceAudit>();
  for (const r of auditedReferences) auditedById.set(r.id, r);

  // Match inline citations against ALL extracted bibliography entries so references
  // beyond `maxReferences` are never falsely flagged as orphan citations.
  const extractedClaims = extractCitedClaimsFromDraft(bodyText, extractedRefs);
  const truncatedClaims = extractedClaims.length > maxClaims;
  const claimsToAudit = extractedClaims.slice(0, maxClaims);

  // Tier 2: Claim Entailment & Verbatim Quote Provenance
  const auditedClaims: DraftClaimAudit[] = [];
  const judgeErrors: string[] = [];

  if (params.checkClaims !== false && claimsToAudit.length > 0) {
    const excerptByRefId = new Map<string, string>();
    const pmidsNeedingAbstract: Array<{ refId: string; pmid: string }> = [];
    const urlsNeedingExaContent: Array<{ refId: string; url: string }> = [];

    for (const ref of refsToAudit) {
      const audited = auditedById.get(ref.id);
      const fromCanonical = audited?.canonical?.abstract;
      const fromSession = findSessionExcerpt(
        ref,
        audited?.canonical ?? null,
        params.sessionExcerpts ?? []
      );
      const best =
        (fromCanonical && fromCanonical.length >= 60 ? fromCanonical : undefined) || fromSession;
      if (best) {
        excerptByRefId.set(ref.id, best);
      } else {
        const isConfirmedUnfound =
          audited?.status === "major_inconsistency" && !audited?.canonical;
        if (isConfirmedUnfound) continue;
        const pmid = audited?.canonical?.pmid || ref.pmid;
        if (pmid) {
          pmidsNeedingAbstract.push({ refId: ref.id, pmid });
        } else {
          const candidateUrl =
            audited?.canonical?.oaPdfUrl || audited?.canonical?.url || ref.url;
          if (candidateUrl && isSafePublicHttpUrl(candidateUrl)) {
            urlsNeedingExaContent.push({ refId: ref.id, url: candidateUrl });
          }
        }
      }
    }

    const useExa = params.useExa !== false && isExaConfigured(params.exa);
    const [pmAbstracts, exaContents] = await Promise.all([
      pmidsNeedingAbstract.length > 0
        ? fetchPubMedAbstracts(pmidsNeedingAbstract.map((p) => p.pmid))
        : Promise.resolve(new Map<string, string>()),
      useExa && urlsNeedingExaContent.length > 0
        ? exaGetContents(
            urlsNeedingExaContent.map((u) => u.url),
            { ...params.exa, maxCharacters: 3000 }
          )
        : Promise.resolve(new Map()),
    ]);

    for (const item of pmidsNeedingAbstract) {
      const text = pmAbstracts.get(item.pmid);
      if (text) {
        excerptByRefId.set(item.refId, text);
        const refAudit = auditedById.get(item.refId);
        if (refAudit?.canonical && !refAudit.canonical.abstract) {
          refAudit.canonical.abstract = text;
        }
      }
    }
    for (const item of urlsNeedingExaContent) {
      if (excerptByRefId.has(item.refId)) continue;
      const hit = findExaContent(exaContents, item.url);
      if (hit?.text && hit.text.length >= 60) {
        const snippet = hit.text.slice(0, 2200);
        excerptByRefId.set(item.refId, snippet);
        const refAudit = auditedById.get(item.refId);
        if (refAudit?.canonical && !refAudit.canonical.abstract) {
          refAudit.canonical.abstract = snippet;
        }
      }
    }

    const judgeInputs: EntailmentJudgmentInput[] = [];
    const preJudged = new Map<string, DraftClaimAudit>();

    for (const claim of claimsToAudit) {
      if (claim.orphanMarkers.length > 0 && claim.citedRefIds.length === 0) {
        preJudged.set(claim.id, {
          ...claim,
          verdict: "unsupported",
          reason: `Cites ${claim.orphanMarkers.join(", ")}, which is missing from your references list.`,
        });
        continue;
      }

      const citedAudits = claim.citedRefIds
        .map((id) => auditedById.get(id))
        .filter((r): r is DraftReferenceAudit => Boolean(r));

      if (citedAudits.length === 0 && claim.citedRefIds.length > 0) {
        preJudged.set(claim.id, {
          ...claim,
          verdict: "inconclusive",
          reason:
            "Cited reference exists in the bibliography but was outside the maxReferences audit cap; increase maxReferences to verify this claim.",
        });
        continue;
      }

      const allMajorBroken =
        citedAudits.length > 0 &&
        citedAudits.every((r) => r.status === "major_inconsistency" && !r.canonical);

      if (allMajorBroken) {
        preJudged.set(claim.id, {
          ...claim,
          verdict: "unsupported",
          reason:
            "Cited reference could not be found in CrossRef, OpenAlex, or PubMed — verify the reference first.",
        });
        continue;
      }

      const sourcesWithText = citedAudits
        .map((r) => ({
          refId: r.id,
          label: `[${r.number}]`,
          title: r.canonical?.title || r.displayTitle,
          excerpt: excerptByRefId.get(r.id) || "",
        }))
        .filter((s) => s.excerpt.length >= 40);

      if (sourcesWithText.length === 0) {
        const primary = citedAudits[0];
        preJudged.set(claim.id, {
          ...claim,
          verdict: "inconclusive",
          reason:
            "Abstract or full text for the cited source is not openly accessible — set EXA_API_KEY for web extraction or inspect the original source directly.",
          evidenceSourceRefId: primary?.id,
          evidenceSourceTitle: primary?.displayTitle,
          evidenceSourceUrl: primary?.canonical?.url || primary?.canonical?.oaPdfUrl,
        });
        continue;
      }

      if (!params.judgeBatch) {
        const top = sourcesWithText[0];
        const refAudit = auditedById.get(top.refId);
        preJudged.set(claim.id, {
          ...claim,
          verdict: "inconclusive",
          reason: "Source text retrieved; inspect the verbatim excerpt below (or pass a judgeBatch / LLM_API_KEY for entailment scoring).",
          evidenceQuote: verifyVerbatimQuote(undefined, top.excerpt, claim.sentence),
          evidenceSourceRefId: top.refId,
          evidenceSourceTitle: top.title,
          evidenceSourceUrl: refAudit?.canonical?.url || refAudit?.canonical?.oaPdfUrl,
        });
        continue;
      }

      judgeInputs.push({
        id: claim.id,
        claim: claim.sentence,
        sources: sourcesWithText,
      });
    }

    const judgedById = new Map<string, EntailmentJudgmentOutput>();
    if (judgeInputs.length > 0 && params.judgeBatch) {
      const batches: EntailmentJudgmentInput[][] = [];
      for (let i = 0; i < judgeInputs.length; i += CLAIM_BATCH_SIZE) {
        batches.push(judgeInputs.slice(i, i + CLAIM_BATCH_SIZE));
      }
      const concurrency = Math.min(2, batches.length);
      let cursor = 0;
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (cursor < batches.length) {
            const batch = batches[cursor++];
            try {
              const outputs = await params.judgeBatch!(batch);
              for (const out of outputs) judgedById.set(out.id, out);
            } catch (err) {
              const message =
                err instanceof Error ? err.message : String(err || "Unknown judge error");
              judgeErrors.push(message);
            }
          }
        })
      );
    }

    const inputById = new Map(judgeInputs.map((j) => [j.id, j]));
    for (const claim of claimsToAudit) {
      const fixed = preJudged.get(claim.id);
      if (fixed) {
        auditedClaims.push(fixed);
        continue;
      }
      const input = inputById.get(claim.id);
      const judged = judgedById.get(claim.id);
      const chosenSource =
        input?.sources.find((s) => s.refId === judged?.sourceRefId) ?? input?.sources[0];
      const refAudit = chosenSource ? auditedById.get(chosenSource.refId) : undefined;

      if (!judged) {
        auditedClaims.push({
          ...claim,
          verdict: "inconclusive",
          reason:
            "Could not complete automated entailment check — review the source excerpt directly.",
          evidenceQuote: chosenSource
            ? verifyVerbatimQuote(undefined, chosenSource.excerpt, claim.sentence)
            : undefined,
          evidenceSourceRefId: chosenSource?.refId,
          evidenceSourceTitle: chosenSource?.title,
          evidenceSourceUrl: refAudit?.canonical?.url || refAudit?.canonical?.oaPdfUrl,
        });
        continue;
      }

      const quoteCheck = chosenSource
        ? verifyVerbatimQuoteDetailed(judged.quote, chosenSource.excerpt, claim.sentence)
        : { quote: undefined, matchedModelQuote: false };

      let verdict: ClaimAuditVerdict = VALID_CLAIM_VERDICTS.has(judged.verdict)
        ? judged.verdict
        : "inconclusive";
      const baseReason =
        typeof judged.reason === "string" && judged.reason.trim()
          ? judged.reason.trim()
          : "Automated entailment check completed.";

      let quoteNote = "";
      if (params.strictQuotes && verdict === "supported" && !quoteCheck.matchedModelQuote) {
        verdict = "inconclusive";
        quoteNote =
          " (Downgraded to inconclusive: model quote did not appear verbatim in the source excerpt.)";
      }

      const orphanSuffix =
        claim.orphanMarkers.length > 0
          ? ` (Also cites ${claim.orphanMarkers.join(", ")}, which is missing from your references.)`
          : "";

      auditedClaims.push({
        ...claim,
        verdict,
        reason: `${baseReason}${quoteNote}${orphanSuffix}`.trim(),
        evidenceQuote: quoteCheck.quote,
        quoteVerified: quoteCheck.matchedModelQuote,
        evidenceSourceRefId: chosenSource?.refId,
        evidenceSourceTitle: chosenSource?.title,
        evidenceSourceUrl: refAudit?.canonical?.url || refAudit?.canonical?.oaPdfUrl,
      });
    }
  }

  const summary: CitationCheckSummary = {
    referencesTotal: auditedReferences.length,
    referencesVerified: auditedReferences.filter((r) => r.status === "verified").length,
    referencesMinor: auditedReferences.filter((r) => r.status === "minor_inconsistency").length,
    referencesMajor: auditedReferences.filter((r) => r.status === "major_inconsistency").length,
    referencesUnverifiable: auditedReferences.filter((r) => r.status === "unverifiable").length,
    claimsTotal: auditedClaims.length,
    claimsSupported: auditedClaims.filter((c) => c.verdict === "supported").length,
    claimsPartial: auditedClaims.filter((c) => c.verdict === "partial").length,
    claimsUnsupported: auditedClaims.filter((c) => c.verdict === "unsupported").length,
    claimsInconclusive: auditedClaims.filter((c) => c.verdict === "inconclusive").length,
    orphanCitations: auditedClaims.reduce((sum, c) => sum + c.orphanMarkers.length, 0),
  };

  return {
    checkedAt: new Date().toISOString(),
    summary,
    references: auditedReferences,
    claims: auditedClaims,
    truncatedReferences,
    truncatedClaims,
    ...(judgeErrors.length > 0 ? { judgeErrors } : {}),
  };
}

/** Alias preserving compatibility with BINTEX Write naming. */
export const runWriteCitationCheck = runCitationCheck;
