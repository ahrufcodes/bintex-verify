/**
 * Native Exa Search & Contents API integration (default web grounding backend).
 *
 * Uses Exa's REST endpoints directly over Node 20+ fetch (zero SDK bloat):
 *   - POST https://api.exa.ai/search    (neural/auto web & research search + highlights/text)
 *   - POST https://api.exa.ai/contents  (clean verbatim page text extraction for cited URLs)
 */

import { selectEvidenceExcerpt } from "./source-excerpts.js";
import { sourcePassages } from "./evidence-match.js";
import { cancelResponseBody, isSafePublicHttpUrl } from "./net-safety.js";

export interface ExaClientOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export type ExaSearchType = "auto" | "fast" | "neural" | "deep" | "deep-lite" | "lite";

export type ExaSearchCategory =
  | "company"
  | "research paper"
  | "news"
  | "pdf"
  | "github"
  | "tweet"
  | "personal site"
  | "linkedin profile"
  | "financial report";

export interface ExaSearchOptions extends ExaClientOptions {
  type?: ExaSearchType;
  numResults?: number;
  category?: ExaSearchCategory;
  includeDomains?: string[];
  excludeDomains?: string[];
  startPublishedDate?: string;
  endPublishedDate?: string;
  maxCharacters?: number;
  highlightQuery?: string;
  includeText?: boolean;
  includeHighlights?: boolean;
}

export interface ExaSearchResultItem {
  id: string;
  url: string;
  title: string;
  author?: string;
  publishedDate?: string;
  score?: number;
  text?: string;
  highlights?: string[];
  highlightScores?: number[];
}

export interface ExaSearchResponse {
  requestId?: string;
  resolvedSearchType?: string;
  results: ExaSearchResultItem[];
}

export interface ExaContentsOptions extends ExaClientOptions {
  maxCharacters?: number;
  highlightQuery?: string;
  highlightMaxCharacters?: number;
}

export interface ExaContentItem {
  url: string;
  title?: string;
  author?: string;
  publishedDate?: string;
  text?: string;
  highlights?: string[];
}

export interface ExaGroundedSource {
  number: number;
  url: string;
  title: string;
  author?: string;
  publishedDate?: string;
  score?: number;
  excerpt: string;
  highlights: string[];
  passages: Array<{ id: string; quote: string }>;
}

export interface ExaClaimGroundingResult {
  claim: string;
  provider: "exa";
  requestId?: string;
  resolvedSearchType?: string;
  sources: ExaGroundedSource[];
}

const DEFAULT_EXA_BASE_URL = "https://api.exa.ai";
const DEFAULT_EXA_TIMEOUT_MS = 12_000;
const EXA_CONTENTS_BATCH_SIZE = 25;

function clampPositiveInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export function resolveExaApiKey(options?: ExaClientOptions): string | undefined {
  const key = options?.apiKey ?? (typeof process !== "undefined" ? process.env?.EXA_API_KEY : undefined);
  return key && key.trim() ? key.trim() : undefined;
}

export function isExaConfigured(options?: ExaClientOptions): boolean {
  return Boolean(resolveExaApiKey(options));
}

function normalizeUrlKey(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    return parsed.href.replace(/\/+$/, "").toLowerCase();
  } catch {
    return raw.trim().replace(/\/+$/, "").toLowerCase();
  }
}

/**
 * Run a native Exa Search API call (`POST /search`) with extractive highlights
 * and/or clean page text for downstream claim verification.
 */
export async function exaSearch(
  query: string,
  options: ExaSearchOptions = {}
): Promise<ExaSearchResponse> {
  const apiKey = resolveExaApiKey(options);
  if (!apiKey) {
    throw new Error("EXA_API_KEY is required for Exa Search. Set EXA_API_KEY or pass { apiKey }.");
  }
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    throw new Error("Exa search query must be non-empty.");
  }

  const baseUrl = (options.baseUrl || DEFAULT_EXA_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = clampPositiveInt(options.timeoutMs, DEFAULT_EXA_TIMEOUT_MS, 500, 120_000);
  const fetchImpl = options.fetchFn ?? fetch;

  const includeHighlights = options.includeHighlights !== false;
  const includeText = options.includeText !== false;
  const maxCharacters = clampPositiveInt(options.maxCharacters, 3000, 100, 50_000);

  const contents: Record<string, unknown> = {};
  if (includeText) {
    contents.text = { maxCharacters };
  }
  if (includeHighlights) {
    contents.highlights = {
      query: options.highlightQuery || cleanQuery,
      maxCharacters: Math.min(1200, maxCharacters),
    };
  }

  const body: Record<string, unknown> = {
    query: cleanQuery,
    type: options.type ?? "auto",
    numResults: clampPositiveInt(options.numResults, 5, 1, 25),
  };
  if (Object.keys(contents).length > 0) body.contents = contents;
  if (options.category) body.category = options.category;
  if (options.includeDomains?.length) body.includeDomains = options.includeDomains;
  if (options.excludeDomains?.length) body.excludeDomains = options.excludeDomains;
  if (options.startPublishedDate) body.startPublishedDate = options.startPublishedDate;
  if (options.endPublishedDate) body.endPublishedDate = options.endPublishedDate;

  const res = await fetchImpl(`${baseUrl}/search`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-api-key": apiKey,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Exa Search API failed (${res.status}): ${errText.slice(0, 240)}`);
  }

  const rawJson = (await res.json()) as {
    requestId?: string;
    resolvedSearchType?: string;
    results?: Array<Record<string, unknown>>;
  } | null;
  const json = rawJson && typeof rawJson === "object" ? rawJson : {};

  const results: ExaSearchResultItem[] = (Array.isArray(json.results) ? json.results : [])
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"))
    .map((row) => ({
      id: String(row.id || row.url || ""),
      url: String(row.url || ""),
      title: String(row.title || row.url || "").trim(),
      author: typeof row.author === "string" && row.author.trim() ? row.author.trim() : undefined,
      publishedDate:
        typeof row.publishedDate === "string" && row.publishedDate.trim()
          ? row.publishedDate.trim()
          : undefined,
      score: typeof row.score === "number" ? row.score : undefined,
      text: typeof row.text === "string" && row.text.trim() ? row.text.trim() : undefined,
      highlights: Array.isArray(row.highlights)
        ? row.highlights.filter((h): h is string => typeof h === "string" && h.trim().length > 0)
        : undefined,
      highlightScores: Array.isArray(row.highlightScores)
        ? row.highlightScores.filter((n): n is number => typeof n === "number")
        : undefined,
    }))
    .filter((item) => Boolean(item.url));

  return {
    requestId: json.requestId,
    resolvedSearchType: json.resolvedSearchType,
    results,
  };
}

/**
 * Fetch clean verbatim page text for one or more public HTTP(S) URLs via Exa
 * Contents API (`POST /contents`), batching in chunks of 25 and filtering out
 * private/loopback URLs. Returns results indexed by exact and normalized URL.
 */
export async function exaGetContents(
  urls: string[],
  options: ExaContentsOptions = {}
): Promise<Map<string, ExaContentItem>> {
  const out = new Map<string, ExaContentItem>();
  const apiKey = resolveExaApiKey(options);
  if (!apiKey || urls.length === 0) return out;

  const cleanUrls = Array.from(new Set(urls.filter((u) => isSafePublicHttpUrl(u))));
  if (cleanUrls.length === 0) return out;

  const baseUrl = (options.baseUrl || DEFAULT_EXA_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = clampPositiveInt(options.timeoutMs, DEFAULT_EXA_TIMEOUT_MS, 500, 120_000);
  const maxCharacters = clampPositiveInt(options.maxCharacters, 4000, 100, 50_000);
  const highlightMaxCharacters = clampPositiveInt(
    options.highlightMaxCharacters,
    1200,
    100,
    20_000
  );
  const fetchImpl = options.fetchFn ?? fetch;

  const batches: string[][] = [];
  for (let i = 0; i < cleanUrls.length; i += EXA_CONTENTS_BATCH_SIZE) {
    batches.push(cleanUrls.slice(i, i + EXA_CONTENTS_BATCH_SIZE));
  }

  for (const batchUrls of batches) {
    const body: Record<string, unknown> = {
      urls: batchUrls,
      text: { maxCharacters },
    };
    if (options.highlightQuery) {
      body.highlights = {
        query: options.highlightQuery,
        maxCharacters: highlightMaxCharacters,
      };
    }

    try {
      const res = await fetchImpl(`${baseUrl}/contents`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-api-key": apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        await cancelResponseBody(res);
        continue;
      }
      const rawJson = (await res.json()) as { results?: Array<Record<string, unknown>> } | null;
      const rows = rawJson && Array.isArray(rawJson.results) ? rawJson.results : [];
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        const url = typeof row.url === "string" ? row.url.trim() : "";
        if (!url) continue;
        const item: ExaContentItem = {
          url,
          title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : undefined,
          author:
            typeof row.author === "string" && row.author.trim() ? row.author.trim() : undefined,
          publishedDate:
            typeof row.publishedDate === "string" && row.publishedDate.trim()
              ? row.publishedDate.trim()
              : undefined,
          text: typeof row.text === "string" && row.text.trim() ? row.text.trim() : undefined,
          highlights: Array.isArray(row.highlights)
            ? row.highlights.filter(
                (h): h is string => typeof h === "string" && h.trim().length > 0
              )
            : undefined,
        };
        out.set(url, item);
        out.set(normalizeUrlKey(url), item);
      }
    } catch {
      // Graceful degradation: callers fall back to scholarly APIs or direct HTTP
    }
  }
  return out;
}

/** Lookup helper matching exact or trailing-slash/fragment-normalized URL keys. */
export function findExaContent(
  contents: Map<string, ExaContentItem>,
  url: string | undefined | null
): ExaContentItem | undefined {
  if (!url || contents.size === 0) return undefined;
  return contents.get(url) ?? contents.get(normalizeUrlKey(url));
}

/**
 * Ground a factual claim directly against the live web / research papers using
 * Exa Search + Contents, returning numbered verbatim passages ready for
 * human inspection or `validateEvidenceMatch`.
 */
export async function groundClaimWithExa(
  claim: string,
  options: ExaSearchOptions = {}
): Promise<ExaClaimGroundingResult> {
  const response = await exaSearch(claim, {
    type: options.type ?? "auto",
    numResults: options.numResults ?? 5,
    includeText: true,
    includeHighlights: true,
    highlightQuery: claim,
    maxCharacters: options.maxCharacters ?? 3000,
    ...options,
  });

  const excerptLimit = clampPositiveInt(options.maxCharacters, 2400, 100, 50_000);
  const sources: ExaGroundedSource[] = response.results.map((item, idx) => {
    const number = idx + 1;
    const rawText = item.text || (item.highlights ?? []).join("\n\n");
    const excerpt = rawText ? selectEvidenceExcerpt(rawText, claim, excerptLimit) : "";
    return {
      number,
      url: item.url,
      title: item.title,
      author: item.author,
      publishedDate: item.publishedDate,
      score: item.score,
      excerpt,
      highlights: item.highlights ?? [],
      passages: sourcePassages(number, excerpt),
    };
  });

  return {
    claim,
    provider: "exa",
    requestId: response.requestId,
    resolvedSearchType: response.resolvedSearchType,
    sources,
  };
}
