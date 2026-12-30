import type {
  ClaimAuditSummary,
  ClaimCentrality,
  ClaimVerdict,
  EvidenceConfidenceComponent,
  EvidenceConfidenceResult,
  Reference,
} from "./types.js";
import { claimReferences, sourceDomain } from "./source-provenance.js";

// ec-2.2.0: unresolved cited, material claims cannot receive a High label,
// even when many supported minor claims would otherwise dilute their weight.
export const EVIDENCE_CONFIDENCE_FORMULA_VERSION = "ec-2.2.0";

const CENTRALITY_WEIGHT: Record<ClaimCentrality, number> = {
  critical: 4,
  important: 2,
  supplementary: 1,
  synthesis: 0,
};

function verdictOf(status: string, verdict?: ClaimVerdict): ClaimVerdict {
  if (verdict) return verdict;
  if (status === "supported") return "SUPPORTED";
  if (status === "contradicted") return "REFUTED";
  return "NOT_ENOUGH_EVIDENCE";
}

function ratio(numerator: number, denominator: number): number {
  return denominator > 0 ? numerator / denominator : 0;
}

function roundedPercent(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 100);
}

/**
 * Deterministic and scale-invariant evidence confidence score.
 * Every claim contributes to both numerator and denominator through a fixed
 * centrality weight; padding unused references cannot inflate the score.
 */
export function computeEvidenceConfidence(input: {
  claimAudit: ClaimAuditSummary;
  references: Reference[];
  modelSelfRating?: number;
}): EvidenceConfidenceResult {
  const { claimAudit, references } = input;
  if (claimAudit.verifierAvailable === false || claimAudit.totalClaims === 0) {
    return {
      formulaVersion: EVIDENCE_CONFIDENCE_FORMULA_VERSION,
      status: "unavailable",
      score: null,
      level: "Unavailable",
      components: [],
      capsApplied: [
        claimAudit.totalClaims === 0
          ? "No factual claims were available for assessment."
          : "Semantic claim verification was unavailable.",
      ],
      modelSelfRating: input.modelSelfRating,
    };
  }

  let totalWeight = 0;
  let supportedWeight = 0;
  let citedWeight = 0;
  let verifiedCitationWeight = 0;
  let diverseSupportWeight = 0;
  let criticalWeight = 0;
  let criticalSupportedWeight = 0;
  let criticalRefuted = 0;
  let unreadableWeight = 0;
  let unresolvedMaterialClaims = 0;
  let citedClaims = 0;
  let unresolvedCitedClaims = 0;
  const capsApplied: string[] = [];
  let scoreCap = 100;

  for (const claim of claimAudit.claims) {
    const centrality = claim.centrality ?? "important";
    if (centrality === "synthesis") continue;
    const weight = CENTRALITY_WEIGHT[centrality];
    const unresolved =
      verdictOf(claim.status, claim.verdict) !== "SUPPORTED" ||
      claim.checked === false ||
      claim.sourceTextUnavailable === true;
    if (claim.cited ?? claim.citationNumbers.length > 0) {
      citedClaims++;
      if (unresolved) unresolvedCitedClaims++;
    }
    if (
      (centrality === "critical" || centrality === "important") &&
      (claim.cited ?? claim.citationNumbers.length > 0) &&
      unresolved
    ) {
      unresolvedMaterialClaims++;
    }
    if (claim.sourceTextUnavailable) {
      unreadableWeight += weight;
      continue;
    }
    const verdict =
      claim.checked === false
        ? "NOT_ENOUGH_EVIDENCE"
        : verdictOf(claim.status, claim.verdict);
    const refs = claimReferences(claim.citationNumbers, references);
    const cited = claim.cited ?? refs.length > 0;
    const verifiedRatio = ratio(
      refs.filter((reference) => reference.verified).length,
      refs.length
    );
    const domains = new Set(refs.map(sourceDomain).filter(Boolean));

    totalWeight += weight;
    if (cited) citedWeight += weight;
    verifiedCitationWeight += weight * verifiedRatio;

    if (verdict === "SUPPORTED") {
      supportedWeight += weight * (0.85 + 0.15 * verifiedRatio);
      if (domains.size >= 2) diverseSupportWeight += weight;
    }

    if (centrality === "critical") {
      criticalWeight += weight;
      if (verdict === "SUPPORTED") criticalSupportedWeight += weight;
      if (verdict === "REFUTED") criticalRefuted += 1;
    }
  }

  if (totalWeight === 0 && unreadableWeight === 0) {
    return {
      formulaVersion: EVIDENCE_CONFIDENCE_FORMULA_VERSION,
      status: "unavailable",
      score: null,
      level: "Unavailable",
      components: [],
      capsApplied: ["No factual claims were available for assessment."],
      modelSelfRating: input.modelSelfRating,
    };
  }

  if (criticalRefuted > 0) {
    capsApplied.push(
      `${criticalRefuted} critical claim${criticalRefuted === 1 ? " was" : "s were"} refuted by cited evidence (maximum 44).`
    );
    scoreCap = Math.min(scoreCap, 44);
  } else if (criticalWeight > 0) {
    const criticalUnsupported = 1 - criticalSupportedWeight / criticalWeight;
    if (criticalUnsupported >= 1 / 3) {
      capsApplied.push(
        "A third or more of critical-claim evidence is unsupported (maximum 74)."
      );
      scoreCap = Math.min(scoreCap, 74);
    }
  }

  if (unresolvedMaterialClaims > 0) {
    capsApplied.push(
      `${unresolvedMaterialClaims} cited material claim${unresolvedMaterialClaims === 1 ? " remains" : "s remain"} unresolved (maximum 74).`
    );
    scoreCap = Math.min(scoreCap, 74);
  }

  if (ratio(unresolvedCitedClaims, citedClaims) > 0.1) {
    capsApplied.push(
      "Fewer than 90% of cited factual claims have usable support (maximum 74)."
    );
    scoreCap = Math.min(scoreCap, 74);
  }

  const unreadableFraction = ratio(unreadableWeight, totalWeight + unreadableWeight);
  if (unreadableFraction > 0.25) {
    capsApplied.push(
      "Over a quarter of cited claim weight references sources with no inspectable text (maximum 74)."
    );
    scoreCap = Math.min(scoreCap, 74);
  }

  if (claimAudit.assessmentComplete === false) {
    const omittedCited = claimAudit.omittedCitedClaims ?? claimAudit.omittedClaims ?? 0;
    if (omittedCited > 0) {
      capsApplied.push(
        `${omittedCited} cited claim${omittedCited === 1 ? " was" : "s were"} not assessed (maximum 74).`
      );
      scoreCap = Math.min(scoreCap, 74);
    }
  }

  const support = ratio(supportedWeight, totalWeight);
  const coverage = ratio(citedWeight, totalWeight);
  const citationExistence = ratio(verifiedCitationWeight, totalWeight);
  const diversity = ratio(diverseSupportWeight, totalWeight);
  const components: EvidenceConfidenceComponent[] = [
    {
      key: "claimSupport",
      label: "Supported claims",
      value: roundedPercent(support),
      weight: 0.8,
      detail: "Centrality-weighted claims supported by their cited passages",
    },
    {
      key: "claimCoverage",
      label: "Citation coverage",
      value: roundedPercent(coverage),
      weight: 0.1,
      detail: "Centrality-weighted claims with at least one valid citation",
    },
    {
      key: "citationExistence",
      label: "References checked",
      value: roundedPercent(citationExistence),
      weight: 0.05,
      detail: "Claim-linked references whose PMID, DOI, or URL resolved",
    },
    {
      key: "sourceDiversity",
      label: "Source diversity",
      value: roundedPercent(diversity),
      weight: 0.05,
      detail: "Supported claim weight backed by at least two distinct domains",
    },
  ];

  let score = Math.round(
    100 * (0.8 * support + 0.1 * coverage + 0.05 * citationExistence + 0.05 * diversity)
  );
  score = Math.min(score, scoreCap);

  return {
    formulaVersion: EVIDENCE_CONFIDENCE_FORMULA_VERSION,
    status: "available",
    score,
    level: score >= 75 ? "High" : score >= 45 ? "Moderate" : "Low",
    components,
    capsApplied: Array.from(new Set(capsApplied)),
    modelSelfRating: input.modelSelfRating,
  };
}

/** Confidence score for bibliography-only deliverables without prose claims. */
export function computeSourcesConfidence(references: Reference[]): EvidenceConfidenceResult {
  const total = references.length;
  if (total === 0) {
    return {
      formulaVersion: `${EVIDENCE_CONFIDENCE_FORMULA_VERSION}+sources`,
      status: "unavailable",
      score: null,
      level: "Unavailable",
      components: [],
      capsApplied: ["No sources were found to verify."],
    };
  }
  const verified = references.filter((reference) => reference.verified).length;
  const domains = new Set(references.map(sourceDomain).filter(Boolean)).size;
  const existence = ratio(verified, total);
  const diversity = Math.min(1, domains / Math.min(total, 4));
  const components: EvidenceConfidenceComponent[] = [
    {
      key: "citationExistence",
      label: "Sources verified",
      value: roundedPercent(existence),
      weight: 0.8,
      detail: "References whose PMID, DOI, or URL resolved",
    },
    {
      key: "sourceDiversity",
      label: "Source diversity",
      value: roundedPercent(diversity),
      weight: 0.2,
      detail: "Distinct domains among the sources (four or more is full marks)",
    },
  ];
  const score = Math.round(100 * (0.8 * existence + 0.2 * diversity));
  return {
    formulaVersion: `${EVIDENCE_CONFIDENCE_FORMULA_VERSION}+sources`,
    status: "available",
    score,
    level: score >= 75 ? "High" : score >= 45 ? "Moderate" : "Low",
    components,
    capsApplied: [],
  };
}
