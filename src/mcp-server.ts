/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP server for bintex-verify.
 *
 * Compatible with Claude Code, Cursor, Codex, Goose, Antigravity, and any
 * Model Context Protocol client over stdio.
 */

import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { auditSingleReference } from "./bibliographic-audit.js";
import { runCitationCheck } from "./citation-checker.js";
import { bibTeXToStructuredCitations, normalizeLatexDocument } from "./document-parsers.js";
import { computeEvidenceConfidence } from "./evidence-confidence.js";
import { validateEvidenceMatch, type EvidenceSourceInput } from "./evidence-match.js";
import { groundClaimWithExa, type ExaSearchCategory } from "./exa.js";
import { scanIntegrityFingerprints } from "./integrity-fingerprints.js";
import { auditJournal } from "./journal-audit.js";
import { auditPaperIntegrity } from "./paper-integrity.js";
import { auditStatisticalReporting, checkGrim } from "./statistical-forensics.js";
import type { ClaimAuditSummary, ClaimVerdict, Reference } from "./types.js";
import { PACKAGE_VERSION } from "./version.js";

const SERVER_INFO = {
  name: "bintex-verify",
  version: PACKAGE_VERSION,
};

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const VALID_EXA_CATEGORIES: ExaSearchCategory[] = [
  "company",
  "research paper",
  "news",
  "pdf",
  "github",
  "tweet",
  "personal site",
  "linkedin profile",
  "financial report",
];
const EXA_CATEGORY_SET = new Set<string>(VALID_EXA_CATEGORIES);
const VALID_DOC_FORMATS = new Set(["markdown", "text", "latex", "bibtex"]);
const VALID_VERDICTS = new Set<ClaimVerdict>(["SUPPORTED", "REFUTED", "NOT_ENOUGH_EVIDENCE"]);

const SCOPE_CHECK_SCHEMA = {
  type: "object",
  properties: {
    status: {
      type: "string",
      enum: ["matched", "mismatched", "unknown", "not_applicable"],
    },
    claimScope: { type: "string" },
    sourceScope: { type: "string" },
  },
  required: ["status", "claimScope", "sourceScope"],
};

export const MCP_TOOLS = [
  {
    name: "audit_reference",
    description:
      "Audit a single citation string, DOI, PMID, or web URL against CrossRef, OpenAlex, PubMed, and (when EXA_API_KEY is set) Exa Contents. Detects hallucinated papers, mistyped DOIs/PMIDs, and year/author/venue drift, returning a 1-click canonical fix.",
    inputSchema: {
      type: "object",
      properties: {
        reference: {
          type: "string",
          description: "Raw citation string, DOI, PMID, or URL to audit.",
        },
        useExa: {
          type: "boolean",
          description:
            "Use Exa Contents for web references when EXA_API_KEY is configured (default: true).",
        },
      },
      required: ["reference"],
    },
  },
  {
    name: "verify_document",
    description:
      "Run a two-tier citation and claim audit on a Markdown, plain-text, LaTeX (with optional BibTeX), or standalone BibTeX manuscript. Checks bibliography entries against CrossRef/OpenAlex/PubMed/Exa, catches orphan inline citations, and extracts verbatim source excerpts.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Full manuscript text (Markdown, plain text, LaTeX, or BibTeX).",
        },
        format: {
          type: "string",
          enum: ["markdown", "text", "latex", "bibtex"],
          description: "Input format (default: markdown).",
        },
        bibtex: {
          type: "string",
          description: "Optional BibTeX (.bib) contents when format is latex.",
        },
        checkClaims: {
          type: "boolean",
          description:
            "Extract inline cited claims and hydrate verbatim excerpts (default: true; ignored for bibtex).",
        },
        maxReferences: {
          type: "integer",
          minimum: 0,
          maximum: 200,
          description: "Maximum references to audit (default: 25).",
        },
        maxClaims: {
          type: "integer",
          minimum: 0,
          maximum: 200,
          description: "Maximum cited claims to audit (default: 20).",
        },
        useExa: {
          type: "boolean",
          description:
            "Use Exa Contents to hydrate web sources when EXA_API_KEY is set (default: true).",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "ground_claim",
    description:
      "Ground a factual or research claim directly against the live web and research papers using native Exa Search & Contents (requires EXA_API_KEY), returning numbered verbatim passages ready for citation or proof checking.",
    inputSchema: {
      type: "object",
      properties: {
        claim: {
          type: "string",
          description: "The factual claim to ground against live sources.",
        },
        numResults: {
          type: "integer",
          minimum: 1,
          maximum: 15,
          description: "Number of Exa sources to retrieve (1-15, default: 5).",
        },
        category: {
          type: "string",
          enum: VALID_EXA_CATEGORIES,
          description:
            'Optional Exa category (e.g. "research paper", "news", "company", "github", "pdf").',
        },
        includeDomains: {
          type: "array",
          items: { type: "string" },
          description: "Optional domain allowlist.",
        },
      },
      required: ["claim"],
    },
  },
  {
    name: "validate_evidence_match",
    description:
      "Deterministically validate a structured claim proof (verbatim source passages, ordered assertion spans, and five-dimension scope checks). Strictly monotonic: invalid proofs downgrade to NOT_ENOUGH_EVIDENCE and never upgrade.",
    inputSchema: {
      type: "object",
      properties: {
        evidenceMatch: {
          type: "object",
          description:
            "Structured proof containing five-dimension `checks`, verbatim `passages`, and optional ordered `assertions`.",
          properties: {
            checks: {
              type: "object",
              properties: {
                subject: SCOPE_CHECK_SCHEMA,
                authority: SCOPE_CHECK_SCHEMA,
                time: SCOPE_CHECK_SCHEMA,
                population: SCOPE_CHECK_SCHEMA,
                conditions: SCOPE_CHECK_SCHEMA,
              },
              required: ["subject", "authority", "time", "population", "conditions"],
            },
            passages: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  citationNumber: { type: "integer" },
                  quote: { type: "string" },
                  passageId: { type: "string" },
                },
                required: ["citationNumber"],
              },
            },
            assertions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  text: { type: "string" },
                  relation: { type: "string", enum: ["entailed", "contradicted", "unknown"] },
                  claimType: { type: "string", enum: ["source_description", "world_fact"] },
                  basis: {
                    type: "string",
                    enum: [
                      "statement",
                      "measurement",
                      "calculation",
                      "example",
                      "unmeasured",
                      "unreported",
                    ],
                  },
                  explanation: { type: "string" },
                  passages: { type: "array", items: { type: "object" } },
                  counterQuote: {
                    type: "object",
                    properties: {
                      citationNumber: { type: "integer" },
                      quote: { type: "string" },
                    },
                    required: ["citationNumber", "quote"],
                  },
                },
                required: ["text", "relation", "claimType", "basis", "explanation", "passages"],
              },
            },
          },
          required: ["checks", "passages"],
        },
        verdict: {
          type: "string",
          enum: ["SUPPORTED", "REFUTED", "NOT_ENOUGH_EVIDENCE"],
        },
        sources: {
          type: "array",
          items: {
            type: "object",
            properties: {
              number: { type: "integer" },
              excerpt: { type: "string" },
              titleOnly: { type: "boolean" },
              passages: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    quote: { type: "string" },
                  },
                  required: ["id", "quote"],
                },
              },
            },
            required: ["number", "excerpt"],
          },
        },
        claim: {
          type: "string",
          description: "Optional original claim text when checking assertion spans.",
        },
      },
      required: ["evidenceMatch", "verdict", "sources"],
    },
  },
  {
    name: "compute_evidence_confidence",
    description:
      "Compute the deterministic, scale-invariant ec-2.2.0 evidence confidence score (0-100 + capsApplied) from a ClaimAuditSummary and Reference list.",
    inputSchema: {
      type: "object",
      properties: {
        claimAudit: {
          type: "object",
          description: "ClaimAuditSummary containing totalClaims and claim verification items.",
          properties: {
            totalClaims: { type: "integer", minimum: 0 },
            verifierAvailable: { type: "boolean" },
            assessmentComplete: { type: "boolean" },
            omittedClaims: { type: "integer", minimum: 0 },
            omittedCitedClaims: { type: "integer", minimum: 0 },
            claims: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  sectionId: { type: "string" },
                  claim: { type: "string" },
                  citationNumbers: { type: "array", items: { type: "integer" } },
                  status: { type: "string", enum: ["supported", "contradicted", "uncertain"] },
                  verdict: {
                    type: "string",
                    enum: ["SUPPORTED", "REFUTED", "NOT_ENOUGH_EVIDENCE"],
                  },
                  centrality: {
                    type: "string",
                    enum: ["critical", "important", "supplementary", "synthesis"],
                  },
                  cited: { type: "boolean" },
                  sourceTextUnavailable: { type: "boolean" },
                  checked: { type: "boolean" },
                  confidence: { type: "number" },
                  reason: { type: "string" },
                },
                required: ["citationNumbers", "status"],
              },
            },
          },
          required: ["totalClaims", "claims"],
        },
        references: {
          type: "array",
          description: "Reference records corresponding to 1-indexed citationNumbers.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              source: { type: "string" },
              title: { type: "string" },
              url: { type: "string" },
              pmid: { type: "string" },
              doi: { type: "string" },
              verified: { type: "boolean" },
            },
          },
        },
        modelSelfRating: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description: "Optional model self-confidence rating (0-100) for calibration reporting.",
        },
      },
      required: ["claimAudit", "references"],
    },
  },
  {
    name: "audit_paper_integrity",
    description:
      "Generate a deterministic-first Paper Integrity Dossier for any DOI, arXiv ID, PMID, OpenAlex ID, title, or local fullText. Checks retraction/correction status, retracted-reference contamination, journal health context, PubPeer/Retraction Watch scrutiny via Exa, exact p-value consistency (Statcheck), and curated tortured phrases / LLM-interface phrases.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "DOI, arXiv ID/URL, PMID, OpenAlex Work ID, or paper title (may be empty if fullText is supplied).",
        },
        fullText: {
          type: "string",
          description: "Optional full manuscript text for statistical & fingerprint checks.",
        },
        maxReferences: {
          type: "integer",
          minimum: 0,
          maximum: 200,
          description: "Maximum referenced works to batch-audit via OpenAlex (default: 50).",
        },
        useExa: {
          type: "boolean",
          description:
            "Use Exa Search for PubPeer/Retraction Watch lookup when EXA_API_KEY is set (default: true).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "audit_journal_integrity",
    description:
      "Generate an objective Journal Health Profile from OpenAlex for any journal ISSN, OpenAlex Source ID, or journal name: retraction count & rate per 1,000 works, multi-year volume spike detection, and DOAJ indexing status.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Journal ISSN (e.g. 0028-0836), OpenAlex Source ID, or journal name.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "check_grim",
    description:
      "Run a deterministic GRIM (Granularity-Related Inconsistency of Means) check on a reported mean of integer-valued observations for sample size N (and optional item count).",
    inputSchema: {
      type: "object",
      properties: {
        mean: {
          type: "string",
          description:
            'Reported decimal mean as a string to preserve trailing zeros (e.g. "3.45", "3.50", "-1.23").',
        },
        sampleSize: {
          type: "integer",
          minimum: 1,
          description: "Positive integer sample size N.",
        },
        items: {
          type: "integer",
          minimum: 1,
          description: "Number of integer-valued items averaged per participant (default: 1).",
        },
        decimals: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Optional explicit decimal places when mean is passed numerically.",
        },
      },
      required: ["mean", "sampleSize"],
    },
  },
  {
    name: "audit_statistics",
    description:
      "Deterministically scan scientific text for reported t, F, chi-square, Pearson r, and z test statistics paired with p-values (Statcheck-style) and recompute exact rounding-aware p-values.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Scientific text containing reported test statistics and p-values.",
        },
        alpha: {
          type: "number",
          minimum: 0.0001,
          maximum: 0.5,
          description: "Significance threshold alpha for decision-consistency checks (default: 0.05).",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "scan_integrity_fingerprints",
    description:
      "Deterministically scan manuscript or abstract text for curated tortured phrases (synonym-spinning artifacts) and verbatim phrases commonly emitted by LLM interfaces, returning exact excerpts and offsets for human review.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Manuscript or abstract text to inspect.",
        },
      },
      required: ["text"],
    },
  },
];

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpRequestContext {
  protocolVersion?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function negotiateProtocolVersion(requested: unknown): string {
  if (
    typeof requested === "string" &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function assertOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`\`${field}\` must be a boolean.`);
  }
  return value;
}

function assertOptionalIntRange(
  value: unknown,
  field: string,
  min: number,
  max: number
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`\`${field}\` must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export async function handleMcpRequest(
  rawReq: unknown,
  context?: McpRequestContext
): Promise<JsonRpcResponse | null> {
  if (!isPlainObject(rawReq)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32600,
        message: "Invalid Request: expected a JSON-RPC 2.0 request object.",
      },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(rawReq, "id") && rawReq.id !== undefined;
  const rawId = rawReq.id;
  if (hasId && rawId !== null && typeof rawId !== "string" && typeof rawId !== "number") {
    return {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32600,
        message: 'Invalid Request: "id" must be a string, number, or null.',
      },
    };
  }
  const isNotification = !hasId;
  const responseId: string | number | null = hasId ? (rawId as string | number | null) : null;

  if (rawReq.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: responseId,
      error: { code: -32600, message: 'Invalid Request: "jsonrpc" must be "2.0".' },
    };
  }

  if (typeof rawReq.method !== "string" || !rawReq.method.trim()) {
    return {
      jsonrpc: "2.0",
      id: responseId,
      error: { code: -32600, message: 'Invalid Request: "method" must be a non-empty string.' },
    };
  }

  if (rawReq.params !== undefined && !isPlainObject(rawReq.params)) {
    return isNotification
      ? null
      : {
          jsonrpc: "2.0",
          id: responseId,
          error: { code: -32602, message: 'Invalid params: "params" must be an object.' },
        };
  }

  const req = rawReq as unknown as JsonRpcRequest;
  const params = req.params;

  if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
    return isNotification ? null : { jsonrpc: "2.0", id: responseId, result: {} };
  }

  // JSON-RPC 2.0 §4.1: Servers MUST NOT reply to notifications (requests without id).
  if (isNotification) {
    return null;
  }

  if (req.method === "initialize") {
    const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
    return {
      jsonrpc: "2.0",
      id: responseId,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id: responseId, result: {} };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id: responseId,
      result: { tools: MCP_TOOLS },
    };
  }

  if (req.method === "tools/call") {
    if (!params || typeof params.name !== "string" || !params.name.trim()) {
      return {
        jsonrpc: "2.0",
        id: responseId,
        error: { code: -32602, message: 'Invalid params: "name" must be a non-empty string.' },
      };
    }
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return {
        jsonrpc: "2.0",
        id: responseId,
        error: { code: -32602, message: 'Invalid params: "arguments" must be an object.' },
      };
    }

    const name = params.name.trim();
    const args = (params.arguments ?? {}) as Record<string, unknown>;

    try {
      let data: unknown;
      if (name === "audit_reference") {
        if (typeof args.reference !== "string" || !args.reference.trim()) {
          throw new Error("`reference` must be a non-empty string.");
        }
        const useExa = assertOptionalBoolean(args.useExa, "useExa");
        data = await auditSingleReference(
          { id: "mcp-ref-1", rawText: args.reference.trim() },
          { useExa }
        );
      } else if (name === "verify_document") {
        if (typeof args.text !== "string" || !args.text.trim()) {
          throw new Error("`text` must be a non-empty string.");
        }
        const rawText = args.text;
        const format = args.format === undefined ? "markdown" : args.format;
        if (typeof format !== "string" || !VALID_DOC_FORMATS.has(format)) {
          throw new Error('`format` must be one of "markdown", "text", "latex", or "bibtex".');
        }
        if (args.bibtex !== undefined && typeof args.bibtex !== "string") {
          throw new Error("`bibtex` must be a string.");
        }
        const checkClaimsArg = assertOptionalBoolean(args.checkClaims, "checkClaims");
        const useExa = assertOptionalBoolean(args.useExa, "useExa");
        const maxReferences = assertOptionalIntRange(args.maxReferences, "maxReferences", 0, 200);
        const maxClaims = assertOptionalIntRange(args.maxClaims, "maxClaims", 0, 200);

        let text = rawText;
        let citations = undefined;
        let checkClaims = checkClaimsArg ?? true;
        if (format === "bibtex") {
          citations = bibTeXToStructuredCitations(rawText);
          text = "";
          checkClaims = false;
        } else if (format === "latex") {
          const parsed = normalizeLatexDocument(
            rawText,
            typeof args.bibtex === "string" ? args.bibtex : undefined
          );
          text = parsed.text;
          citations = parsed.citations;
        }
        data = await runCitationCheck({
          text,
          citations,
          checkClaims,
          maxReferences,
          maxClaims,
          useExa,
        });
      } else if (name === "ground_claim") {
        if (typeof args.claim !== "string" || !args.claim.trim()) {
          throw new Error("`claim` must be a non-empty string.");
        }
        let numResults = 5;
        if (args.numResults !== undefined) {
          if (typeof args.numResults !== "number" || !Number.isFinite(args.numResults)) {
            throw new Error("`numResults` must be a finite integer between 1 and 15.");
          }
          numResults = Math.max(1, Math.min(15, Math.trunc(args.numResults)));
        }
        let category: ExaSearchCategory | undefined;
        if (args.category !== undefined) {
          if (typeof args.category !== "string" || !EXA_CATEGORY_SET.has(args.category)) {
            throw new Error(
              `\`category\` must be one of: ${VALID_EXA_CATEGORIES.join(", ")}.`
            );
          }
          category = args.category as ExaSearchCategory;
        }
        let includeDomains: string[] | undefined;
        if (args.includeDomains !== undefined) {
          if (
            !Array.isArray(args.includeDomains) ||
            args.includeDomains.some((d) => typeof d !== "string" || !d.trim())
          ) {
            throw new Error("`includeDomains` must be an array of non-empty domain strings.");
          }
          includeDomains = args.includeDomains.map((d) => d.trim());
        }
        data = await groundClaimWithExa(args.claim.trim(), {
          numResults,
          category,
          includeDomains,
        });
      } else if (name === "validate_evidence_match") {
        if (
          typeof args.verdict !== "string" ||
          !VALID_VERDICTS.has(args.verdict as ClaimVerdict)
        ) {
          throw new Error(
            '`verdict` must be one of "SUPPORTED", "REFUTED", or "NOT_ENOUGH_EVIDENCE".'
          );
        }
        if (!Array.isArray(args.sources)) {
          throw new Error("`sources` must be an array of source objects.");
        }
        for (let i = 0; i < args.sources.length; i++) {
          const s = args.sources[i];
          if (
            !isPlainObject(s) ||
            typeof s.number !== "number" ||
            !Number.isInteger(s.number) ||
            typeof s.excerpt !== "string"
          ) {
            throw new Error(
              `\`sources[${i}]\` must be an object with integer \`number\` and string \`excerpt\`.`
            );
          }
          if (s.titleOnly !== undefined && typeof s.titleOnly !== "boolean") {
            throw new Error(`\`sources[${i}].titleOnly\` must be a boolean.`);
          }
          if (s.passages !== undefined) {
            if (!Array.isArray(s.passages)) {
              throw new Error(`\`sources[${i}].passages\` must be an array of { id, quote } objects.`);
            }
            for (let j = 0; j < s.passages.length; j++) {
              const p = s.passages[j];
              if (!isPlainObject(p) || typeof p.id !== "string" || typeof p.quote !== "string") {
                throw new Error(
                  `\`sources[${i}].passages[${j}]\` must be an object with string \`id\` and string \`quote\`.`
                );
              }
            }
          }
        }
        if (args.claim !== undefined && typeof args.claim !== "string") {
          throw new Error("`claim` must be a string.");
        }
        data = validateEvidenceMatch(
          args.evidenceMatch,
          args.verdict as ClaimVerdict,
          args.sources as EvidenceSourceInput[],
          args.claim
        );
      } else if (name === "compute_evidence_confidence") {
        if (!isPlainObject(args.claimAudit)) {
          throw new Error("`claimAudit` must be an object.");
        }
        if (
          typeof args.claimAudit.totalClaims !== "number" ||
          !Number.isInteger(args.claimAudit.totalClaims) ||
          args.claimAudit.totalClaims < 0
        ) {
          throw new Error("`claimAudit.totalClaims` must be a non-negative integer.");
        }
        const claimsArr = args.claimAudit.claims;
        if (
          (args.claimAudit.verifierAvailable !== false && args.claimAudit.totalClaims > 0) ||
          claimsArr !== undefined
        ) {
          if (!Array.isArray(claimsArr)) {
            throw new Error("`claimAudit.claims` must be an array of claim verification objects.");
          }
          for (let i = 0; i < claimsArr.length; i++) {
            const c = claimsArr[i];
            if (!isPlainObject(c) || !Array.isArray(c.citationNumbers)) {
              throw new Error(
                `\`claimAudit.claims[${i}]\` must be an object with a \`citationNumbers\` array.`
              );
            }
          }
        }
        if (!Array.isArray(args.references) || args.references.some((r) => !isPlainObject(r))) {
          throw new Error("`references` must be an array of reference objects.");
        }
        let modelSelfRating: number | undefined;
        if (args.modelSelfRating !== undefined) {
          if (typeof args.modelSelfRating !== "number" || !Number.isFinite(args.modelSelfRating)) {
            throw new Error("`modelSelfRating` must be a finite number.");
          }
          modelSelfRating = args.modelSelfRating;
        }
        data = computeEvidenceConfidence({
          claimAudit: args.claimAudit as unknown as ClaimAuditSummary,
          references: args.references as Reference[],
          modelSelfRating,
        });
      } else if (name === "audit_paper_integrity") {
        if (args.query !== undefined && typeof args.query !== "string") {
          throw new Error("`query` must be a string.");
        }
        if (args.fullText !== undefined && typeof args.fullText !== "string") {
          throw new Error("`fullText` must be a string.");
        }
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const fullText = typeof args.fullText === "string" ? args.fullText : undefined;
        if (!query && (!fullText || !fullText.trim())) {
          throw new Error("Provide a non-empty `query` (DOI, arXiv ID, PMID, title) or `fullText`.");
        }
        const useExa = assertOptionalBoolean(args.useExa, "useExa");
        const maxReferences = assertOptionalIntRange(args.maxReferences, "maxReferences", 0, 200);
        data = await auditPaperIntegrity(query, {
          fullText,
          useExa,
          maxReferences,
        });
      } else if (name === "audit_journal_integrity") {
        if (typeof args.query !== "string" || !args.query.trim()) {
          throw new Error("`query` must be a non-empty journal ISSN, OpenAlex ID, or name.");
        }
        data = await auditJournal(args.query.trim());
      } else if (name === "check_grim") {
        const mean = args.mean;
        if (
          (typeof mean !== "string" || !mean.trim()) &&
          (typeof mean !== "number" || !Number.isFinite(mean))
        ) {
          throw new Error("`mean` must be a non-empty numeric string or finite number.");
        }
        if (
          typeof args.sampleSize !== "number" ||
          !Number.isInteger(args.sampleSize) ||
          args.sampleSize < 1
        ) {
          throw new Error("`sampleSize` must be a positive integer.");
        }
        const items = assertOptionalIntRange(args.items, "items", 1, 100_000) ?? 1;
        const decimals = assertOptionalIntRange(args.decimals, "decimals", 1, 100);
        const checkGrimFn = checkGrim as (
          reportedMean: string | number,
          sampleSize: number,
          items?: number,
          options?: { decimals?: number }
        ) => ReturnType<typeof checkGrim>;
        data =
          decimals !== undefined
            ? checkGrimFn(mean, args.sampleSize, items, { decimals })
            : checkGrimFn(mean, args.sampleSize, items);
      } else if (name === "audit_statistics") {
        if (typeof args.text !== "string" || !args.text.trim()) {
          throw new Error("`text` must be a non-empty string.");
        }
        let alpha: number | undefined;
        if (args.alpha !== undefined) {
          if (
            typeof args.alpha !== "number" ||
            !Number.isFinite(args.alpha) ||
            args.alpha <= 0 ||
            args.alpha >= 1
          ) {
            throw new Error("`alpha` must be a finite number strictly between 0 and 1.");
          }
          alpha = args.alpha;
        }
        const checks = auditStatisticalReporting(args.text, alpha !== undefined ? { alpha } : undefined);
        data = {
          alpha: alpha ?? 0.05,
          totalParsed: checks.length,
          consistent: checks.filter((c) => c.status === "consistent").length,
          inconsistent: checks.filter((c) => c.status === "inconsistent").length,
          decisionInconsistent: checks.filter((c) => c.status === "decision_inconsistent").length,
          checks,
        };
      } else if (name === "scan_integrity_fingerprints") {
        if (typeof args.text !== "string" || !args.text.trim()) {
          throw new Error("`text` must be a non-empty string.");
        }
        const hits = scanIntegrityFingerprints(args.text);
        data = {
          textCharsInspected: args.text.length,
          totalHits: hits.length,
          torturedPhrases: hits.filter((h) => h.category === "tortured_phrase"),
          llmArtifacts: hits.filter((h) => h.category === "llm_copy_paste_artifact"),
          hits,
        };
      } else {
        return {
          jsonrpc: "2.0",
          id: responseId,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        };
      }

      const includeStructured = context?.protocolVersion !== "2024-11-05";
      const result: Record<string, unknown> = {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      };
      if (includeStructured && isPlainObject(data)) {
        result.structuredContent = data;
      }
      return {
        jsonrpc: "2.0",
        id: responseId,
        result,
      };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id: responseId,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id: responseId,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

export function startMcpStdioServer(): void {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let closed = false;
  let negotiatedProtocolVersion: string | undefined;
  let queue: Promise<void> = Promise.resolve();

  const safeWrite = (payload: unknown): void => {
    if (closed || process.stdout.destroyed || !process.stdout.writable) return;
    try {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } catch {
      closed = true;
      rl.close();
    }
  };

  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
      closed = true;
      rl.close();
    }
  });

  const processSingle = async (item: unknown): Promise<JsonRpcResponse | null> => {
    const res = await handleMcpRequest(item, { protocolVersion: negotiatedProtocolVersion });
    if (
      isPlainObject(item) &&
      item.method === "initialize" &&
      res?.result &&
      isPlainObject(res.result) &&
      typeof res.result.protocolVersion === "string"
    ) {
      negotiatedProtocolVersion = res.result.protocolVersion;
    }
    return res;
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue
      .then(async () => {
        if (closed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch (error) {
          safeWrite({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32700,
              message: `Parse error: ${error instanceof Error ? error.message : String(error)}`,
            },
          });
          return;
        }

        if (Array.isArray(parsed)) {
          if (parsed.length === 0) {
            safeWrite({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid Request: empty batch." },
            });
            return;
          }
          const responses: JsonRpcResponse[] = [];
          for (const item of parsed) {
            const res = await processSingle(item);
            if (res) responses.push(res);
          }
          if (responses.length > 0) {
            safeWrite(responses);
          }
          return;
        }

        const res = await processSingle(parsed);
        if (res) {
          safeWrite(res);
        }
      })
      .catch((error) => {
        safeWrite({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32603,
            message: `Internal error: ${error instanceof Error ? error.message : String(error)}`,
          },
        });
      });
  });
}

const isDirectRun =
  typeof process !== "undefined" &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  startMcpStdioServer();
}
