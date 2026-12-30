/**
 * Deterministic-First Paper Integrity Dossier
 *
 * Accepts a DOI, arXiv ID/URL, PMID/PubMed URL, OpenAlex Work ID, or raw paper
 * text and runs five orthogonal, verifiable integrity layers:
 *   1. Paper retraction, correction & expression-of-concern status (OpenAlex + CrossRef)
 *   2. Reference-graph audit: retracted-citation contamination & concentration stats
 *   3. Venue / journal health context (OpenAlex retraction rate & volume spikes)
 *   4. Post-publication scrutiny via Exa Search (PubPeer, Retraction Watch, For Better Science)
 *   5. Deterministic statistical forensics (Statcheck p-values) & verbatim text fingerprints
 *
 * Designed to audit verifiable facts, never to emit black-box "fraud scores".
 */

import {
  extractArxivIdFromText,
  extractDoiFromText,
  extractPmidFromText,
  formatAuthorSummary,
  titleSimilarity,
} from "./bibliographic-audit.js";
import {
  exaGetContents,
  exaSearch,
  findExaContent,
  isExaConfigured,
  type ExaClientOptions,
} from "./exa.js";
import {
  scanIntegrityFingerprints,
  type IntegrityFingerprintHit,
} from "./integrity-fingerprints.js";
import {
  auditJournal,
  INTEGRITY_DISCLAIMER,
  type IntegritySeverity,
  type JournalAuditResult,
} from "./journal-audit.js";
import { abstractFromInvertedIndex, decodeEntities } from "./source-excerpts.js";
import {
  auditStatisticalReporting,
  type StatisticalCheckResult,
} from "./statistical-forensics.js";
import { DEFAULT_USER_AGENT } from "./version.js";

export type PaperOverallAttention =
  | "retracted"
  | "high_attention"
  | "review_recommended"
  | "clear"
  | "not_found";

export interface PaperIntegritySignal {
  code: string;
  severity: IntegritySeverity;
  category:
    | "retraction"
    | "reference_contamination"
    | "citation_pattern"
    | "journal_context"
    | "post_publication_scrutiny"
    | "statistical_consistency"
    | "text_fingerprint";
  summary: string;
  evidence: string;
  receiptUrl?: string;
}

export interface RetractedReferenceHit {
  openAlexId: string;
  title: string;
  year?: number;
  doi?: string;
  url?: string;
}

export interface PostPublicationNotice {
  source: "pubpeer" | "retraction_watch" | "for_better_science" | "other";
  title: string;
  url: string;
  publishedDate?: string;
  excerpt?: string;
}

export type InspectedTextSource =
  | "full_text"
  | "exa_oa"
  | "exa_landing"
  | "abstract_only"
  | "raw_query"
  | "title_only"
  | "none";

export interface PaperIntegrityDossier {
  query: string;
  checkedAt: string;
  overallAttention: PaperOverallAttention;
  paper: {
    title: string;
    authors: string[];
    authorSummary: string;
    year?: number;
    journal?: string;
    journalSourceId?: string;
    doi?: string;
    pmid?: string;
    arxivId?: string;
    openAlexId?: string;
    url?: string;
    oaUrl?: string;
    citedByCount?: number;
    isRetracted: boolean;
    crossrefNotices: Array<{ type: string; label?: string; doi?: string }>;
    /** Outgoing CrossRef `update-to` links when this work is itself a notice/update to another DOI. */
    crossrefUpdateTo?: Array<{ type: string; label?: string; doi?: string }>;
  } | null;
  referenceAudit: {
    totalReferencedWorks: number;
    auditedCount: number;
    retractedReferences: RetractedReferenceHit[];
    authorSelfCitationCount: number;
    authorSelfCitationRatio: number | null;
    sameVenueCitationCount: number;
    sameVenueCitationRatio: number | null;
    status?: "checked" | "truncated" | "unavailable" | "skipped";
  };
  journalContext: JournalAuditResult | null;
  postPublicationScrutiny: {
    provider: "exa" | "disabled";
    status?: "checked" | "error" | "disabled" | "skipped";
    notices: PostPublicationNotice[];
  };
  statisticalChecks: {
    totalParsed: number;
    consistent: number;
    inconsistent: number;
    decisionInconsistent: number;
    checks: StatisticalCheckResult[];
  };
  textFingerprints: {
    textCharsInspected: number;
    textSource?: InspectedTextSource;
    textTruncated?: boolean;
    torturedPhrases: IntegrityFingerprintHit[];
    llmArtifacts: IntegrityFingerprintHit[];
  };
  coverage?: {
    textSource: InspectedTextSource;
    textTruncated: boolean;
    referencesStatus: "checked" | "truncated" | "unavailable" | "skipped";
    journalStatus: "checked" | "skipped_non_journal" | "unavailable" | "skipped";
    scrutinyStatus: "checked" | "error" | "disabled" | "skipped";
  };
  signals: PaperIntegritySignal[];
  disclaimer: string;
}

export interface PaperIntegrityOptions {
  /** Optional full text (Markdown, LaTeX, or extracted PDF text) to inspect alongside metadata/abstract. */
  fullText?: string;
  /** Max referenced works to batch-check via OpenAlex (default: 50, up to 200 in batches of 50). */
  maxReferences?: number;
  /** Enable Exa Search for PubPeer/Retraction Watch + Exa Contents OA hydration (auto when EXA_API_KEY is set). */
  useExa?: boolean;
  exa?: ExaClientOptions;
  mailto?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_MAILTO = "support@bintex.life";
const DEFAULT_TIMEOUT_MS = 8500;
const EXA_FULLTEXT_MAX_CHARS = 12_000;
const OPENALEX_BATCH_SIZE = 50;
const MAX_AUDIT_REFERENCES = 200;

const SCRUTINY_STOP_WORDS = new Set([
  "with", "from", "that", "this", "into", "over", "under", "between", "through",
  "during", "about", "after", "before", "study", "studies", "using", "used",
  "based", "analysis", "effect", "effects", "model", "models", "review",
  "method", "methods", "results", "data", "system", "systems", "human",
  "patients", "cells", "clinical", "paper", "article", "research", "journal",
  "need", "more", "most", "some", "than", "then", "them", "they", "their",
  "what", "when", "where", "which", "while", "were", "been", "have", "also",
  "only", "very", "just", "such", "does", "each", "towards", "toward",
]);

interface OpenAlexWorkDetail {
  id?: string;
  doi?: string;
  display_name?: string;
  publication_year?: number;
  is_retracted?: boolean;
  cited_by_count?: number;
  authorships?: Array<{ author?: { id?: string; display_name?: string } }>;
  primary_location?: {
    landing_page_url?: string;
    pdf_url?: string;
    source?: { id?: string; display_name?: string; type?: string };
  };
  open_access?: { oa_url?: string };
  ids?: { pmid?: string; doi?: string };
  abstract_inverted_index?: Record<string, number[]> | null;
  referenced_works?: string[];
}

interface CrossRefWorkDetail {
  DOI?: string;
  title?: string[];
  author?: Array<{ given?: string; family?: string; name?: string }>;
  "container-title"?: string[];
  issued?: { "date-parts"?: number[][] };
  abstract?: string;
  "update-to"?: Array<{ type?: string; label?: string; DOI?: string }>;
  "updated-by"?: Array<{ type?: string; label?: string; DOI?: string }>;
  relation?: Record<string, Array<{ id?: string; "id-type"?: string }>>;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripJats(raw: string | undefined): string {
  if (!raw) return "";
  const withoutTags = raw
    .replace(/<jats:title\b[^<>]*>[\s\S]*?<\/jats:title>/gi, " ")
    .replace(/<[^<>]+>/g, " ");
  return decodeEntities(withoutTags).replace(/\s+/g, " ").trim();
}

function extractOpenAlexWorkId(input: string): string | null {
  const m = input.trim().match(/(?:(?:api\.)?openalex\.org\/(?:works\/)?|^)(W\d{5,})\/?$/i);
  return m ? m[1].toUpperCase() : null;
}

function extractBareOrExplicitArxivId(input: string): string | null {
  const explicit = extractArxivIdFromText(input);
  if (explicit) return explicit;
  const trimmed = input.trim();
  const modernBare = trimmed.match(/^(\d{4}\.\d{4,5})(?:v\d+)?$/i);
  if (modernBare) return modernBare[1];
  const classicBare = trimmed.match(/^([a-z-]{2,15}(?:\.[a-z-]{2,10})?\/\d{7})(?:v\d+)?$/i);
  if (classicBare) return classicBare[1];
  return null;
}

function isLikelyLocalFilename(input: string): boolean {
  return /^[^/\s]+\.(?:txt|md|markdown|tex|pdf|rtf|docx)$/i.test(input.trim());
}

function isLikelyRawProse(input: string): boolean {
  if (!input) return false;
  if (input.includes("\n") || input.length > 260) return true;
  if (!/^https?:\/\//i.test(input) && input.split(/[.!?]\s+/).length >= 3) return true;
  return false;
}

const RETRACTION_TITLE_PREFIX_RE =
  /^(?:\[?\s*retracted(?:\s+article|\s+paper)?\s*\]?|\[?\s*withdrawn(?:\s+article|\s+paper)?\s*\]?)\s*[:—–-]/i;

function extractCrossrefNotices(
  work: CrossRefWorkDetail | null,
  openAlexTitle?: string
): {
  incoming: Array<{ type: string; label?: string; doi?: string }>;
  outgoingUpdateTo: Array<{ type: string; label?: string; doi?: string }>;
} {
  const incoming: Array<{ type: string; label?: string; doi?: string }> = [];
  const outgoingUpdateTo: Array<{ type: string; label?: string; doi?: string }> = [];

  if (work) {
    // Only `updated-by` represents notices acting ON this work
    for (const u of work["updated-by"] ?? []) {
      if (u.type) incoming.push({ type: u.type.toLowerCase(), label: u.label, doi: u.DOI });
    }
    const incomingDois = new Set(
      incoming.map((n) => n.doi?.toLowerCase()).filter((d): d is string => Boolean(d))
    );
    // `update-to` means THIS record is itself a notice/update/replacement pointing to another DOI;
    // ignore reciprocal entries whose DOI already appears in `updated-by` (e.g. Elsevier retraction metadata).
    for (const u of work["update-to"] ?? []) {
      if (!u.type) continue;
      if (u.DOI && incomingDois.has(u.DOI.toLowerCase())) continue;
      outgoingUpdateTo.push({ type: u.type.toLowerCase(), label: u.label, doi: u.DOI });
    }

    const rel = work.relation ?? {};
    for (const relKey of [
      "is-retracted-by",
      "has-expression-of-concern",
      "is-corrected-by",
      "is-updated-by",
      "is-replaced-by",
    ]) {
      const entries = rel[relKey];
      if (!Array.isArray(entries) || entries.length === 0) continue;
      for (const e of entries) {
        incoming.push({ type: relKey, doi: e.id });
      }
    }
  }

  const crTitle = work?.title?.[0]?.trim() ?? "";
  const oaTitle = openAlexTitle?.trim() ?? "";
  const hasRetractionNotice = incoming.some((n) => /retract|withdraw|remov/i.test(n.type));
  if (!hasRetractionNotice) {
    if (RETRACTION_TITLE_PREFIX_RE.test(crTitle)) {
      incoming.push({
        type: "retraction-title-prefix",
        label: "CrossRef title carries RETRACTED/WITHDRAWN prefix",
      });
    } else if (RETRACTION_TITLE_PREFIX_RE.test(oaTitle)) {
      incoming.push({
        type: "retraction-title-prefix",
        label: "OpenAlex title carries RETRACTED/WITHDRAWN prefix",
      });
    }
  }

  return { incoming, outgoingUpdateTo };
}

function classifyScrutinySource(url: string): PostPublicationNotice["source"] {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "pubpeer.com" || host.endsWith(".pubpeer.com")) return "pubpeer";
    if (host === "retractionwatch.com" || host.endsWith(".retractionwatch.com")) {
      return "retraction_watch";
    }
    if (host === "forbetterscience.com" || host.endsWith(".forbetterscience.com")) {
      return "for_better_science";
    }
    return "other";
  } catch {
    return "other";
  }
}

function normalizeOpenAlexAuthorId(id: string | undefined): string | null {
  if (!id) return null;
  const clean = id.trim().replace(/^https?:\/\/(?:api\.)?openalex\.org\/(?:authors\/)?/i, "");
  return /^A\d+$/i.test(clean) ? clean.toUpperCase() : null;
}

function normalizeFullAuthorName(name: string | undefined): string | null {
  if (!name) return null;
  const clean = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Require at least two tokens so a bare single surname never triggers false collisions
  const parts = clean.split(" ").filter((p) => p.length >= 2);
  return parts.length >= 2 ? parts.join(" ") : null;
}

function extractDistinctSurnamesForScrutiny(authors: string[]): string[] {
  const out = new Set<string>();
  for (const raw of authors) {
    const clean = raw
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z\s-]/g, " ")
      .trim();
    const parts = clean.split(/\s+/).filter(Boolean);
    const last = parts[parts.length - 1];
    if (last && last.length >= 4) out.add(last);
  }
  return Array.from(out);
}

function statSignature(s: StatisticalCheckResult): string {
  return `${s.testType}|${s.statistic}|${s.df1 ?? ""}|${s.df2 ?? ""}|${s.reportedOperator}|${s.reportedP}`;
}

function normalizeForContainment(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Audit a scientific paper by DOI, arXiv ID/URL, PMID, OpenAlex ID, title, or
 * raw text and return a deterministic-first Paper Integrity Dossier.
 */
export async function auditPaperIntegrity(
  query: string,
  options: PaperIntegrityOptions = {}
): Promise<PaperIntegrityDossier> {
  const cleanQuery = query.trim();
  const checkedAt = new Date().toISOString();
  const mailto = options.mailto || DEFAULT_MAILTO;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchFn ?? fetch;
  const key = typeof process !== "undefined" ? process.env?.OPENALEX_API_KEY : undefined;
  const authParams = `mailto=${encodeURIComponent(mailto)}${
    key ? `&api_key=${encodeURIComponent(key)}` : ""
  }`;
  const headers = { "User-Agent": DEFAULT_USER_AGENT, Accept: "application/json" };

  const hasFullText = Boolean(options.fullText && options.fullText.trim().length > 0);
  const rawProseQuery = isLikelyRawProse(cleanQuery);
  const localOnlyMode =
    hasFullText && (!cleanQuery || isLikelyLocalFilename(cleanQuery) || rawProseQuery);

  // Never extract a cited DOI/PMID/arXiv from inside multi-sentence raw prose
  const arxivId =
    localOnlyMode || rawProseQuery
      ? undefined
      : (extractBareOrExplicitArxivId(cleanQuery) ?? undefined);
  const doi =
    localOnlyMode || rawProseQuery
      ? undefined
      : (extractDoiFromText(cleanQuery) ?? (arxivId ? `10.48550/arXiv.${arxivId}` : undefined));
  const pmid =
    localOnlyMode || rawProseQuery ? undefined : (extractPmidFromText(cleanQuery) ?? undefined);
  const oaWorkId =
    localOnlyMode || rawProseQuery ? undefined : (extractOpenAlexWorkId(cleanQuery) ?? undefined);
  const hasExplicitId = Boolean(arxivId || doi || pmid || oaWorkId);

  const oaSelect =
    "id,doi,display_name,publication_year,is_retracted,cited_by_count,authorships,primary_location,open_access,ids,abstract_inverted_index,referenced_works";

  // 1. Fetch authoritative OpenAlex + CrossRef records in parallel (skipped for local/raw-prose submissions)
  const fetchOpenAlexWork = async (): Promise<OpenAlexWorkDetail | null> => {
    if (localOnlyMode || rawProseQuery) return null;
    try {
      let url: string | null = null;
      if (oaWorkId) {
        url = `https://api.openalex.org/works/${oaWorkId}?select=${oaSelect}&${authParams}`;
      } else if (doi) {
        url = `https://api.openalex.org/works/doi:${encodeURIComponent(doi)}?select=${oaSelect}&${authParams}`;
      } else if (pmid) {
        url = `https://api.openalex.org/works/pmid:${encodeURIComponent(pmid)}?select=${oaSelect}&${authParams}`;
      } else if (cleanQuery.length >= 12) {
        const res = await fetchImpl(
          `https://api.openalex.org/works?search=${encodeURIComponent(cleanQuery.slice(0, 220))}&per_page=5&select=${oaSelect}&${authParams}`,
          { headers, signal: AbortSignal.timeout(timeoutMs) }
        );
        if (!res.ok) return null;
        const json = (await res.json()) as { results?: OpenAlexWorkDetail[] };
        const candidates = json.results ?? [];
        let best: OpenAlexWorkDetail | null = null;
        let bestSim = 0;
        for (const c of candidates) {
          const sim = titleSimilarity(cleanQuery, c.display_name);
          if (sim > bestSim) {
            bestSim = sim;
            best = c;
          }
        }
        return bestSim >= 0.85 ? best : null;
      }
      if (!url) return null;
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null;
      return (await res.json()) as OpenAlexWorkDetail;
    } catch {
      return null;
    }
  };

  const isArxivDataciteDoi = (d: string | undefined): boolean =>
    Boolean(d && /^10\.48550\/arxiv\./i.test(d));

  const fetchCrossRefWork = async (
    targetDoi: string | undefined
  ): Promise<CrossRefWorkDetail | null> => {
    if (!targetDoi || isArxivDataciteDoi(targetDoi)) return null;
    try {
      const res = await fetchImpl(
        `https://api.crossref.org/works/${encodeURIComponent(targetDoi)}?mailto=${encodeURIComponent(mailto)}`,
        { headers, signal: AbortSignal.timeout(timeoutMs) }
      );
      if (!res.ok) return null;
      const json = (await res.json()) as { message?: CrossRefWorkDetail };
      return json.message ?? null;
    } catch {
      return null;
    }
  };

  const [oaWork, initialCrWork] = await Promise.all([
    fetchOpenAlexWork(),
    fetchCrossRefWork(doi),
  ]);

  const resolvedDoi =
    extractDoiFromText(oaWork?.doi || oaWork?.ids?.doi) ||
    initialCrWork?.DOI ||
    doi;

  // Case-insensitive DOI compare avoids duplicate CrossRef fetch on uppercase/lowercase drift
  const crWork =
    initialCrWork ??
    (resolvedDoi && (!doi || resolvedDoi.toLowerCase() !== doi.toLowerCase())
      ? await fetchCrossRefWork(resolvedDoi)
      : null);

  // Determine whether raw query itself is inspectable prose when no registry record matched
  const queryHasDirectProseSignals =
    !oaWork &&
    !crWork &&
    !hasExplicitId &&
    !hasFullText &&
    cleanQuery.length >= 10 &&
    (rawProseQuery ||
      auditStatisticalReporting(cleanQuery).length > 0 ||
      scanIntegrityFingerprints(cleanQuery).length > 0);

  if (!oaWork && !crWork && !hasFullText && !queryHasDirectProseSignals) {
    return {
      query: cleanQuery,
      checkedAt,
      overallAttention: "not_found",
      paper: null,
      referenceAudit: {
        totalReferencedWorks: 0,
        auditedCount: 0,
        retractedReferences: [],
        authorSelfCitationCount: 0,
        authorSelfCitationRatio: null,
        sameVenueCitationCount: 0,
        sameVenueCitationRatio: null,
        status: "skipped",
      },
      journalContext: null,
      postPublicationScrutiny: { provider: "disabled", status: "skipped", notices: [] },
      statisticalChecks: {
        totalParsed: 0,
        consistent: 0,
        inconsistent: 0,
        decisionInconsistent: 0,
        checks: [],
      },
      textFingerprints: {
        textCharsInspected: 0,
        textSource: "none",
        textTruncated: false,
        torturedPhrases: [],
        llmArtifacts: [],
      },
      coverage: {
        textSource: "none",
        textTruncated: false,
        referencesStatus: "skipped",
        journalStatus: "skipped",
        scrutinyStatus: "skipped",
      },
      signals: [],
      disclaimer: INTEGRITY_DISCLAIMER,
    };
  }

  const resolvedRegistryWork = Boolean(oaWork || crWork);
  const title =
    oaWork?.display_name?.trim() ||
    crWork?.title?.[0]?.replace(/\s+/g, " ").trim() ||
    (cleanQuery ? (rawProseQuery ? "Local text submission" : cleanQuery) : "Local text submission");
  const authors = oaWork?.authorships?.length
    ? oaWork.authorships.map((a) => a.author?.display_name?.trim() || "").filter(Boolean)
    : (crWork?.author ?? [])
        .map((a) => (a.given && a.family ? `${a.given} ${a.family}` : a.family || a.name || "").trim())
        .filter(Boolean);
  const year = oaWork?.publication_year ?? crWork?.issued?.["date-parts"]?.[0]?.[0];
  const journal =
    oaWork?.primary_location?.source?.display_name?.trim() ||
    crWork?.["container-title"]?.[0]?.trim() ||
    undefined;
  const journalSourceId = oaWork?.primary_location?.source?.id || undefined;
  const primarySourceType = oaWork?.primary_location?.source?.type?.toLowerCase();
  const isJournalSource = !primarySourceType || primarySourceType === "journal";
  const resolvedPmid = extractPmidFromText(oaWork?.ids?.pmid) ?? pmid;
  const oaUrl = oaWork?.primary_location?.pdf_url || oaWork?.open_access?.oa_url || undefined;
  const landingUrl =
    (resolvedDoi ? `https://doi.org/${resolvedDoi}` : undefined) ||
    oaWork?.primary_location?.landing_page_url ||
    oaWork?.id;

  const { incoming: crossrefNotices, outgoingUpdateTo: crossrefUpdateTo } =
    extractCrossrefNotices(crWork, oaWork?.display_name);
  const retractionNotices = crossrefNotices.filter((n) => /retract|withdraw|remov/i.test(n.type));
  const eocNotices = crossrefNotices.filter((n) => /concern/i.test(n.type));
  const correctionNotices = crossrefNotices.filter((n) =>
    /correct|errat|corrigend|addend|clarif|update|replace/i.test(n.type)
  );
  const crossrefSaysRetracted = retractionNotices.length > 0;
  const isRetracted = Boolean(oaWork?.is_retracted || crossrefSaysRetracted);

  // 2. Parallel Layer Execution:
  //    (a) Multi-batch deduplicated OpenAlex referenced_works check
  //    (b) Journal Health Context (only for journal sources, not repositories/conferences)
  //    (c) Native Exa post-publication scrutiny (PubPeer, Retraction Watch, For Better Science)
  //    (d) Optional Exa Contents full-text hydration (preferring OA URL over paywalled landing page)
  const refIds = Array.from(
    new Set(
      (oaWork?.referenced_works ?? [])
        .map((id) => id.replace(/^https?:\/\/(?:api\.)?openalex\.org\/(?:works\/)?/i, "").toUpperCase())
        .filter((id) => /^W\d+$/i.test(id))
    )
  );
  const maxRefs = Math.min(MAX_AUDIT_REFERENCES, Math.max(0, options.maxReferences ?? 50));
  const refsToCheck = refIds.slice(0, maxRefs);

  const fetchReferencedWorks = async (): Promise<{
    works: OpenAlexWorkDetail[];
    status: "checked" | "truncated" | "unavailable" | "skipped";
  }> => {
    if (refIds.length === 0 || refsToCheck.length === 0) {
      return {
        works: [],
        status: refIds.length === 0 ? "checked" : "skipped",
      };
    }

    const chunks: string[][] = [];
    for (let i = 0; i < refsToCheck.length; i += OPENALEX_BATCH_SIZE) {
      chunks.push(refsToCheck.slice(i, i + OPENALEX_BATCH_SIZE));
    }

    let failedBatches = 0;
    const chunkResults = await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const batchUrl = `https://api.openalex.org/works?filter=openalex:${chunk.join(
            "|"
          )}&per_page=${chunk.length}&select=id,doi,display_name,publication_year,is_retracted,authorships,primary_location&${authParams}`;
          const res = await fetchImpl(batchUrl, {
            headers,
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) {
            failedBatches++;
            return [] as OpenAlexWorkDetail[];
          }
          const json = (await res.json()) as { results?: OpenAlexWorkDetail[] };
          return json.results ?? [];
        } catch {
          failedBatches++;
          return [] as OpenAlexWorkDetail[];
        }
      })
    );

    const works = chunkResults.flat();
    if (failedBatches === chunks.length) {
      return { works: [], status: "unavailable" };
    }
    if (failedBatches > 0 || refIds.length > refsToCheck.length) {
      return { works, status: "truncated" };
    }
    return { works, status: "checked" };
  };

  const useExa = options.useExa !== false && isExaConfigured(options.exa);

  const fetchPostPublicationScrutiny = async (): Promise<{
    notices: PostPublicationNotice[];
    status: "checked" | "error" | "disabled" | "skipped";
  }> => {
    if (!useExa) return { notices: [], status: "disabled" };
    if (!resolvedRegistryWork) return { notices: [], status: "skipped" };

    const sanitizedTitle = title.replace(/"/g, "").slice(0, 150).trim();
    const searchQuery = resolvedDoi
      ? `${resolvedDoi} "${sanitizedTitle}"`
      : `"${sanitizedTitle}"`;

    try {
      const res = await exaSearch(searchQuery, {
        ...options.exa,
        fetchFn: options.exa?.fetchFn ?? fetchImpl,
        numResults: 5,
        includeDomains: ["pubpeer.com", "retractionwatch.com", "forbetterscience.com"],
        includeText: false,
        includeHighlights: true,
        highlightQuery: resolvedDoi ? `${resolvedDoi} ${sanitizedTitle}` : sanitizedTitle,
        maxCharacters: 1200,
      });

      const normTitle = normalizeForContainment(title);
      const significantTitleTokens = Array.from(
        new Set(
          normTitle
            .split(/\s+/)
            .filter((w) => w.length >= 4 && !SCRUTINY_STOP_WORDS.has(w))
        )
      );
      const authorSurnames = extractDistinctSurnamesForScrutiny(authors);
      const doiBoundaryRe = resolvedDoi
        ? new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(resolvedDoi.toLowerCase())}(?:$|[^a-z0-9_-])`, "i")
        : null;

      const notices = res.results
        .filter((item) => {
          const rawBlob = `${item.title} ${(item.highlights ?? []).join(" ")} ${item.url}`;
          if (doiBoundaryRe && doiBoundaryRe.test(rawBlob)) return true;

          const normBlob = normalizeForContainment(rawBlob);
          if (normTitle.length >= 16 && normBlob.includes(normTitle)) return true;

          if (significantTitleTokens.length === 0) return false;
          const blobWords = new Set(normBlob.split(/\s+/).filter(Boolean));
          let matched = 0;
          for (const tok of significantTitleTokens) {
            if (blobWords.has(tok)) matched++;
          }
          const authorMatched = authorSurnames.some((s) => blobWords.has(s));

          if (significantTitleTokens.length <= 2) {
            // Short titles require ALL significant tokens AND an author surname match
            return matched === significantTitleTokens.length && authorMatched;
          }
          const ratio = matched / significantTitleTokens.length;
          return matched >= 3 && (ratio >= 0.7 || (ratio >= 0.6 && authorMatched));
        })
        .map((item) => ({
          source: classifyScrutinySource(item.url),
          title: item.title,
          url: item.url,
          publishedDate: item.publishedDate,
          excerpt: item.highlights?.[0]?.slice(0, 320),
        }));

      return { notices, status: "checked" };
    } catch {
      return { notices: [], status: "error" };
    }
  };

  const fetchExaFullText = async (): Promise<{
    text: string;
    source: "exa_oa" | "exa_landing" | null;
    truncated: boolean;
  }> => {
    if (hasFullText || !useExa || !resolvedRegistryWork) {
      return { text: "", source: null, truncated: false };
    }
    const landingPageUrl = oaWork?.primary_location?.landing_page_url;
    // Prefer open-access PDF/full-text URL over paywalled landing page (avoids "Related articles" sidebar contamination)
    const candidates: Array<{ url: string; source: "exa_oa" | "exa_landing" }> = [];
    if (oaUrl) candidates.push({ url: oaUrl, source: "exa_oa" });
    if (landingPageUrl && landingPageUrl !== oaUrl) {
      candidates.push({ url: landingPageUrl, source: "exa_landing" });
    }
    for (const candidate of candidates) {
      try {
        const contents = await exaGetContents([candidate.url], {
          ...options.exa,
          fetchFn: options.exa?.fetchFn ?? fetchImpl,
          maxCharacters: EXA_FULLTEXT_MAX_CHARS,
        });
        const text = findExaContent(contents, candidate.url)?.text || "";
        if (text.trim().length > 0) {
          return {
            text,
            source: candidate.source,
            truncated: text.length >= EXA_FULLTEXT_MAX_CHARS - 50,
          };
        }
      } catch {
        // Try next candidate
      }
    }
    return { text: "", source: null, truncated: false };
  };

  const shouldAuditJournal = Boolean(journalSourceId && isJournalSource);

  const [refResult, journalContext, scrutinyResult, exaFullTextResult] = await Promise.all([
    fetchReferencedWorks(),
    shouldAuditJournal && journalSourceId
      ? auditJournal(journalSourceId, { mailto, timeoutMs, fetchFn: fetchImpl })
      : Promise.resolve(null),
    fetchPostPublicationScrutiny(),
    fetchExaFullText(),
  ]);

  const auditedRefs = refResult.works;
  const scrutinyNotices = scrutinyResult.notices;
  const exaText = exaFullTextResult.text;

  // 3. Analyze reference graph (retracted citations + OpenAlex author.id self-citation + same-venue)
  const retractedReferences: RetractedReferenceHit[] = [];
  const paperAuthorIds = new Set(
    (oaWork?.authorships ?? [])
      .map((a) => normalizeOpenAlexAuthorId(a.author?.id))
      .filter((id): id is string => Boolean(id))
  );
  const paperFullNames = new Set(
    authors.map((n) => normalizeFullAuthorName(n)).filter((n): n is string => Boolean(n))
  );
  const usedAuthorIdMatching = paperAuthorIds.size > 0;
  let authorSelfCitationCount = 0;
  const selfCitationExamples: string[] = [];
  let sameVenueCitationCount = 0;

  const resolvedSourceIsJournal =
    isJournalSource &&
    (!journalContext?.source?.type || journalContext.source.type.toLowerCase() === "journal");

  for (const ref of auditedRefs) {
    if (ref.is_retracted) {
      const refDoi = extractDoiFromText(ref.doi) ?? undefined;
      retractedReferences.push({
        openAlexId: ref.id || "",
        title: ref.display_name || "Untitled work",
        year: ref.publication_year,
        doi: refDoi,
        url: refDoi ? `https://doi.org/${refDoi}` : ref.id,
      });
    }

    const refAuthorIds = (ref.authorships ?? [])
      .map((a) => normalizeOpenAlexAuthorId(a.author?.id))
      .filter((id): id is string => Boolean(id));
    let sharesAuthor = false;
    if (paperAuthorIds.size > 0 && refAuthorIds.length > 0) {
      sharesAuthor = refAuthorIds.some((id) => paperAuthorIds.has(id));
    } else if (paperFullNames.size > 0) {
      // Fallback only when OpenAlex author IDs are absent: exact normalized full-name match (never bare surname)
      const refFullNames = (ref.authorships ?? [])
        .map((a) => normalizeFullAuthorName(a.author?.display_name))
        .filter((n): n is string => Boolean(n));
      sharesAuthor = refFullNames.some((name) => paperFullNames.has(name));
    }
    if (sharesAuthor) {
      authorSelfCitationCount++;
      if (selfCitationExamples.length < 3) {
        const refDoi = extractDoiFromText(ref.doi);
        selfCitationExamples.push(refDoi || ref.display_name || ref.id || "reference");
      }
    }

    if (
      resolvedSourceIsJournal &&
      journalSourceId &&
      ref.primary_location?.source?.id &&
      ref.primary_location.source.id === journalSourceId
    ) {
      sameVenueCitationCount++;
    }
  }

  const authorSelfCitationRatio =
    auditedRefs.length > 0
      ? Number((authorSelfCitationCount / auditedRefs.length).toFixed(3))
      : null;
  const sameVenueCitationRatio =
    resolvedSourceIsJournal && auditedRefs.length > 0
      ? Number((sameVenueCitationCount / auditedRefs.length).toFixed(3))
      : null;

  // 4. Deterministic Statistical Forensics & Text Fingerprints (deduplicated across abstract + body)
  const openAlexAbstract = abstractFromInvertedIndex(oaWork?.abstract_inverted_index, 4000) || "";
  const crossRefAbstract = stripJats(crWork?.abstract);
  const abstractText = openAlexAbstract || crossRefAbstract;
  const bodyText = hasFullText
    ? options.fullText!.trim()
    : exaText
      ? exaText.trim()
      : queryHasDirectProseSignals
        ? cleanQuery
        : "";

  const textSource: InspectedTextSource = hasFullText
    ? "full_text"
    : exaFullTextResult.source
      ? exaFullTextResult.source
      : queryHasDirectProseSignals
        ? "raw_query"
        : abstractText
          ? "abstract_only"
          : resolvedRegistryWork
            ? "title_only"
            : "none";

  // Avoid double-scanning the abstract when the full text already contains it
  const normBody = bodyText ? normalizeForContainment(bodyText) : "";
  const normAbstractPrefix = abstractText
    ? normalizeForContainment(abstractText).slice(0, 120)
    : "";
  const abstractIncludedInBody = Boolean(
    normBody && normAbstractPrefix.length >= 25 && normBody.includes(normAbstractPrefix)
  );

  const metadataText = [
    resolvedRegistryWork ? title : "",
    abstractIncludedInBody ? "" : abstractText,
  ]
    .filter(Boolean)
    .join("\n\n")
    .trim();

  // Deduplicate identical statistical tests reported in both abstract and body text
  const bodyStatChecks = bodyText ? auditStatisticalReporting(bodyText) : [];
  const metaStatChecks = metadataText ? auditStatisticalReporting(metadataText) : [];
  const bodyStatSigs = new Set(bodyStatChecks.map(statSignature));
  const statChecks: StatisticalCheckResult[] = [
    ...metaStatChecks.filter((s) => !bodyStatSigs.has(statSignature(s))),
    ...bodyStatChecks,
  ];

  const statDecisionInconsistent = statChecks.filter(
    (s) => s.status === "decision_inconsistent"
  ).length;
  const statInconsistent = statChecks.filter((s) => s.status === "inconsistent").length;
  const statConsistent = statChecks.filter((s) => s.status === "consistent").length;

  const inspectedText = [metadataText, bodyText].filter(Boolean).join("\n\n").trim();
  const fingerprintHits = scanIntegrityFingerprints(inspectedText);
  const torturedPhrases = fingerprintHits.filter((h) => h.category === "tortured_phrase");
  const llmArtifacts = fingerprintHits.filter((h) => h.category === "llm_copy_paste_artifact");

  // 5. Assemble objective, non-accusatory signals with exact receipts & excerpts
  const signals: PaperIntegritySignal[] = [];

  if (isRetracted) {
    const firstRetractionDoi = retractionNotices.find((n) => n.doi)?.doi;
    const retractionReceipt = firstRetractionDoi
      ? `https://doi.org/${firstRetractionDoi}`
      : oaWork?.is_retracted && oaWork.id
        ? oaWork.id
        : landingUrl;
    signals.push({
      code: "PAPER_RETRACTED",
      severity: "high_attention",
      category: "retraction",
      summary: "This paper is marked as RETRACTED or WITHDRAWN in authoritative registries.",
      evidence: [
        oaWork?.is_retracted
          ? `OpenAlex reports is_retracted=true${oaWork.id ? ` (${oaWork.id})` : ""}.`
          : null,
        crossrefSaysRetracted
          ? `CrossRef incoming notices: ${retractionNotices
              .map((n) => `${n.type}${n.doi ? ` (${n.doi})` : n.label ? ` (${n.label})` : ""}`)
              .join("; ")}.`
          : null,
      ]
        .filter(Boolean)
        .join(" "),
      receiptUrl: retractionReceipt,
    });
  } else {
    if (eocNotices.length > 0) {
      const eocDoi = eocNotices.find((n) => n.doi)?.doi;
      signals.push({
        code: "EXPRESSION_OF_CONCERN",
        severity: "high_attention",
        category: "retraction",
        summary: "CrossRef metadata records an Expression of Concern for this work.",
        evidence: eocNotices.map((n) => `${n.type}${n.doi ? ` (${n.doi})` : ""}`).join("; "),
        receiptUrl: eocDoi ? `https://doi.org/${eocDoi}` : landingUrl,
      });
    }
    if (correctionNotices.length > 0) {
      const corrDoi = correctionNotices.find((n) => n.doi)?.doi;
      signals.push({
        code: "CORRECTION_NOTICE",
        severity: "info",
        category: "retraction",
        summary: "CrossRef records a published correction, erratum, or update notice.",
        evidence: correctionNotices
          .map((n) => `${n.type}${n.doi ? ` (${n.doi})` : ""}`)
          .join("; "),
        receiptUrl: corrDoi ? `https://doi.org/${corrDoi}` : landingUrl,
      });
    }
  }

  if (crossrefUpdateTo.length > 0 && !isRetracted) {
    const targetDoi = crossrefUpdateTo.find((n) => n.doi)?.doi;
    signals.push({
      code: "UPDATE_NOTICE_RECORD",
      severity: "info",
      category: "retraction",
      summary: "CrossRef update-to metadata indicates this record is itself a published notice or update to another DOI.",
      evidence: crossrefUpdateTo
        .map((n) => `${n.type}${n.doi ? ` -> ${n.doi}` : ""}`)
        .join("; "),
      receiptUrl: targetDoi ? `https://doi.org/${targetDoi}` : landingUrl,
    });
  }

  if (retractedReferences.length > 0) {
    const extraCount = retractedReferences.length - 5;
    const refList = retractedReferences
      .slice(0, 5)
      .map((r) => `${r.title}${r.year ? ` (${r.year})` : ""}${r.doi ? ` [${r.doi}]` : ""}`)
      .join("; ");
    const truncatedNote =
      refIds.length > auditedRefs.length
        ? ` (audited ${auditedRefs.length} of ${refIds.length} total references)`
        : "";
    signals.push({
      code: "CITES_RETRACTED_WORKS",
      severity: retractedReferences.length >= 2 ? "high_attention" : "review_recommended",
      category: "reference_contamination",
      summary: `Cites ${retractedReferences.length} retracted ${
        retractedReferences.length === 1 ? "paper" : "papers"
      } among ${auditedRefs.length} audited references${truncatedNote}.`,
      evidence: `${refList}${extraCount > 0 ? `; (+${extraCount} more)` : ""}. Note: cited works may have been retracted after this paper was published or cited critically; verify timing and citation context.`,
      receiptUrl: retractedReferences[0]?.url,
    });
  }

  if (
    auditedRefs.length >= 10 &&
    authorSelfCitationRatio !== null &&
    authorSelfCitationRatio >= 0.5
  ) {
    const matchBasis = usedAuthorIdMatching
      ? "a disambiguated author (OpenAlex author ID)"
      : "a full author name";
    const sampleStr =
      selfCitationExamples.length > 0 ? ` Examples: ${selfCitationExamples.join(", ")}.` : "";
    signals.push({
      code: "HIGH_AUTHOR_SELF_CITATION",
      severity: "review_recommended",
      category: "citation_pattern",
      summary: `${Math.round(authorSelfCitationRatio * 100)}% of audited references share ${matchBasis} with this paper.`,
      evidence: `${authorSelfCitationCount} of ${auditedRefs.length} audited references.${sampleStr} High self-citation can be normal in specialized follow-ups or review papers; inspect context.`,
      receiptUrl: oaWork?.id,
    });
  }

  if (
    resolvedSourceIsJournal &&
    auditedRefs.length >= 10 &&
    sameVenueCitationRatio !== null &&
    sameVenueCitationRatio >= 0.5
  ) {
    signals.push({
      code: "HIGH_SAME_VENUE_CITATION",
      severity: "review_recommended",
      category: "citation_pattern",
      summary: `${Math.round(sameVenueCitationRatio * 100)}% of audited references were published in the same venue (${journal || "same source"}).`,
      evidence: `${sameVenueCitationCount} of ${auditedRefs.length} audited references. High same-venue citation can be normal in specialized flagship journals or domain-specific venues; inspect context.`,
      receiptUrl: journalSourceId,
    });
  }

  if (scrutinyNotices.length > 0) {
    const pubpeerCount = scrutinyNotices.filter((n) => n.source === "pubpeer").length;
    const rwCount = scrutinyNotices.filter((n) => n.source === "retraction_watch").length;
    const fbsCount = scrutinyNotices.filter((n) => n.source === "for_better_science").length;
    const otherCount = scrutinyNotices.filter((n) => n.source === "other").length;
    const breakdownParts: string[] = [];
    if (pubpeerCount > 0) breakdownParts.push(`${pubpeerCount} PubPeer`);
    if (rwCount > 0) breakdownParts.push(`${rwCount} Retraction Watch`);
    if (fbsCount > 0) breakdownParts.push(`${fbsCount} For Better Science (investigative blog)`);
    if (otherCount > 0) breakdownParts.push(`${otherCount} other`);

    signals.push({
      code: "POST_PUBLICATION_SCRUTINY",
      severity: "review_recommended",
      category: "post_publication_scrutiny",
      summary: `Found ${scrutinyNotices.length} post-publication discussion or commentary link${
        scrutinyNotices.length === 1 ? "" : "s"
      } via Exa (${breakdownParts.join(", ")}).`,
      evidence: `${scrutinyNotices.map((n) => `${n.title} (${n.url})`).join("; ")}. Matched via Exa web search; verify that each linked page concerns this exact paper and inspect its substance.`,
      receiptUrl: scrutinyNotices[0].url,
    });
  }

  const statCaveat =
    "Recomputation assumes two-tailed, unadjusted parametric p-values; verify one-tailed tests, multiplicity corrections (Bonferroni/FDR), or exact tests.";

  if (statDecisionInconsistent > 0) {
    const decisionItems = statChecks.filter((s) => s.status === "decision_inconsistent");
    const extra = decisionItems.length - 5;
    signals.push({
      code: "STATISTICAL_DECISION_INCONSISTENCY",
      severity: "high_attention",
      category: "statistical_consistency",
      summary: `${statDecisionInconsistent} statistical test${
        statDecisionInconsistent === 1 ? "" : "s"
      } differed across the α=0.05 threshold on two-tailed unadjusted recomputation.`,
      evidence: `[source: ${textSource}] ${decisionItems
        .slice(0, 5)
        .map((s) => `${s.rawMatch} — ${s.explanation}`)
        .join("; ")}${extra > 0 ? `; (+${extra} more)` : ""}. ${statCaveat}`,
      receiptUrl: landingUrl,
    });
  }

  if (statInconsistent > 0) {
    const inconsistentItems = statChecks.filter((s) => s.status === "inconsistent");
    const extra = inconsistentItems.length - 5;
    signals.push({
      code: "STATISTICAL_REPORTING_INCONSISTENCY",
      severity: "review_recommended",
      category: "statistical_consistency",
      summary: `${statInconsistent} reported p-value${
        statInconsistent === 1 ? "" : "s"
      } differed from exact recomputation (same α=0.05 side).`,
      evidence: `[source: ${textSource}] ${inconsistentItems
        .slice(0, 5)
        .map((s) => `${s.rawMatch} — ${s.explanation}`)
        .join("; ")}${extra > 0 ? `; (+${extra} more)` : ""}. ${statCaveat}`,
      receiptUrl: landingUrl,
    });
  }

  if (torturedPhrases.length > 0) {
    const unquotedHighHits = torturedPhrases.filter(
      (h) => !h.inQuotes && h.confidenceTier !== "contextual"
    );
    const totalUnquotedHighOccurrences = unquotedHighHits.reduce(
      (sum, h) => sum + (h.count ?? 1),
      0
    );
    const allQuoted = torturedPhrases.every((h) => h.inQuotes);
    const severity: IntegritySeverity = allQuoted
      ? "info"
      : unquotedHighHits.length >= 2 || totalUnquotedHighOccurrences >= 3
        ? "high_attention"
        : "review_recommended";
    const totalOccurrences = torturedPhrases.reduce((sum, h) => sum + (h.count ?? 1), 0);
    const extra = torturedPhrases.length - 5;
    signals.push({
      code: "TORTURED_PHRASES_DETECTED",
      severity,
      category: "text_fingerprint",
      summary: `Matched ${torturedPhrases.length} curated tortured phrase${
        torturedPhrases.length === 1 ? "" : "s"
      }${totalOccurrences > torturedPhrases.length ? ` (${totalOccurrences} total occurrences)` : ""}${
        allQuoted ? " inside quotation marks" : " associated with automated synonym-spinning"
      }.`,
      evidence: `[source: ${textSource}] ${torturedPhrases
        .slice(0, 5)
        .map(
          (h) =>
            `"${h.matchedPhrase}"${(h.count ?? 1) > 1 ? ` (×${h.count})` : ""} (expected "${h.expectedTerm}") — excerpt: "${h.excerpt}"`
        )
        .join("; ")}${extra > 0 ? `; (+${extra} more)` : ""}`,
      receiptUrl: landingUrl,
    });
  }

  if (llmArtifacts.length > 0) {
    const allQuoted = llmArtifacts.every((h) => h.inQuotes);
    const totalOccurrences = llmArtifacts.reduce((sum, h) => sum + (h.count ?? 1), 0);
    const extra = llmArtifacts.length - 5;
    signals.push({
      code: "LLM_COPY_PASTE_ARTIFACT",
      severity: allQuoted ? "info" : "high_attention",
      category: "text_fingerprint",
      summary: `Matched ${llmArtifacts.length} verbatim phrase${
        llmArtifacts.length === 1 ? "" : "s"
      }${totalOccurrences > llmArtifacts.length ? ` (${totalOccurrences} total occurrences)` : ""} commonly emitted by LLM chat interfaces${
        allQuoted ? " (inside quotation marks)" : ""
      }; verify whether quoted, disclosed, or unedited.`,
      evidence: `[source: ${textSource}] ${llmArtifacts
        .slice(0, 5)
        .map(
          (h) =>
            `"${h.matchedPhrase}"${(h.count ?? 1) > 1 ? ` (×${h.count})` : ""} — excerpt: "${h.excerpt}"`
        )
        .join("; ")}${extra > 0 ? `; (+${extra} more)` : ""}`,
      receiptUrl: landingUrl,
    });
  }

  if (journalContext?.found && resolvedSourceIsJournal) {
    for (const js of journalContext.signals) {
      if (js.severity === "info") continue;
      // Venue-level signals provide context and must not stamp a clean individual paper as high_attention
      const spike = journalContext.volumeTrend.maxYearOverYearSpike;
      const outsideSpikeEra = Boolean(
        js.code === "VOLUME_SPIKE" &&
          year !== undefined &&
          spike &&
          (year < spike.fromYear || year > spike.toYear + 1)
      );
      const propagatedSeverity: IntegritySeverity = outsideSpikeEra ? "info" : "review_recommended";
      const timingNote = outsideSpikeEra
        ? ` (Note: this paper was published in ${year}, outside the ${spike!.fromYear}–${spike!.toYear} venue spike era.)`
        : "";
      signals.push({
        code: `JOURNAL_${js.code}`,
        severity: propagatedSeverity,
        category: "journal_context",
        summary: `Venue context (${journalContext.source?.displayName}): ${js.summary}`,
        evidence: `${js.evidence}${timingNote}`,
        receiptUrl: js.receiptUrl,
      });
    }
  }

  const journalStatus: "checked" | "skipped_non_journal" | "unavailable" | "skipped" =
    !journalSourceId
      ? "skipped"
      : !isJournalSource
        ? "skipped_non_journal"
        : journalContext?.found
          ? "checked"
          : "unavailable";

  const overallAttention: PaperOverallAttention = isRetracted
    ? "retracted"
    : signals.some((s) => s.severity === "high_attention")
      ? "high_attention"
      : signals.some((s) => s.severity === "review_recommended")
        ? "review_recommended"
        : "clear";

  return {
    query: cleanQuery,
    checkedAt,
    overallAttention,
    paper: {
      title,
      authors,
      authorSummary: formatAuthorSummary(authors),
      year,
      journal,
      journalSourceId,
      doi: resolvedDoi,
      pmid: resolvedPmid,
      arxivId,
      openAlexId: oaWork?.id,
      url: landingUrl,
      oaUrl,
      citedByCount: oaWork?.cited_by_count,
      isRetracted,
      crossrefNotices,
      ...(crossrefUpdateTo.length > 0 ? { crossrefUpdateTo } : {}),
    },
    referenceAudit: {
      totalReferencedWorks: refIds.length,
      auditedCount: auditedRefs.length,
      retractedReferences,
      authorSelfCitationCount,
      authorSelfCitationRatio,
      sameVenueCitationCount,
      sameVenueCitationRatio,
      status: refResult.status,
    },
    journalContext,
    postPublicationScrutiny: {
      provider: useExa ? "exa" : "disabled",
      status: scrutinyResult.status,
      notices: scrutinyNotices,
    },
    statisticalChecks: {
      totalParsed: statChecks.length,
      consistent: statConsistent,
      inconsistent: statInconsistent,
      decisionInconsistent: statDecisionInconsistent,
      checks: statChecks,
    },
    textFingerprints: {
      textCharsInspected: inspectedText.length,
      textSource,
      textTruncated: exaFullTextResult.truncated,
      torturedPhrases,
      llmArtifacts,
    },
    coverage: {
      textSource,
      textTruncated: exaFullTextResult.truncated,
      referencesStatus: refResult.status,
      journalStatus,
      scrutinyStatus: scrutinyResult.status,
    },
    signals,
    disclaimer: INTEGRITY_DISCLAIMER,
  };
}
