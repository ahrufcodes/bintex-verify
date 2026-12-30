/**
 * Objective Journal Health & Bibliometric Profile (OpenAlex Sources API)
 *
 * Reports verifiable bibliometric context for any journal (by ISSN, OpenAlex
 * Source ID, or journal name):
 *   - Indexing & open-access metadata (DOAJ, publisher, country, h-index)
 *   - Exact retracted-work count and retraction rate per 1,000 indexed works
 *   - Multi-year publication volume curve and sudden annual growth spikes
 *
 * Never accuses a journal of misconduct; every signal carries its exact counts
 * and OpenAlex API provenance for human review.
 */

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

const DEFAULT_USER_AGENT =
  "bintex-verify/0.2.0 (https://github.com/ahrufcodes/bintex-verify; mailto:support@bintex.life)";
const DEFAULT_MAILTO = "support@bintex.life";
const DEFAULT_TIMEOUT_MS = 8000;

export const INTEGRITY_DISCLAIMER =
  "Automated integrity signals surface objective metadata, bibliographic, statistical, or textual facts for human expert review. An anomaly may reflect an honest error, typography, field norms, or upstream registry lag rather than misconduct.";

interface OpenAlexSource {
  id?: string;
  display_name?: string;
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

function extractIssn(input: string): string | null {
  const m = input.trim().match(/\b(\d{4}-\d{3}[\dXx])\b/);
  return m ? m[1].toUpperCase() : null;
}

function extractOpenAlexSourceId(input: string): string | null {
  const m = input.trim().match(/(?:openalex\.org\/|^)(S\d{4,})$/i);
  return m ? m[1].toUpperCase() : null;
}

/** Detect sharp single-year output jumps (classic special-issue / hijacked-journal pattern). */
export function detectMaxVolumeSpike(
  yearly: JournalYearlyCount[]
): JournalVolumeSpike | null {
  const sorted = [...yearly].sort((a, b) => a.year - b.year);
  let best: JournalVolumeSpike | null = null;
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (curr.year !== prev.year + 1) continue;
    // Require meaningful baseline and absolute jump so tiny journals (5 -> 15) don't false-trigger
    if (prev.worksCount < 25 || curr.worksCount - prev.worksCount < 150) continue;
    const ratio = curr.worksCount / prev.worksCount;
    if (ratio >= 2.5 && (!best || ratio > best.ratio)) {
      best = {
        fromYear: prev.year,
        toYear: curr.year,
        fromCount: prev.worksCount,
        toCount: curr.worksCount,
        ratio: Number(ratio.toFixed(2)),
      };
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
      if (res.ok) rawSource = (await res.json()) as OpenAlexSource;
    } else {
      const res = await fetchImpl(
        `https://api.openalex.org/sources?search=${encodeURIComponent(cleanQuery)}&per_page=3&${authParams}`,
        { headers, signal: AbortSignal.timeout(timeoutMs) }
      );
      if (res.ok) {
        const json = (await res.json()) as { results?: OpenAlexSource[] };
        const items = json.results ?? [];
        const lowerQuery = cleanQuery.toLowerCase();
        rawSource =
          items.find((s) => s.display_name?.toLowerCase() === lowerQuery) ?? items[0] ?? null;
      }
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

  const shortId = rawSource.id.replace(/^https?:\/\/openalex\.org\//i, "");
  const worksCount = rawSource.works_count ?? 0;

  // Fetch exact count of retracted works in this journal from OpenAlex
  let retractedWorksCount: number | null = null;
  const retractionReceiptUrl = `https://api.openalex.org/works?filter=primary_location.source.id:${encodeURIComponent(
    shortId
  )},is_retracted:true&per_page=1`;
  try {
    const res = await fetchImpl(`${retractionReceiptUrl}&${authParams}`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const json = (await res.json()) as { meta?: { count?: number } };
      if (typeof json.meta?.count === "number") {
        retractedWorksCount = json.meta.count;
      }
    }
  } catch {
    retractedWorksCount = null;
  }

  const retractionRatePer1000 =
    retractedWorksCount !== null && worksCount > 0
      ? Number(((retractedWorksCount / worksCount) * 1000).toFixed(2))
      : null;

  const yearly: JournalYearlyCount[] = (rawSource.counts_by_year ?? [])
    .filter((y): y is { year: number; works_count: number; cited_by_count?: number } =>
      typeof y.year === "number" && typeof y.works_count === "number"
    )
    .map((y) => ({
      year: y.year,
      worksCount: y.works_count,
      citedByCount: y.cited_by_count ?? 0,
    }))
    .sort((a, b) => a.year - b.year)
    .slice(-8);

  const maxSpike = detectMaxVolumeSpike(yearly);
  const signals: JournalIntegritySignal[] = [];

  if (retractionRatePer1000 !== null && retractedWorksCount !== null) {
    if (retractionRatePer1000 >= 15 && retractedWorksCount >= 5) {
      signals.push({
        code: "HIGH_RETRACTION_RATE",
        severity: "high_attention",
        summary: `High indexed retraction rate (${retractionRatePer1000} per 1,000 works).`,
        evidence: `${retractedWorksCount} retracted works out of ${worksCount.toLocaleString("en-US")} total indexed works in OpenAlex.`,
        receiptUrl: retractionReceiptUrl,
      });
    } else if (retractionRatePer1000 >= 5 && retractedWorksCount >= 5) {
      signals.push({
        code: "ELEVATED_RETRACTION_RATE",
        severity: "review_recommended",
        summary: `Elevated indexed retraction rate (${retractionRatePer1000} per 1,000 works).`,
        evidence: `${retractedWorksCount} retracted works out of ${worksCount.toLocaleString("en-US")} total indexed works in OpenAlex.`,
        receiptUrl: retractionReceiptUrl,
      });
    }
  }

  if (maxSpike) {
    signals.push({
      code: "VOLUME_SPIKE",
      severity: maxSpike.ratio >= 4 ? "high_attention" : "review_recommended",
      summary: `Sharp annual publication volume increase (${maxSpike.ratio}x from ${maxSpike.fromYear} to ${maxSpike.toYear}).`,
      evidence: `Annual indexed works rose from ${maxSpike.fromCount.toLocaleString("en-US")} (${maxSpike.fromYear}) to ${maxSpike.toCount.toLocaleString("en-US")} (${maxSpike.toYear}).`,
      receiptUrl: rawSource.id,
    });
  }

  if (rawSource.is_in_doaj) {
    signals.push({
      code: "DOAJ_INDEXED",
      severity: "info",
      summary: "Indexed in the Directory of Open Access Journals (DOAJ).",
      evidence: `${rawSource.display_name} carries is_in_doaj=true in OpenAlex.`,
      receiptUrl: rawSource.id,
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
      receiptUrl: retractionReceiptUrl,
    },
    volumeTrend: {
      yearly,
      maxYearOverYearSpike: maxSpike,
    },
    signals,
    disclaimer: INTEGRITY_DISCLAIMER,
  };
}
