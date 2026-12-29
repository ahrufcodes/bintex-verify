/**
 * Batch Citation & Reference Verifier
 *
 * Verifies PMIDs in batched PubMed eSummary calls, checks DOIs directly against
 * the DOI handle registry, resolves web URLs (with scholarly HTTP 403 fallback
 * to OpenAlex/CrossRef title->DOI lookup and optional Exa Contents rescue).
 */

import type { Finding, FindingVerification, Reference } from "./types.js";
import {
  exaGetContents,
  findExaContent,
  isExaConfigured,
  type ExaClientOptions,
} from "./exa.js";

interface PubMedSummaryResult {
  result?: {
    uids?: string[];
    [pmid: string]: unknown;
  };
}

const PMID_BATCH_SIZE = 150;
const URL_VERIFY_TIMEOUT_MS = 5000;
const URL_VERIFY_CONCURRENCY = 4;
const URL_VERIFY_BUDGET_MS = 20_000;
const DEFAULT_USER_AGENT =
  "bintex-verify/0.1.0 (https://github.com/ahrufcodes/bintex-verify; mailto:support@bintex.life)";

async function verifyPMIDChunk(pmids: string[]): Promise<Set<string>> {
  const verified = new Set<string>();
  try {
    const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${pmids.join(",")}&retmode=json`;
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return verified;
    const data = (await response.json()) as PubMedSummaryResult;
    if (data.result?.uids) {
      for (const uid of data.result.uids) {
        const entry = data.result[uid] as Record<string, unknown> | undefined;
        if (entry && !entry.error) verified.add(uid);
      }
    }
  } catch {
    // Fail closed — never falsely verify on outage
  }
  return verified;
}

export async function batchVerifyPMIDs(pmids: string[]): Promise<Set<string>> {
  if (pmids.length === 0) return new Set();
  const chunks: string[][] = [];
  for (let i = 0; i < pmids.length; i += PMID_BATCH_SIZE) {
    chunks.push(pmids.slice(i, i + PMID_BATCH_SIZE));
  }
  const results = await Promise.all(chunks.map(verifyPMIDChunk));
  const verified = new Set<string>();
  for (const set of results) {
    for (const pmid of set) verified.add(pmid);
  }
  return verified;
}

const PMID_REGEX = /(?:PMID[:\s]*)?(\d{7,9})/gi;

function extractPMIDs(finding: Finding): string[] {
  const pmids = new Set<string>();
  for (const ev of finding.evidence) {
    if (ev.url) {
      const pubmedMatch = ev.url.match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/);
      if (pubmedMatch) pmids.add(pubmedMatch[1]);
    }
    for (const match of ev.content.matchAll(PMID_REGEX)) {
      pmids.add(match[1]);
    }
  }
  if (finding.metadata?.pmid) {
    pmids.add(String(finding.metadata.pmid));
  }
  return Array.from(pmids);
}

function scoreEvidenceStrength(
  verifiedCount: number,
  totalCount: number,
  hasPeerReviewed: boolean
): { strength: FindingVerification["evidenceStrength"]; trustScore: number } {
  if (verifiedCount >= 3 && hasPeerReviewed) {
    return { strength: "strong", trustScore: Math.min(95, 70 + verifiedCount * 5) };
  }
  if (verifiedCount >= 1) {
    return { strength: "moderate", trustScore: Math.min(75, 40 + verifiedCount * 15) };
  }
  if (totalCount > 0) {
    return { strength: "weak", trustScore: 25 };
  }
  return { strength: "unverified", trustScore: 10 };
}

/** The DOI inside a doi.org / dx.doi.org URL, doi: string, or arXiv URL/ID, or null. */
export function extractDoi(url: string | undefined | null): string | null {
  if (!url) return null;
  const m = url.match(/(?:doi\.org\/|doi:)(10\.\d{4,9}\/[^\s"#?]+)/i);
  if (m) return m[1].replace(/[.,;)]+$/, "");
  const arxiv = url.match(/arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})(?:v\d+)?/i);
  if (arxiv) return `10.48550/arXiv.${arxiv[1]}`;
  return null;
}

async function doiExists(doi: string): Promise<boolean> {
  try {
    const response = await fetch(
      `https://doi.org/api/handles/${encodeURIComponent(doi)}`,
      {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(URL_VERIFY_TIMEOUT_MS),
      }
    );
    if (!response.ok) return false;
    const json = (await response.json()) as { responseCode?: number };
    return json.responseCode === 1;
  } catch {
    return false;
  }
}

const SCHOLARLY_SOURCES = new Set([
  "pubmed",
  "openalex",
  "semantic_scholar",
  "arxiv",
  "crossref",
  "biorxiv",
  "medrxiv",
  "europepmc",
]);

function titlesRoughlyEqual(
  a: string | undefined | null,
  b: string | undefined | null
): boolean {
  const norm = (s: string | undefined | null) =>
    (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (Math.min(na.length, nb.length) >= 24 && (na.includes(nb) || nb.includes(na))) {
    return true;
  }
  const ta = new Set(na.split(/\s+/).filter((w) => w.length >= 3));
  const tb = new Set(nb.split(/\s+/).filter((w) => w.length >= 3));
  if (ta.size < 3 || tb.size < 3) return false;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared++;
  return shared / Math.max(ta.size, tb.size) >= 0.8;
}

async function resolveScholarlyDoiFallback(title: string): Promise<string | null> {
  const trimmed = title.trim().slice(0, 200);
  if (trimmed.length < 24) return null;
  const headers = { "User-Agent": DEFAULT_USER_AGENT, Accept: "application/json" };
  try {
    const key = typeof process !== "undefined" ? process.env?.OPENALEX_API_KEY : undefined;
    const oaUrl =
      `https://api.openalex.org/works?filter=title.search:${encodeURIComponent(trimmed)}&per_page=1` +
      `&select=display_name,doi&mailto=support@bintex.life${
        key ? `&api_key=${encodeURIComponent(key)}` : ""
      }`;
    const res = await fetch(oaUrl, {
      headers,
      signal: AbortSignal.timeout(URL_VERIFY_TIMEOUT_MS),
    });
    if (res.ok) {
      const json = (await res.json()) as {
        results?: Array<{ display_name?: string; doi?: string }>;
      };
      const hit = json.results?.[0];
      const doi = hit?.doi ? extractDoi(hit.doi) : null;
      if (hit && doi && titlesRoughlyEqual(trimmed, hit.display_name)) return doi;
    }
  } catch {
    // Fall through to CrossRef
  }
  try {
    const crUrl = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(
      trimmed
    )}&rows=1&mailto=support@bintex.life`;
    const res = await fetch(crUrl, {
      headers,
      signal: AbortSignal.timeout(URL_VERIFY_TIMEOUT_MS),
    });
    if (res.ok) {
      const json = (await res.json()) as {
        message?: { items?: Array<{ title?: string[]; DOI?: string }> };
      };
      const hit = json.message?.items?.[0];
      if (hit?.DOI && titlesRoughlyEqual(trimmed, hit.title?.[0])) return hit.DOI.trim();
    }
  } catch {
    // Unreachable
  }
  return null;
}

async function urlResolves(url: string): Promise<{ ok: boolean; blocked: boolean }> {
  const attempt = async (method: "HEAD" | "GET"): Promise<Response> =>
    fetch(url, {
      method,
      redirect: "follow",
      signal: AbortSignal.timeout(URL_VERIFY_TIMEOUT_MS),
    });
  try {
    let response = await attempt("HEAD");
    if (response.status === 405 || response.status === 501) {
      response = await attempt("GET");
    }
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, blocked: false };
    }
    const blocked =
      response.status === 401 || response.status === 403 || response.status === 406;
    return { ok: false, blocked };
  } catch {
    return { ok: false, blocked: false };
  }
}

export interface VerifyReferencesOptions {
  useExa?: boolean;
  exa?: ExaClientOptions;
  concurrency?: number;
  budgetMs?: number;
}

/**
 * Stamp each reference with an honest `verified` flag and `verifiedBy` provenance:
 *   - "pubmed" : verified via batched NCBI PubMed eSummary
 *   - "doi"    : verified via doi.org handle registry (or scholarly 403 title->DOI rescue)
 *   - "url"    : HTTP 2xx resolution
 *   - "exa"    : verified via Exa Contents when HTTP probing is bot-blocked
 */
export async function verifyReferences(
  references: Reference[],
  options: VerifyReferencesOptions = {}
): Promise<Reference[]> {
  const pmids = references
    .map((ref) => ref.pmid)
    .filter((pmid): pmid is string => Boolean(pmid));
  const pendingPMIDs = batchVerifyPMIDs(Array.from(new Set(pmids)));

  const seenTargets = new Set<string>();
  const urlTargets = references.filter((ref) => {
    if (ref.pmid || !ref.url) return false;
    const doi = ref.doi || extractDoi(ref.url);
    const key = doi ? `doi:${doi}` : `url:${ref.url}`;
    if (seenTargets.has(key)) return false;
    seenTargets.add(key);
    return true;
  });

  const deadline = Date.now() + (options.budgetMs ?? URL_VERIFY_BUDGET_MS);
  const urlVerified = new Map<string, boolean>();
  const doiVerified = new Map<string, boolean>();
  const titleDoiFallback = new Map<string, string>();
  const blockedUrls: string[] = [];
  let cursor = 0;

  const maxConcurrency = options.concurrency ?? URL_VERIFY_CONCURRENCY;
  const urlWorkerLimit =
    pmids.length > 0 ? Math.max(1, maxConcurrency - 1) : maxConcurrency;

  const workers = Array.from(
    { length: Math.min(urlWorkerLimit, urlTargets.length) },
    async () => {
      while (cursor < urlTargets.length && Date.now() < deadline) {
        const target = urlTargets[cursor++];
        if (!target.url) continue;
        const doi = target.doi || extractDoi(target.url);
        if (doi) {
          if (!doiVerified.has(doi)) doiVerified.set(doi, await doiExists(doi));
          continue;
        }
        if (urlVerified.has(target.url)) continue;
        const probe = await urlResolves(target.url);
        urlVerified.set(target.url, probe.ok);
        if (!probe.ok && probe.blocked) {
          if (
            SCHOLARLY_SOURCES.has((target.source || "").toLowerCase()) &&
            target.title &&
            target.title.trim().length >= 24 &&
            Date.now() < deadline
          ) {
            const resolvedDoi = await resolveScholarlyDoiFallback(target.title);
            if (resolvedDoi) {
              titleDoiFallback.set(target.url, resolvedDoi);
              continue;
            }
          }
          blockedUrls.push(target.url);
        }
      }
    }
  );

  const [verifiedPMIDs] = await Promise.all([pendingPMIDs, Promise.all(workers)]);

  // Optional Exa Contents rescue for bot-blocked web URLs
  const exaVerifiedUrls = new Set<string>();
  const useExa = options.useExa !== false && isExaConfigured(options.exa);
  if (useExa && blockedUrls.length > 0 && Date.now() < deadline) {
    const contents = await exaGetContents(blockedUrls, {
      ...options.exa,
      maxCharacters: 600,
    });
    for (const url of blockedUrls) {
      const hit = findExaContent(contents, url);
      if (hit && (hit.text || hit.title)) exaVerifiedUrls.add(url);
    }
  }

  return references.map((ref) => {
    if (ref.pmid && verifiedPMIDs.has(ref.pmid)) {
      return { ...ref, verified: true, verifiedBy: "pubmed" as const };
    }
    const doi = !ref.pmid ? ref.doi || extractDoi(ref.url) : null;
    if (doi && doiVerified.get(doi) === true) {
      return { ...ref, verified: true, verifiedBy: "doi" as const };
    }
    if (!ref.pmid && !doi && ref.url && urlVerified.get(ref.url) === true) {
      return { ...ref, verified: true, verifiedBy: "url" as const };
    }
    if (!ref.pmid && !doi && ref.url && titleDoiFallback.has(ref.url)) {
      return { ...ref, verified: true, verifiedBy: "doi" as const };
    }
    if (!ref.pmid && !doi && ref.url && exaVerifiedUrls.has(ref.url)) {
      return { ...ref, verified: true, verifiedBy: "exa" as const };
    }
    return { ...ref, verified: false, verifiedBy: null };
  });
}

/** Batch-verify PMIDs attached to findings and score evidence strength. */
export async function verifyCitations(findings: Finding[]): Promise<Finding[]> {
  const findingPMIDs = new Map<string, string[]>();
  const allPMIDs = new Set<string>();

  for (const finding of findings) {
    const pmids = extractPMIDs(finding);
    findingPMIDs.set(finding.id, pmids);
    for (const pmid of pmids) allPMIDs.add(pmid);
  }

  const verifiedPMIDs = await batchVerifyPMIDs(Array.from(allPMIDs));

  return findings.map((finding) => {
    const pmids = findingPMIDs.get(finding.id) || [];
    const verified = pmids.filter((p) => verifiedPMIDs.has(p));
    const unverified = pmids.filter((p) => !verifiedPMIDs.has(p));
    const flags = unverified.map((pmid) => `PMID ${pmid} not found in PubMed`);
    const hasPeerReviewed =
      verified.length > 0 ||
      finding.evidence.some(
        (ev) => ev.source === "pubmed" || ev.sourceLabel.toLowerCase().includes("pubmed")
      );
    const { strength, trustScore } = scoreEvidenceStrength(
      verified.length,
      pmids.length,
      hasPeerReviewed
    );
    return {
      ...finding,
      verification: {
        citationsVerified: verified.length,
        citationsTotal: pmids.length,
        evidenceStrength: strength,
        trustScore,
        flags,
      },
    };
  });
}
