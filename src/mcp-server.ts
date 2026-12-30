/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP server for bintex-verify.
 *
 * Compatible with Claude Code, Cursor, Codex, Goose, Antigravity, and any
 * Model Context Protocol client over stdio.
 */

import readline from "node:readline";
import { auditSingleReference } from "./bibliographic-audit.js";
import { runCitationCheck } from "./citation-checker.js";
import { normalizeLatexDocument } from "./document-parsers.js";
import { computeEvidenceConfidence } from "./evidence-confidence.js";
import { validateEvidenceMatch, type EvidenceSourceInput } from "./evidence-match.js";
import { groundClaimWithExa, type ExaSearchCategory } from "./exa.js";
import { auditJournal } from "./journal-audit.js";
import { auditPaperIntegrity } from "./paper-integrity.js";
import type { ClaimAuditSummary, ClaimVerdict, Reference } from "./types.js";

const SERVER_INFO = {
  name: "bintex-verify",
  version: "0.2.0",
};

const PROTOCOL_VERSION = "2024-11-05";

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
          description: "Use Exa Contents for web references when EXA_API_KEY is configured (default: true).",
        },
      },
      required: ["reference"],
    },
  },
  {
    name: "verify_document",
    description:
      "Run a two-tier citation and claim audit on a Markdown, plain-text, or LaTeX manuscript (with optional BibTeX). Checks every bibliography entry against CrossRef/OpenAlex/PubMed/Exa, catches orphan inline citations, and extracts verbatim source excerpts.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Full manuscript text (Markdown, plain text, or LaTeX).",
        },
        format: {
          type: "string",
          enum: ["markdown", "text", "latex"],
          description: "Input format (default: markdown).",
        },
        bibtex: {
          type: "string",
          description: "Optional BibTeX (.bib) contents when format is latex.",
        },
        checkClaims: {
          type: "boolean",
          description: "Extract inline cited claims and hydrate verbatim excerpts (default: true).",
        },
        useExa: {
          type: "boolean",
          description: "Use Exa Contents to hydrate web sources when EXA_API_KEY is set (default: true).",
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
          description: "Number of Exa sources to retrieve (1-15, default: 5).",
        },
        category: {
          type: "string",
          description: 'Optional Exa category (e.g. "research paper", "news", "company", "github", "pdf").',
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
          description: "Structured proof containing checks, passages, and optional assertions.",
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
        claimAudit: { type: "object" },
        references: { type: "array", items: { type: "object" } },
      },
      required: ["claimAudit", "references"],
    },
  },
  {
    name: "audit_paper_integrity",
    description:
      "Generate a deterministic-first Paper Integrity Dossier for any DOI, arXiv ID, PMID, OpenAlex ID, or paper text. Checks retraction/correction status, retracted-reference contamination, journal health context, PubPeer/Retraction Watch scrutiny via Exa, exact p-value consistency (Statcheck), and curated tortured phrases / LLM artifacts.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "DOI, arXiv ID/URL, PMID, OpenAlex Work ID, or paper title.",
        },
        fullText: {
          type: "string",
          description: "Optional full manuscript text for statistical & fingerprint checks.",
        },
        useExa: {
          type: "boolean",
          description: "Use Exa Search for PubPeer/Retraction Watch lookup when EXA_API_KEY is set (default: true).",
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

export async function handleMcpRequest(
  req: JsonRpcRequest
): Promise<JsonRpcResponse | null> {
  // JSON-RPC notifications have no id and expect no response
  const isNotification = req.id === undefined;

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: req.id ?? null,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
    return null;
  }

  if (req.method === "ping") {
    return isNotification ? null : { jsonrpc: "2.0", id: req.id ?? null, result: {} };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id: req.id ?? null,
      result: { tools: MCP_TOOLS },
    };
  }

  if (req.method === "tools/call") {
    const name = String(req.params?.name || "");
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>;

    try {
      let data: unknown;
      if (name === "audit_reference") {
        const reference = String(args.reference || "").trim();
        if (!reference) throw new Error("`reference` must be a non-empty string.");
        data = await auditSingleReference(
          { id: "mcp-ref-1", rawText: reference },
          { useExa: typeof args.useExa === "boolean" ? args.useExa : undefined }
        );
      } else if (name === "verify_document") {
        const rawText = String(args.text || "");
        const format = String(args.format || "markdown");
        let text = rawText;
        let citations = undefined;
        if (format === "latex") {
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
          checkClaims: typeof args.checkClaims === "boolean" ? args.checkClaims : true,
          useExa: typeof args.useExa === "boolean" ? args.useExa : undefined,
        });
      } else if (name === "ground_claim") {
        const claim = String(args.claim || "").trim();
        if (!claim) throw new Error("`claim` must be a non-empty string.");
        data = await groundClaimWithExa(claim, {
          numResults: typeof args.numResults === "number" ? args.numResults : 5,
          category:
            typeof args.category === "string"
              ? (args.category as ExaSearchCategory)
              : undefined,
          includeDomains: Array.isArray(args.includeDomains)
            ? args.includeDomains.map(String)
            : undefined,
        });
      } else if (name === "validate_evidence_match") {
        data = validateEvidenceMatch(
          args.evidenceMatch,
          args.verdict as ClaimVerdict,
          args.sources as EvidenceSourceInput[],
          typeof args.claim === "string" ? args.claim : undefined
        );
      } else if (name === "compute_evidence_confidence") {
        data = computeEvidenceConfidence({
          claimAudit: args.claimAudit as ClaimAuditSummary,
          references: args.references as Reference[],
        });
      } else if (name === "audit_paper_integrity") {
        const query = String(args.query || "").trim();
        if (!query) throw new Error("`query` must be a non-empty DOI, arXiv ID, PMID, or title.");
        data = await auditPaperIntegrity(query, {
          fullText: typeof args.fullText === "string" ? args.fullText : undefined,
          useExa: typeof args.useExa === "boolean" ? args.useExa : undefined,
        });
      } else if (name === "audit_journal_integrity") {
        const query = String(args.query || "").trim();
        if (!query) throw new Error("`query` must be a non-empty journal ISSN or name.");
        data = await auditJournal(query);
      } else {
        return {
          jsonrpc: "2.0",
          id: req.id ?? null,
          error: { code: -32601, message: `Unknown tool: ${name}` },
        };
      }

      return {
        jsonrpc: "2.0",
        id: req.id ?? null,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        },
      };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id: req.id ?? null,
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

  return isNotification
    ? null
    : {
        jsonrpc: "2.0",
        id: req.id ?? null,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      };
}

export function startMcpStdioServer(): void {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const res = await handleMcpRequest(req);
      if (res) {
        process.stdout.write(`${JSON.stringify(res)}\n`);
      }
    } catch (error) {
      const errRes: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: `Parse error: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
      process.stdout.write(`${JSON.stringify(errRes)}\n`);
    }
  });
}

const isDirectRun =
  typeof process !== "undefined" &&
  Boolean(process.argv[1]?.endsWith("mcp-server.js"));

if (isDirectRun) {
  startMcpStdioServer();
}
