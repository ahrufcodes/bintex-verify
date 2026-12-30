/**
 * Objective Journal Health & Bibliometric Profile (OpenAlex Sources API)
 *
 * Reports verifiable bibliometric context for any journal (by ISSN, OpenAlex
 * Source ID, or journal name):
 *   - Indexing & open-access metadata (DOAJ, publisher, country, h-index)
 *   - Exact retracted-work count and retraction rate per 1,000 indexed works
 *   - Multi-year publication volume curve and sudden annual / multi-year growth spikes
 *
 * Never accuses a journal of misconduct; every signal carries its exact counts
 * and OpenAlex API provenance for human review.
 */

import { titleSimilarity } from "./bibliographic-audit.js";
import { DEFAULT_USER_AGENT } from "./version.js";

export type IntegritySeverity = "info" | "review_recommended" | "high_attention";

export interface JournalIntegritySignal {
  code:
    | "HIGH_RETRACTION_RATE"
    | "ELEVATED_RETRACTION_RATE"
    | "VOLUME_SPIKE"
    | "LOW_INDEXED_VOLUME"
    | "DOAJ_INDEXED";
  severity: IntegritySeverity;
  summary: string;
  evidence: string;
  receiptUrl?: string;
}

export interface JournalYearlyCount {
  year: number;
  worksCount: number;
  citedByCount: number;
}

export interface JournalVolumeSpike {
  fromYear: number;
  toYear: number;
  fromCount: number;
  toCount: number;
  ratio: number;
}

export interface JournalAuditResult {
  query: string;
  found: boolean;
  checkedAt: string;
  source: {
    id: string;
    displayName: string;
    issnL?: string;
    issns: string[];
    publisher?: string;
    countryCode?: string;
    type?: string;
    homepageUrl?: string;
    isInDoaj: boolean;
    isOa: boolean;
    worksCount: number;
    citedByCount: number;
    hIndex?: number;
    twoYearMeanCitedness?: number;
  } | null;
  retractions: {
    retractedWorksCount: number | null;
    retractionRatePer1000: number | null;
    denominatorCount?: number;
    denominatorKind?: "articles_and_reviews" | "all_indexed_works";
    status?: "checked" | "unavailable";
    receiptUrl?: string;
  };
  volumeTrend: {
    yearly: JournalYearlyCount[];
    maxYearOverYearSpike: JournalVolumeSpike | null;
  };
  signals: JournalIntegritySignal[];
  disclaimer: string;
}

export interface JournalAuditOptions {
  mailto?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_MAILTO = "support@bintex.life";
const DEFAULT_TIMEOUT_MS = 8000;

export const INTEGRITY_DISCLAIMER =
  "Automated integrity signals surface verifiable metadata, bibliographic, statistical, or textual signals for human expert review. An anomaly may reflect an honest error, typography, field norms, or upstream registry lag rather than misconduct. Absence of signals does not certify validity, especially when full text, all references, or post-publication sources were not inspected.";

interface OpenAlexSource {
  id?: string;
  display_name?: string;
  abbreviated_title?: string;
  alternate_titles?: string[];
  issn_l?: string;
  issn?: string[];
  host_organization_name?: string;
  country_code?: string;
  type?: string;
  homepage_url?: string;
  is_in_doaj?: boolean;
  is_oa?: boolean;
  works_count?: number;
  cited_by_count?: number;
  summary_stats?: {
    h_index?: number;
    "2yr_mean_citedness"?: number;
  };
  counts_by_year?: Array<{
    year?: number;
    works_count?: number;
    cited_by_count?: number;
  }>;
}

/** ISO 3297 modulo-11 ISSN check-digit validation. */
export function isValidIssn(issn: string): boolean {
  const clean = issn.replace("-", "").toUpperCase();
  if (!/^\d{7}[\dX]$/.test(clean)) return false;
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    sum += Number(clean[i]) * (8 - i);
  }
  const rem = sum % 11;
  const expected = rem === 0 ? "0" : rem === 1 ? "X" : String(11 - rem);
  return clean[7] === expected;
}

function extractIssn(input: string): string | null {
  const trimmed = input.trim();
  for (const m of trimmed.matchAll(/\b(\d{4}-\d{3}[\dXx])\b/g)) {
    const candidate = m[1].toUpperCase();
    if (isValidIssn(candidate)) return candidate;
  }
  return null;
}

function extractOpenAlexSourceId(input: string): string | null {
  const m = input.trim().match(/(?:(?:api\.)?openalex\.org\/(?:sources\/)?|^)(S\d{4,})\/?$/i);
  return m ? m[1].toUpperCase() : null;
}

function normalizeJournalName(name: string): string {
  return name
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function selectBestMatchingSource(query: string, items: OpenAlexSource[]): OpenAlexSource | null {
  if (items.length === 0) return null;
  const normQuery = normalizeJournalName(query);
  if (!normQuery) return null;

  // 1. Exact match on display_name, abbreviated_title, or alternate_titles
  for (const item of items) {
    const names = [
      item.display_name,
      item.abbreviated_title,
      ...(item.alternate_titles ?? []),
    ].filter((n): n is string => Boolean(n && n.trim()));
    if (names.some((n) => normalizeJournalName(n) === normQuery)) {
      return item;
    }
  }

  // 2. High-similarity fallback (rejects fabricated/non-existent journal names)
  let best: OpenAlexSource | null = null;
  let bestScore = 0;
  for (const item of items) {
    const names = [
      item.display_name,
      item.abbreviated_title,
      ...(item.alternate_titles ?? []),
    ].filter((n): n is string => Boolean(n && n.trim()));
    for (const name of names) {
      const score = titleSimilarity(query, name);
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }
  }
  return bestScore >= 0.8 ? best : null;
}

export interface DetectVolumeSpikeOptions {
  /** Exclude incomplete current year and future in-press years (`year >= currentYear`). Defaults to current UTC year. */
  currentYear?: number;
  /** Only flag spikes whose peak year (`toYear`) falls within the last N complete years. Defaults to 10. */
  lookbackYears?: number;
}

/**
 * Detect sharp single-year output jumps (or sustained 2–3 year surges) within a
 * modern lookback window while guarding against tiny baselines, partial launch
 * years (the journal's first observed year), and incomplete current years.
 */
export function detectMaxVolumeSpike(
  yearly: JournalYearlyCount[],
  options: DetectVolumeSpikeOptions = {}
): JournalVolumeSpike | null {
  const currentYear = options.currentYear ?? new Date().getUTCFullYear();
  const lookbackYears = options.lookbackYears ?? 10;
  const minPeakYear = currentYear - lookbackYears;

  // Deduplicate by year (taking max count if repeated) and exclude incomplete/future years
  const byYear = new Map<number, JournalYearlyCount>();
  for (const row of yearly) {
    if (!Number.isFinite(row.year) || !Number.isFinite(row.worksCount)) continue;
    if (row.year >= currentYear) continue;
    const existing = byYear.get(row.year);
    if (!existing || row.worksCount > existing.worksCount) {
      byYear.set(row.year, row);
    }
  }

  const sorted = Array.from(byYear.values()).sort((a, b) => a.year - b.year);
  // Require at least 3 years so the first observed year (often a partial launch year) is never the baseline
  if (sorted.length < 3) return null;

  let best: JournalVolumeSpike | null = null;
  let bestRawRatio = 0;

  // 1. Single-year consecutive spikes (>= 2.5x), skipping i === 1 (first-year launch transition)
  for (let i = 2; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (curr.year !== prev.year + 1) continue;
    if (curr.year < minPeakYear) continue;
    if (prev.worksCount < 25 || curr.worksCount - prev.worksCount < 150) continue;
    const ratio = curr.worksCount / prev.worksCount;
    if (ratio >= 2.5 && ratio > bestRawRatio) {
      bestRawRatio = ratio;
      best = {
        fromYear: prev.year,
        toYear: curr.year,
        fromCount: prev.worksCount,
        toCount: curr.worksCount,
        ratio: Number(ratio.toFixed(2)),
      };
    }
  }

  if (best) return best;

  // 2. Sustained multi-year surge fallback (2–3 year span >= 4x with monotonic growth, skipping sorted[0] launch year)
  for (let i = 1; i < sorted.length; i++) {
    const start = sorted[i];
    if (start.worksCount < 50) continue;
    for (let j = i + 2; j < sorted.length; j++) {
      const end = sorted[j];
      const span = end.year - start.year;
      if (span < 2 || span > 3) continue;
      if (end.year < minPeakYear) continue;
      if (end.worksCount - start.worksCount < 300) continue;
      // Require monotonic non-decreasing volume across intermediate observations
      let monotonic = true;
      for (let k = i + 1; k <= j; k++) {
        if (sorted[k].worksCount < sorted[k - 1].worksCount) {
          monotonic = false;
          break;
        }
      }
      if (!monotonic) continue;
      const ratio = end.worksCount / start.worksCount;
      if (ratio >= 4.0 && ratio > bestRawRatio) {
        bestRawRatio = ratio;
        best = {
          fromYear: start.year,
          toYear: end.year,
          fromCount: start.worksCount,
          toCount: end.worksCount,
          ratio: Number(ratio.toFixed(2)),
        };
      }
    }
  }

  return best;
}

/**
 * Audit a journal by ISSN (e.g. "0028-0836"), OpenAlex source ID ("S137773608"),
 * or journal title ("Nature").
 */
export async function auditJournal(
  query: string,
  options: JournalAuditOptions = {}
): Promise<JournalAuditResult> {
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

  if (!cleanQuery) {
    return {
      query,
      found: false,
      checkedAt,
      source: null,
      retractions: { retractedWorksCount: null, retractionRatePer1000: null },
      volumeTrend: { yearly: [], maxYearOverYearSpike: null },
      signals: [],
      disclaimer: INTEGRITY_DISCLAIMER,
    };
  }

  let rawSource: OpenAlexSource | null = null;
  const sourceId = extractOpenAlexSourceId(cleanQuery);
  const issn = extractIssn(cleanQuery);

  const searchByName = async (searchTerm: string): Promise<OpenAlexSource | null> => {
    const res = await fetchImpl(
      `https://api.openalex.org/sources?search=${encodeURIComponent(searchTerm)}&per_page=10&${authParams}`,
      { headers, signal: AbortSignal.timeout(timeoutMs) }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { results?: OpenAlexSource[] };
    return selectBestMatchingSource(searchTerm, json.results ?? []);
  };

  try {
    if (sourceId) {
      const res = await fetchImpl(
        `https://api.openalex.org/sources/${sourceId}?${authParams}`,
        { headers, signal: AbortSignal.timeout(timeoutMs) }
      );
      if (res.ok) rawSource = (await res.json()) as OpenAlexSource;
    } else if (issn) {
      const res = await fetchImpl(
        `https://api.openalex.org/sources/issn:${encodeURIComponent(issn)}?${authParams}`,
        { headers, signal: AbortSignal.timeout(timeoutMs) }
      );
      if (res.ok) {
        rawSource = (await res.json()) as OpenAlexSource;
      } else {
        // Fallback to name search when a query includes a title alongside an unlisted ISSN
        const strippedTitle = cleanQuery
          .replace(/\bissn[:\s]*/gi, "")
          .replace(/\b\d{4}-\d{3}[\dXx]\b/g, "")
          .replace(/[()[\]]+/g, " ")
          .trim();
        if (strippedTitle.length >= 3 && /[a-z]/i.test(strippedTitle)) {
          rawSource = await searchByName(strippedTitle);
        }
      }
    } else {
      rawSource = await searchByName(cleanQuery);
    }
  } catch {
    rawSource = null;
  }

  if (!rawSource || !rawSource.id || !rawSource.display_name) {
    return {
      query: cleanQuery,
      found: false,
      checkedAt,
      source: null,
      retractions: { retractedWorksCount: null, retractionRatePer1000: null },
      volumeTrend: { yearly: [], maxYearOverYearSpike: null },
      signals: [],
      disclaimer: INTEGRITY_DISCLAIMER,
    };
  }

  const shortId = rawSource.id.replace(/^https?:\/\/(?:api\.)?openalex\.org\/(?:sources\/)?/i, "");
  const worksCount = rawSource.works_count ?? 0;
  const isJournal = !rawSource.type || rawSource.type.toLowerCase() === "journal";

  // Fetch exact count of retracted works and (when available) non-paratext article/review denominator
  const retractionReceiptUrl = `https://api.openalex.org/works?filter=primary_location.source.id:${encodeURIComponent(
    shortId
  )},is_retracted:true&per_page=1`;
  const articleDenominatorUrl = `https://api.openalex.org/works?filter=primary_location.source.id:${encodeURIComponent(
    shortId
  )},is_paratext:false,type:article|review&per_page=1`;

  const fetchMetaCount = async (baseUrl: string): Promise<number | null> => {
    try {
      const res = await fetchImpl(`${baseUrl}&${authParams}`, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { meta?: { count?: number } };
      return typeof json.meta?.count === "number" ? json.meta.count : null;
    } catch {
      return null;
    }
  };

  const [retractedWorksCount, articleWorksCount] = await Promise.all([
    fetchMetaCount(retractionReceiptUrl),
    isJournal ? fetchMetaCount(articleDenominatorUrl) : Promise.resolve(null),
  ]);

  const useArticleDenominator = articleWorksCount !== null && articleWorksCount > 0;
  const denominatorCount = useArticleDenominator ? articleWorksCount : worksCount;
  const denominatorKind: "articles_and_reviews" | "all_indexed_works" = useArticleDenominator
    ? "articles_and_reviews"
    : "all_indexed_works";

  const retractionRatePer1000 =
    retractedWorksCount !== null && denominatorCount > 0
      ? Number(((retractedWorksCount / denominatorCount) * 1000).toFixed(2))
      : null;

  const currentYear = new Date().getUTCFullYear();
  const allYearly: JournalYearlyCount[] = (rawSource.counts_by_year ?? [])
    .filter((y): y is { year: number; works_count: number; cited_by_count?: number } =>
      typeof y.year === "number" && typeof y.works_count === "number" && y.year <= currentYear
    )
    .map((y) => ({
      year: y.year,
      worksCount: y.works_count,
      citedByCount: y.cited_by_count ?? 0,
    }))
    .sort((a, b) => a.year - b.year);

  const yearly = allYearly.slice(-8);
  // Pass full history so start of an 8-year window isn't mistaken for a partial launch year
  const maxSpike = isJournal ? detectMaxVolumeSpike(allYearly, { currentYear }) : null;
  const signals: JournalIntegritySignal[] = [];

  if (isJournal && worksCount < 25) {
    signals.push({
      code: "LOW_INDEXED_VOLUME",
      severity: "info",
      summary: `Low indexed volume in OpenAlex (${worksCount} works); bibliometric rates and trends are not statistically reliable.`,
      evidence: `${rawSource.display_name} has ${worksCount} indexed works in OpenAlex.`,
      receiptUrl: rawSource.id,
    });
  }

  if (isJournal && retractionRatePer1000 !== null && retractedWorksCount !== null) {
    const denomLabel = useArticleDenominator
      ? "indexed articles/reviews (excluding paratext)"
      : "total indexed works";
    const retractionCaveat =
      "Elevated retraction counts can also reflect proactive editorial enforcement; low counts do not guarantee editorial rigor.";

    if (retractionRatePer1000 >= 15 && retractedWorksCount >= 10) {
      signals.push({
        code: "HIGH_RETRACTION_RATE",
        severity: "high_attention",
        summary: `High indexed retraction rate (${retractionRatePer1000} per 1,000 ${useArticleDenominator ? "articles/reviews" : "works"}).`,
        evidence: `${retractedWorksCount} retracted works out of ${denominatorCount.toLocaleString("en-US")} ${denomLabel} in OpenAlex. ${retractionCaveat}`,
        receiptUrl: retractionReceiptUrl,
      });
    } else if (retractionRatePer1000 >= 5 && retractedWorksCount >= 5) {
      const smallSampleNote =
        retractionRatePer1000 >= 15
          ? " Small retraction count (<10) kept at review_recommended to avoid small-sample noise."
          : "";
      signals.push({
        code: "ELEVATED_RETRACTION_RATE",
        severity: "review_recommended",
        summary: `Elevated indexed retraction rate (${retractionRatePer1000} per 1,000 ${useArticleDenominator ? "articles/reviews" : "works"}).`,
        evidence: `${retractedWorksCount} retracted works out of ${denominatorCount.toLocaleString("en-US")} ${denomLabel} in OpenAlex.${smallSampleNote} ${retractionCaveat}`,
        receiptUrl: retractionReceiptUrl,
      });
    }
  }

  if (isJournal && maxSpike) {
    const isMultiYear = maxSpike.toYear - maxSpike.fromYear > 1;
    signals.push({
      code: "VOLUME_SPIKE",
      severity: maxSpike.ratio >= 4 ? "high_attention" : "review_recommended",
      summary: isMultiYear
        ? `Sustained multi-year publication volume surge (${maxSpike.ratio}x from ${maxSpike.fromYear} to ${maxSpike.toYear}).`
        : `Sharp annual publication volume increase (${maxSpike.ratio}x from ${maxSpike.fromYear} to ${maxSpike.toYear}).`,
      evidence: `Annual indexed works rose from ${maxSpike.fromCount.toLocaleString("en-US")} (${maxSpike.fromYear}) to ${maxSpike.toCount.toLocaleString("en-US")} (${maxSpike.toYear}). Volume jumps can also reflect journal launches, mergers, or indexing backfill; verify publication history.`,
      receiptUrl: rawSource.id,
    });
  }

  if (rawSource.is_in_doaj) {
    const doajReceipt = rawSource.issn_l
      ? `https://doaj.org/toc/${encodeURIComponent(rawSource.issn_l)}`
      : rawSource.id;
    signals.push({
      code: "DOAJ_INDEXED",
      severity: "info",
      summary: "Recorded as indexed in DOAJ by OpenAlex (verify current status at doaj.org).",
      evidence: `${rawSource.display_name} carries is_in_doaj=true in OpenAlex (synced periodically from DOAJ; recently delisted journals may lag; DOAJ only indexes fully Open Access journals).`,
      receiptUrl: doajReceipt,
    });
  }

  return {
    query: cleanQuery,
    found: true,
    checkedAt,
    source: {
      id: rawSource.id,
      displayName: rawSource.display_name,
      issnL: rawSource.issn_l || undefined,
      issns: rawSource.issn ?? [],
      publisher: rawSource.host_organization_name || undefined,
      countryCode: rawSource.country_code || undefined,
      type: rawSource.type || undefined,
      homepageUrl: rawSource.homepage_url || undefined,
      isInDoaj: Boolean(rawSource.is_in_doaj),
      isOa: Boolean(rawSource.is_oa),
      worksCount,
      citedByCount: rawSource.cited_by_count ?? 0,
      hIndex: rawSource.summary_stats?.h_index,
      twoYearMeanCitedness: rawSource.summary_stats?.["2yr_mean_citedness"],
    },
    retractions: {
      retractedWorksCount,
      retractionRatePer1000,
      denominatorCount,
      denominatorKind,
      status: retractedWorksCount !== null ? "checked" : "unavailable",
      receiptUrl: retractedWorksCount !== null ? retractionReceiptUrl : undefined,
    },
    volumeTrend: {
      yearly,
      maxYearOverYearSpike: maxSpike,
    },
    signals,
    disclaimer: INTEGRITY_DISCLAIMER,
  };
}
