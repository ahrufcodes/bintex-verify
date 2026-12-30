/**
 * Deterministic-First Paper Integrity Dossier
 *
 * Accepts a DOI, arXiv ID/URL, PMID/PubMed URL, OpenAlex Work ID, or raw paper
 * text and runs five orthogonal, verifiable integrity layers:
 *   1. Paper retraction, correction & expression-of-concern status (OpenAlex + CrossRef)
 *   2. Reference-graph audit: retracted-citation contamination & concentration stats
 *   3. Venue / journal health context (OpenAlex retraction rate & volume spikes)
 *   4. Post-publication scrutiny via Exa Search (PubPeer, Retraction Watch, open web)
 *   5. Deterministic statistical forensics (Statcheck p-values) & verbatim text fingerprints
 *
 * Designed to audit verifiable facts, never to emit black-box "fraud scores".
 */

import {
  extractArxivIdFromText,
  extractDoiFromText,
  extractPmidFromText,
  extractSurnames,
  formatAuthorSummary,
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
import { abstractFromInvertedIndex } from "./source-excerpts.js";
import {
  auditStatisticalReporting,
  type StatisticalCheckResult,
} from "./statistical-forensics.js";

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
  source: "pubpeer" | "retraction_watch" | "other";
  title: string;
  url: string;
  publishedDate?: string;
  excerpt?: string;
}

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
  } | null;
  referenceAudit: {
    totalReferencedWorks: number;
    auditedCount: number;
    retractedReferences: RetractedReferenceHit[];
    authorSelfCitationCount: number;
    authorSelfCitationRatio: number | null;
    sameVenueCitationCount: number;
    sameVenueCitationRatio: number | null;
  };
  journalContext: JournalAuditResult | null;
  postPublicationScrutiny: {
    provider: "exa" | "disabled";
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
    torturedPhrases: IntegrityFingerprintHit[];
    llmArtifacts: IntegrityFingerprintHit[];
  };
  signals: PaperIntegritySignal[];
  disclaimer: string;
}

export interface PaperIntegrityOptions {
  /** Optional full text (Markdown, LaTeX, or extracted PDF text) to inspect alongside metadata/abstract. */
  fullText?: string;
  /** Max referenced works to batch-check via OpenAlex (default: 50, max: 50 per single batch call). */
  maxReferences?: number;
  /** Enable Exa Search for PubPeer/Retraction Watch + Exa Contents OA hydration (auto when EXA_API_KEY is set). */
  useExa?: boolean;
  exa?: ExaClientOptions;
  mailto?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_USER_AGENT =
  "bintex-verify/0.2.0 (https://github.com/ahrufcodes/bintex-verify; mailto:support@bintex.life)";
const DEFAULT_MAILTO = "support@bintex.life";
const DEFAULT_TIMEOUT_MS = 8500;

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
    source?: { id?: string; display_name?: string };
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

function stripJats(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/<jats:title[^>]*>[\s\S]*?<\/jats:title>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function extractOpenAlexWorkId(input: string): string | null {
  const m = input.trim().match(/(?:openalex\.org\/|^)(W\d{5,})$/i);
  return m ? m[1].toUpperCase() : null;
}

function extractCrossrefNotices(
  work: CrossRefWorkDetail | null
): Array<{ type: string; label?: string; doi?: string }> {
  if (!work) return [];
  const notices: Array<{ type: string; label?: string; doi?: string }> = [];
  for (const u of [...(work["update-to"] ?? []), ...(work["updated-by"] ?? [])]) {
    if (u.type) notices.push({ type: u.type.toLowerCase(), label: u.label, doi: u.DOI });
  }
  const rel = work.relation ?? {};
  for (const relKey of ["is-retracted-by", "has-expression-of-concern", "is-corrected-by", "is-updated-by"]) {
    const entries = rel[relKey];
    if (!Array.isArray(entries) || entries.length === 0) continue;
    for (const e of entries) {
      notices.push({ type: relKey, doi: e.id });
    }
  }
  const rawTitle = work.title?.[0]?.trim() ?? "";
  if (/^retracted\s*:/i.test(rawTitle) && !notices.some((n) => n.type.includes("retract"))) {
    notices.push({ type: "retraction-title-prefix", label: "CrossRef title carries RETRACTED prefix" });
  }
  return notices;
}

function classifyScrutinySource(url: string): PostPublicationNotice["source"] {
  const lower = url.toLowerCase();
  if (lower.includes("pubpeer.com")) return "pubpeer";
  if (lower.includes("retractionwatch.com")) return "retraction_watch";
  return "other";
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

  const arxivId = extractArxivIdFromText(cleanQuery) ?? undefined;
  const doi = extractDoiFromText(cleanQuery) ?? (arxivId ? `10.48550/arXiv.${arxivId}` : undefined);
  const pmid = extractPmidFromText(cleanQuery) ?? undefined;
  const oaWorkId = extractOpenAlexWorkId(cleanQuery) ?? undefined;

  const oaSelect =
    "id,doi,display_name,publication_year,is_retracted,cited_by_count,authorships,primary_location,open_access,ids,abstract_inverted_index,referenced_works";

  // 1. Fetch authoritative OpenAlex + CrossRef records in parallel
  const fetchOpenAlexWork = async (): Promise<OpenAlexWorkDetail | null> => {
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
          `https://api.openalex.org/works?search=${encodeURIComponent(cleanQuery.slice(0, 220))}&per_page=1&select=${oaSelect}&${authParams}`,
          { headers, signal: AbortSignal.timeout(timeoutMs) }
        );
        if (!res.ok) return null;
        const json = (await res.json()) as { results?: OpenAlexWorkDetail[] };
        return json.results?.[0] ?? null;
      }
      if (!url) return null;
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null;
      return (await res.json()) as OpenAlexWorkDetail;
    } catch {
      return null;
    }
  };

  const fetchCrossRefWork = async (targetDoi: string | undefined): Promise<CrossRefWorkDetail | null> => {
    if (!targetDoi) return null;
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

  // If we found a DOI via OpenAlex/PMID that we didn't have initially, fetch CrossRef notices too
  const crWork =
    initialCrWork ?? (resolvedDoi && resolvedDoi !== doi ? await fetchCrossRefWork(resolvedDoi) : null);

  if (!oaWork && !crWork && !options.fullText) {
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
      },
      journalContext: null,
      postPublicationScrutiny: { provider: "disabled", notices: [] },
      statisticalChecks: {
        totalParsed: 0,
        consistent: 0,
        inconsistent: 0,
        decisionInconsistent: 0,
        checks: [],
      },
      textFingerprints: {
        textCharsInspected: 0,
        torturedPhrases: [],
        llmArtifacts: [],
      },
      signals: [],
      disclaimer: INTEGRITY_DISCLAIMER,
    };
  }

  const title =
    oaWork?.display_name?.trim() ||
    crWork?.title?.[0]?.replace(/\s+/g, " ").trim() ||
    cleanQuery;
  const authors = oaWork?.authorships?.length
    ? oaWork.authorships.map((a) => a.author?.display_name?.trim() || "").filter(Boolean)
    : (crWork?.author ?? [])
        .map((a) => (a.given && a.family ? `${a.given} ${a.family}` : a.family || a.name || "").trim())
        .filter(Boolean);
  const year =
    oaWork?.publication_year ??
    crWork?.issued?.["date-parts"]?.[0]?.[0];
  const journal =
    oaWork?.primary_location?.source?.display_name?.trim() ||
    crWork?.["container-title"]?.[0]?.trim() ||
    undefined;
  const journalSourceId = oaWork?.primary_location?.source?.id || undefined;
  const resolvedPmid = extractPmidFromText(oaWork?.ids?.pmid) ?? pmid;
  const oaUrl = oaWork?.primary_location?.pdf_url || oaWork?.open_access?.oa_url || undefined;
  const landingUrl =
    (resolvedDoi ? `https://doi.org/${resolvedDoi}` : undefined) ||
    oaWork?.primary_location?.landing_page_url ||
    oaWork?.id;

  const crossrefNotices = extractCrossrefNotices(crWork);
  const crossrefSaysRetracted = crossrefNotices.some((n) => n.type.includes("retract"));
  const isRetracted = Boolean(oaWork?.is_retracted || crossrefSaysRetracted);

  // 2. Parallel Layer Execution:
  //    (a) Batched OpenAlex referenced_works check (retracted citation contamination + concentration)
  //    (b) Journal Health Context
  //    (c) Native Exa post-publication scrutiny (PubPeer + Retraction Watch) & optional OA full-text
  const refIds = (oaWork?.referenced_works ?? [])
    .map((id) => id.replace(/^https?:\/\/openalex\.org\//i, ""))
    .filter((id) => /^W\d+$/i.test(id));
  const maxRefs = Math.min(50, Math.max(0, options.maxReferences ?? 50));
  const refsToCheck = refIds.slice(0, maxRefs);

  const fetchReferencedWorks = async (): Promise<OpenAlexWorkDetail[]> => {
    if (refsToCheck.length === 0) return [];
    try {
      const batchUrl = `https://api.openalex.org/works?filter=openalex:${refsToCheck.join(
        "|"
      )}&per_page=${refsToCheck.length}&select=id,doi,display_name,publication_year,is_retracted,authorships,primary_location&${authParams}`;
      const res = await fetchImpl(batchUrl, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { results?: OpenAlexWorkDetail[] };
      return json.results ?? [];
    } catch {
      return [];
    }
  };

  const useExa = options.useExa !== false && isExaConfigured(options.exa);

  const fetchPostPublicationScrutiny = async (): Promise<PostPublicationNotice[]> => {
    if (!useExa) return [];
    const searchQuery = resolvedDoi ? `"${resolvedDoi}" OR "${title.slice(0, 140)}"` : `"${title.slice(0, 160)}"`;
    try {
      const res = await exaSearch(searchQuery, {
        ...options.exa,
        fetchFn: options.exa?.fetchFn ?? fetchImpl,
        numResults: 5,
        includeDomains: ["pubpeer.com", "retractionwatch.com", "forbetterscience.com"],
        includeText: false,
        includeHighlights: true,
        highlightQuery: title,
        maxCharacters: 800,
      });
      const titleTokens = new Set(
        title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .split(/\s+/)
          .filter((w) => w.length >= 4)
      );
      return res.results
        .filter((item) => {
          const blob = `${item.title} ${(item.highlights ?? []).join(" ")} ${item.url}`.toLowerCase();
          if (resolvedDoi && blob.includes(resolvedDoi.toLowerCase())) return true;
          if (titleTokens.size === 0) return false;
          let matched = 0;
          for (const tok of titleTokens) {
            if (blob.includes(tok)) matched++;
          }
          return matched / titleTokens.size >= 0.5;
        })
        .map((item) => ({
          source: classifyScrutinySource(item.url),
          title: item.title,
          url: item.url,
          publishedDate: item.publishedDate,
          excerpt: item.highlights?.[0]?.slice(0, 320),
        }));
    } catch {
      return [];
    }
  };

  const fetchExaFullText = async (): Promise<string> => {
    if (options.fullText || !useExa) return "";
    const targetUrl = oaWork?.primary_location?.landing_page_url || oaUrl;
    if (!targetUrl) return "";
    try {
      const contents = await exaGetContents([targetUrl], {
        ...options.exa,
        fetchFn: options.exa?.fetchFn ?? fetchImpl,
        maxCharacters: 12_000,
      });
      return findExaContent(contents, targetUrl)?.text || "";
    } catch {
      return "";
    }
  };

  const [auditedRefs, journalContext, scrutinyNotices, exaText] = await Promise.all([
    fetchReferencedWorks(),
    journalSourceId
      ? auditJournal(journalSourceId, { mailto, timeoutMs, fetchFn: fetchImpl })
      : Promise.resolve(null),
    fetchPostPublicationScrutiny(),
    fetchExaFullText(),
  ]);

  // 3. Analyze reference graph (retracted citation contamination + factual concentration stats)
  const retractedReferences: RetractedReferenceHit[] = [];
  const paperSurnames = new Set(extractSurnames(authors));
  let authorSelfCitationCount = 0;
  let sameVenueCitationCount = 0;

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
    const refAuthorNames = (ref.authorships ?? [])
      .map((a) => a.author?.display_name || "")
      .filter(Boolean);
    const refSurnames = extractSurnames(refAuthorNames);
    if (paperSurnames.size > 0 && refSurnames.some((s) => paperSurnames.has(s))) {
      authorSelfCitationCount++;
    }
    if (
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
    auditedRefs.length > 0
      ? Number((sameVenueCitationCount / auditedRefs.length).toFixed(3))
      : null;

  // 4. Deterministic Statistical Forensics & Text Fingerprints
  const openAlexAbstract = abstractFromInvertedIndex(oaWork?.abstract_inverted_index, 4000) || "";
  const crossRefAbstract = stripJats(crWork?.abstract);
  const inspectedText = [
    title,
    openAlexAbstract || crossRefAbstract,
    options.fullText || exaText,
  ]
    .filter(Boolean)
    .join("\n\n")
    .trim();

  const statChecks = auditStatisticalReporting(inspectedText);
  const statDecisionInconsistent = statChecks.filter(
    (s) => s.status === "decision_inconsistent"
  ).length;
  const statInconsistent = statChecks.filter((s) => s.status === "inconsistent").length;
  const statConsistent = statChecks.filter((s) => s.status === "consistent").length;

  const fingerprintHits = scanIntegrityFingerprints(inspectedText);
  const torturedPhrases = fingerprintHits.filter((h) => h.category === "tortured_phrase");
  const llmArtifacts = fingerprintHits.filter((h) => h.category === "llm_copy_paste_artifact");

  // 5. Assemble objective, non-accusatory signals with exact receipts
  const signals: PaperIntegritySignal[] = [];

  if (isRetracted) {
    signals.push({
      code: "PAPER_RETRACTED",
      severity: "high_attention",
      category: "retraction",
      summary: "This paper is marked as RETRACTED in authoritative registries.",
      evidence: [
        oaWork?.is_retracted ? "OpenAlex reports is_retracted=true." : null,
        crossrefSaysRetracted ? "CrossRef metadata contains a retraction notice." : null,
      ]
        .filter(Boolean)
        .join(" "),
      receiptUrl: landingUrl,
    });
  } else if (crossrefNotices.some((n) => n.type.includes("concern"))) {
    signals.push({
      code: "EXPRESSION_OF_CONCERN",
      severity: "high_attention",
      category: "retraction",
      summary: "CrossRef metadata records an Expression of Concern for this work.",
      evidence: crossrefNotices.map((n) => `${n.type}${n.doi ? ` (${n.doi})` : ""}`).join("; "),
      receiptUrl: landingUrl,
    });
  } else if (crossrefNotices.some((n) => n.type.includes("correct") || n.type.includes("update"))) {
    signals.push({
      code: "CORRECTION_NOTICE",
      severity: "info",
      category: "retraction",
      summary: "CrossRef records a published correction or update notice.",
      evidence: crossrefNotices.map((n) => `${n.type}${n.doi ? ` (${n.doi})` : ""}`).join("; "),
      receiptUrl: landingUrl,
    });
  }

  if (retractedReferences.length > 0) {
    signals.push({
      code: "CITES_RETRACTED_WORKS",
      severity: retractedReferences.length >= 2 ? "high_attention" : "review_recommended",
      category: "reference_contamination",
      summary: `Cites ${retractedReferences.length} retracted ${
        retractedReferences.length === 1 ? "paper" : "papers"
      } among ${auditedRefs.length} audited references.`,
      evidence: retractedReferences
        .slice(0, 5)
        .map((r) => `${r.title}${r.year ? ` (${r.year})` : ""}${r.doi ? ` [${r.doi}]` : ""}`)
        .join("; "),
      receiptUrl: retractedReferences[0]?.url,
    });
  }

  if (auditedRefs.length >= 10 && authorSelfCitationRatio !== null && authorSelfCitationRatio >= 0.5) {
    signals.push({
      code: "HIGH_AUTHOR_SELF_CITATION",
      severity: "review_recommended",
      category: "citation_pattern",
      summary: `${Math.round(authorSelfCitationRatio * 100)}% of audited references share an author surname with this paper.`,
      evidence: `${authorSelfCitationCount} of ${auditedRefs.length} audited references. High self-citation can be normal in specialized follow-ups or review papers; inspect context.`,
    });
  }

  if (auditedRefs.length >= 10 && sameVenueCitationRatio !== null && sameVenueCitationRatio >= 0.5) {
    signals.push({
      code: "HIGH_SAME_VENUE_CITATION",
      severity: "review_recommended",
      category: "citation_pattern",
      summary: `${Math.round(sameVenueCitationRatio * 100)}% of audited references were published in the same venue (${journal || "same source"}).`,
      evidence: `${sameVenueCitationCount} of ${auditedRefs.length} audited references.`,
    });
  }

  if (scrutinyNotices.length > 0) {
    const pubpeerCount = scrutinyNotices.filter((n) => n.source === "pubpeer").length;
    const rwCount = scrutinyNotices.filter((n) => n.source === "retraction_watch").length;
    signals.push({
      code: "POST_PUBLICATION_SCRUTINY",
      severity: "review_recommended",
      category: "post_publication_scrutiny",
      summary: `Found ${scrutinyNotices.length} post-publication discussion or notice link${
        scrutinyNotices.length === 1 ? "" : "s"
      } via Exa (${pubpeerCount} PubPeer, ${rwCount} Retraction Watch).`,
      evidence: scrutinyNotices.map((n) => `${n.title} (${n.url})`).join("; "),
      receiptUrl: scrutinyNotices[0].url,
    });
  }

  if (statDecisionInconsistent > 0) {
    const first = statChecks.find((s) => s.status === "decision_inconsistent")!;
    signals.push({
      code: "STATISTICAL_DECISION_INCONSISTENCY",
      severity: "high_attention",
      category: "statistical_consistency",
      summary: `${statDecisionInconsistent} statistical test${
        statDecisionInconsistent === 1 ? "" : "s"
      } failed p-value decision consistency at α=0.05.`,
      evidence: `${first.rawMatch} — ${first.explanation}`,
    });
  } else if (statInconsistent > 0) {
    const first = statChecks.find((s) => s.status === "inconsistent")!;
    signals.push({
      code: "STATISTICAL_REPORTING_INCONSISTENCY",
      severity: "review_recommended",
      category: "statistical_consistency",
      summary: `${statInconsistent} reported p-value${
        statInconsistent === 1 ? "" : "s"
      } differed from exact recomputation (same α=0.05 side).`,
      evidence: `${first.rawMatch} — ${first.explanation}`,
    });
  }

  if (torturedPhrases.length > 0) {
    signals.push({
      code: "TORTURED_PHRASES_DETECTED",
      severity: torturedPhrases.length >= 2 ? "high_attention" : "review_recommended",
      category: "text_fingerprint",
      summary: `Detected ${torturedPhrases.length} curated tortured phrase${
        torturedPhrases.length === 1 ? "" : "s"
      } associated with automated synonym-spinning.`,
      evidence: torturedPhrases
        .slice(0, 5)
        .map((h) => `"${h.matchedPhrase}" (expected "${h.expectedTerm}")`)
        .join("; "),
    });
  }

  if (llmArtifacts.length > 0) {
    signals.push({
      code: "LLM_COPY_PASTE_ARTIFACT",
      severity: "high_attention",
      category: "text_fingerprint",
      summary: `Detected ${llmArtifacts.length} literal undisclosed LLM copy-paste artifact${
        llmArtifacts.length === 1 ? "" : "s"
      } in inspected text.`,
      evidence: llmArtifacts.map((h) => `"${h.matchedPhrase}"`).join("; "),
    });
  }

  if (journalContext?.found) {
    for (const js of journalContext.signals) {
      if (js.severity === "info") continue;
      signals.push({
        code: `JOURNAL_${js.code}`,
        severity: js.severity,
        category: "journal_context",
        summary: `Venue context (${journalContext.source?.displayName}): ${js.summary}`,
        evidence: js.evidence,
        receiptUrl: js.receiptUrl,
      });
    }
  }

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
    },
    referenceAudit: {
      totalReferencedWorks: refIds.length,
      auditedCount: auditedRefs.length,
      retractedReferences,
      authorSelfCitationCount,
      authorSelfCitationRatio,
      sameVenueCitationCount,
      sameVenueCitationRatio,
    },
    journalContext,
    postPublicationScrutiny: {
      provider: useExa ? "exa" : "disabled",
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
      torturedPhrases,
      llmArtifacts,
    },
    signals,
    disclaimer: INTEGRITY_DISCLAIMER,
  };
}
