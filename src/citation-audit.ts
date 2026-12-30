/**
 * Inline Citation Audit
 *
 * Post-hoc verification of inline [N] / (N) citation markers in synthesized
 * report sections:
 *   1. In-range: 1 <= N <= references.length
 *   2. In-scope: reference N is linked to at least one finding assigned to the section
 */

import type {
  CitationAuditSummary,
  Finding,
  Reference,
  SectionCitationAudit,
} from "./types.js";

const CITE_PATTERN =
  /\[(\d+(?:\s*[-–—,]\s*\d+)*)\](?!\()|\((\d+(?:\s*,\s*\d+)*)\)/g;

/** Parse every inline citation number from a block of markdown content. */
export function extractCitationNumbers(content: string): number[] {
  if (!content) return [];
  const nums: number[] = [];
  CITE_PATTERN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CITE_PATTERN.exec(content)) !== null) {
    const bracketRaw = m[1];
    const parenRaw = m[2];
    if (bracketRaw) {
      for (const part of bracketRaw.split(",").map((s) => s.trim()).filter(Boolean)) {
        const range = part.match(/^(\d+)\s*[-–—]\s*(\d+)$/);
        if (range) {
          const start = parseInt(range[1], 10);
          const end = parseInt(range[2], 10);
          if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 50) {
            for (let n = start; n <= end; n++) nums.push(n);
          }
          continue;
        }
        const n = parseInt(part, 10);
        if (Number.isFinite(n)) nums.push(n);
      }
    } else if (parenRaw) {
      const parts = parenRaw.split(",").map((s) => s.trim()).filter(Boolean);
      // Avoid misclassifying standalone parenthetical calendar years like (2024) or (1998)
      if (parts.length === 1 && /^(?:19|20)\d{2}$/.test(parts[0])) {
        continue;
      }
      for (const part of parts) {
        const n = parseInt(part, 10);
        if (Number.isFinite(n)) nums.push(n);
      }
    }
  }
  return nums;
}

export function auditSectionCitations(
  sectionId: string,
  content: string,
  sectionFindings: Finding[],
  references: Reference[],
  refIdsByFinding: (finding: Finding, references: Reference[]) => string[],
  referenceNumberById: Map<string, number>
): SectionCitationAudit {
  const cites = extractCitationNumbers(content);

  const inScopeNumbers = new Set<number>();
  for (const f of sectionFindings) {
    for (const refId of refIdsByFinding(f, references)) {
      const n = referenceNumberById.get(refId);
      if (n) inScopeNumbers.add(n);
    }
  }

  const max = references.length;
  const outOfRangeSet = new Set<number>();
  const outOfScopeSet = new Set<number>();
  let inRange = 0;
  let outOfRange = 0;
  let inScope = 0;
  let outOfScope = 0;

  for (const n of cites) {
    if (n < 1 || n > max) {
      outOfRange += 1;
      outOfRangeSet.add(n);
      continue;
    }
    inRange += 1;
    if (inScopeNumbers.has(n)) {
      inScope += 1;
    } else {
      outOfScope += 1;
      outOfScopeSet.add(n);
    }
  }

  return {
    sectionId,
    total: cites.length,
    inRange,
    outOfRange,
    outOfRangeNumbers: Array.from(outOfRangeSet).sort((a, b) => a - b),
    inScope,
    outOfScope,
    outOfScopeNumbers: Array.from(outOfScopeSet).sort((a, b) => a - b),
  };
}

export function auditSummaryCitations(
  content: string,
  references: Reference[]
): SectionCitationAudit {
  const cites = extractCitationNumbers(content);
  const max = references.length;
  const outOfRangeSet = new Set<number>();
  let inRange = 0;
  let outOfRange = 0;

  for (const n of cites) {
    if (n < 1 || n > max) {
      outOfRange += 1;
      outOfRangeSet.add(n);
    } else {
      inRange += 1;
    }
  }

  return {
    sectionId: "__summary",
    total: cites.length,
    inRange,
    outOfRange,
    outOfRangeNumbers: Array.from(outOfRangeSet).sort((a, b) => a - b),
    inScope: inRange,
    outOfScope: 0,
    outOfScopeNumbers: [],
  };
}

export function summarizeCitationAudits(
  audits: SectionCitationAudit[]
): CitationAuditSummary {
  const total = audits.reduce((s, a) => s + a.total, 0);
  const inRange = audits.reduce((s, a) => s + a.inRange, 0);
  const outOfRange = audits.reduce((s, a) => s + a.outOfRange, 0);
  const inScope = audits.reduce((s, a) => s + a.inScope, 0);
  const outOfScope = audits.reduce((s, a) => s + a.outOfScope, 0);

  const flags: string[] = [];
  if (total === 0) {
    flags.push("No inline citations detected across the report.");
  }
  if (outOfRange > 0) {
    flags.push(
      `${outOfRange} citation${outOfRange === 1 ? "" : "s"} reference numbers outside the bibliography.`
    );
  }
  if (outOfScope > 0) {
    flags.push(
      `${outOfScope} citation${outOfScope === 1 ? "" : "s"} point to references not linked to that section's findings.`
    );
  }

  return {
    totalCitations: total,
    inRange,
    outOfRange,
    inScope,
    outOfScope,
    scopeRatio: inRange === 0 ? 0 : inScope / inRange,
    flags,
  };
}
