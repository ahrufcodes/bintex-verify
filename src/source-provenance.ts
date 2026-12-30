import type { Reference } from "./types.js";
import { extractDoiFromText } from "./bibliographic-audit.js";

const COMMON_TWO_PART_SUFFIXES = new Set([
  "ac.uk", "co.uk", "gov.uk", "org.uk",
  "com.au", "edu.au", "gov.au", "org.au",
  "co.jp", "co.nz", "com.br", "com.cn", "com.ng", "co.za",
]);

export function registrableDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  const labels = host.split(".").filter(Boolean);
  if (labels.length <= 2) return host;
  const suffix = labels.slice(-2).join(".");
  return COMMON_TWO_PART_SUFFIXES.has(suffix)
    ? labels.slice(-3).join(".")
    : suffix;
}

/**
 * Host-level provenance, deliberately not a credibility classifier.
 * Uses DOI registrant prefix (e.g. 10.1016 = Elsevier) and PubMed journal
 * names so distinct academic sources do not collapse onto doi.org or pubmed.
 */
export function sourceDomain(reference: Reference): string | undefined {
  if (reference.pmid) {
    const journal = (reference.journal || "").trim().toLowerCase();
    return journal ? `journal:${journal}` : "pubmed.ncbi.nlm.nih.gov";
  }
  const doiSource = reference.doi || reference.url;
  if (doiSource) {
    const extracted = extractDoiFromText(doiSource);
    const prefix = extracted?.match(/^(10\.\d{4,9})\//)?.[1];
    if (prefix) return `doi:${prefix}`;
  }
  if (!reference.url) return undefined;
  try {
    return registrableDomain(new URL(reference.url).hostname);
  } catch {
    return undefined;
  }
}

export function claimReferences(
  citationNumbers: number[],
  references: Reference[]
): Reference[] {
  return Array.from(new Set(citationNumbers))
    .map((number) => references[number - 1])
    .filter((reference): reference is Reference => Boolean(reference));
}
