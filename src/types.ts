/**
 * Core standalone types for bintex-verify.
 * Zero framework or cloud-provider dependencies.
 */

export interface FindingEvidence {
  source: string;
  sourceLabel: string;
  content: string;
  url?: string;
  confidence: number;
  title?: string;
}

export interface FindingVerification {
  citationsVerified: number;
  citationsTotal: number;
  evidenceStrength: "strong" | "moderate" | "weak" | "unverified";
  trustScore: number;
  flags: string[];
}

export interface Finding {
  id: string;
  type: string;
  title: string;
  description: string;
  evidence: FindingEvidence[];
  score: number;
  metadata?: Record<string, unknown>;
  verification?: FindingVerification;
}

export interface Reference {
  id: string;
  source: string;
  title: string;
  authors?: string;
  journal?: string;
  year?: string;
  url?: string;
  pmid?: string;
  doi?: string;
  verified?: boolean;
  verifiedBy?: "pubmed" | "doi" | "url" | "exa" | null;
}

export interface StructuredCitation {
  id: string;
  number: number;
  title: string;
  authors?: string;
  journal?: string;
  year?: string;
  pmid?: string;
  doi?: string;
  url?: string;
  citeKey?: string;
}

export interface SectionCitationAudit {
  sectionId: string;
  total: number;
  inRange: number;
  outOfRange: number;
  outOfRangeNumbers: number[];
  inScope: number;
  outOfScope: number;
  outOfScopeNumbers: number[];
}

export interface CitationAuditSummary {
  totalCitations: number;
  inRange: number;
  outOfRange: number;
  inScope: number;
  outOfScope: number;
  scopeRatio: number;
  flags: string[];
}

export type ClaimSupportStatus = "supported" | "contradicted" | "uncertain";
export type ClaimVerdict = "SUPPORTED" | "REFUTED" | "NOT_ENOUGH_EVIDENCE";
export type ClaimCentrality = "critical" | "important" | "supplementary" | "synthesis";

export type EvidenceMatchDimension =
  | "subject"
  | "authority"
  | "time"
  | "population"
  | "conditions";

export interface EvidenceMatchCheck {
  status: "matched" | "mismatched" | "unknown" | "not_applicable";
  claimScope: string;
  sourceScope: string;
}

export interface ClaimEvidenceMatch {
  version: 1;
  checks: Record<EvidenceMatchDimension, EvidenceMatchCheck>;
  passages: Array<{ citationNumber: number; quote: string }>;
  relationshipReview?: {
    claim: string;
    relationships: Array<{
      claimRelationship: string;
      scopeRestrictions?: Array<{
        sourceQuote: string;
        reportQuote: string | null;
        condition?: string;
      }>;
      sourceRelationship: string;
      relation: "entailed" | "contradicted" | "unknown";
      counterQuote?: { citationNumber: number; quote: string };
      passages: Array<{ citationNumber: number; quote: string }>;
    }>;
  };
  assertions?: Array<{
    text: string;
    relation: "entailed" | "contradicted" | "unknown";
    claimType: "source_description" | "world_fact";
    basis:
      | "statement"
      | "measurement"
      | "calculation"
      | "example"
      | "unmeasured"
      | "unreported";
    explanation: string;
    passages: Array<{ citationNumber: number; quote: string }>;
    counterQuote?: { citationNumber: number; quote: string };
  }>;
}

export interface ClaimVerification {
  id: string;
  sectionId: string;
  claim: string;
  citationNumbers: number[];
  status: ClaimSupportStatus;
  verdict?: ClaimVerdict;
  centrality?: ClaimCentrality;
  cited?: boolean;
  sourceTextUnavailable?: boolean;
  checked?: boolean;
  sourceDomains?: string[];
  confidence: number;
  reason: string;
  evidenceMatch?: ClaimEvidenceMatch;
  anchorText?: string;
  anchorPlain?: string;
}

export interface ClaimAuditSummary {
  totalClaims: number;
  supported: number;
  contradicted: number;
  uncertain: number;
  supportRatio: number;
  claims: ClaimVerification[];
  flags: string[];
  verifierAvailable?: boolean;
  uncited?: number;
  unchecked?: number;
  totalExtractedClaims?: number;
  assessedClaims?: number;
  omittedClaims?: number;
  omittedCitedClaims?: number;
  assessmentComplete?: boolean;
}

export interface EvidenceConfidenceComponent {
  key: "claimSupport" | "claimCoverage" | "citationExistence" | "sourceDiversity";
  label: string;
  value: number;
  weight: number;
  detail: string;
}

export interface EvidenceConfidenceResult {
  formulaVersion: string;
  status: "available" | "unavailable";
  score: number | null;
  level: "High" | "Moderate" | "Low" | "Unavailable";
  components: EvidenceConfidenceComponent[];
  capsApplied: string[];
  modelSelfRating?: number;
}
