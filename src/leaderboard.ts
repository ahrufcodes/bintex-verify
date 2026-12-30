/**
 * Deterministic Multi-Agent Citation Integrity Leaderboard Scoring & Rendering
 *
 * Aggregates `CitationCheckReport` runs across multiple research agents on a
 * shared prompt set. Ranking prioritizes low fabrication rate first, then high
 * verified rate, then low orphan-citation rate so agents cannot game scores
 * by padding unverified references.
 */

import type { CitationCheckReport } from "./citation-checker.js";

export interface AgentReportEntry {
  promptId: string;
  report: CitationCheckReport;
}

export interface AgentLeaderboardScore {
  agent: string;
  displayName: string;
  reportsEvaluated: number;
  referencesAudited: number;
  referencesVerified: number;
  referencesFabricated: number;
  referencesMetadataDrift: number;
  referencesUnverifiable: number;
  claimsAudited: number;
  orphanCitations: number;
  referencesWithSourceText: number;
  verifiedRate: number;
  fabricationRate: number;
  metadataDriftRate: number;
  orphanRate: number;
  sourceTextCoverageRate: number;
}

function pct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Number((Math.min(1, Math.max(0, numerator / denominator)) * 100).toFixed(1));
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n+/g, " ").replace(/\|/g, "\\|").trim();
}

/**
 * Aggregate every audited report for a single research agent into transparent,
 * scale-invariant citation integrity metrics.
 */
export function scoreAgentSubmission(
  agent: string,
  entries: AgentReportEntry[],
  displayName?: string
): AgentLeaderboardScore {
  let referencesAudited = 0;
  let referencesVerified = 0;
  let referencesFabricated = 0;
  let referencesMetadataDrift = 0;
  let referencesUnverifiable = 0;
  let claimsAudited = 0;
  let claimsWithOrphans = 0;
  let orphanCitations = 0;
  let referencesWithSourceText = 0;

  for (const { report } of entries) {
    for (const ref of report.references) {
      referencesAudited++;
      if (ref.status === "verified") {
        referencesVerified++;
      } else if (ref.status === "minor_inconsistency") {
        referencesMetadataDrift++;
      } else if (ref.status === "major_inconsistency") {
        if (ref.canonical) {
          referencesMetadataDrift++;
        } else {
          referencesFabricated++;
        }
      } else {
        referencesUnverifiable++;
      }
      if (ref.canonical?.abstract && ref.canonical.abstract.trim().length >= 60) {
        referencesWithSourceText++;
      }
    }
    claimsAudited += report.claims.length;
    const reportClaimsWithOrphans = report.claims.filter((c) => c.orphanMarkers.length > 0).length;
    claimsWithOrphans +=
      reportClaimsWithOrphans > 0
        ? reportClaimsWithOrphans
        : Math.min(report.claims.length, report.summary.orphanCitations);
    orphanCitations += report.summary.orphanCitations;
  }

  return {
    agent,
    displayName: displayName || agent,
    reportsEvaluated: entries.length,
    referencesAudited,
    referencesVerified,
    referencesFabricated,
    referencesMetadataDrift,
    referencesUnverifiable,
    claimsAudited,
    orphanCitations,
    referencesWithSourceText,
    verifiedRate: pct(referencesVerified, referencesAudited),
    fabricationRate: pct(referencesFabricated, referencesAudited),
    metadataDriftRate: pct(referencesMetadataDrift, referencesAudited),
    orphanRate: pct(claimsWithOrphans, claimsAudited),
    sourceTextCoverageRate: pct(referencesWithSourceText, referencesAudited),
  };
}

function exactRate(numerator: number, denominator: number): number {
  return denominator > 0 ? numerator / denominator : 0;
}

/**
 * Deterministic leaderboard ordering:
 *   1. Submissions with audited references rank ahead of 0-reference submissions
 *   2. Submissions with at least one verifiable reference rank ahead of 100%-unverifiable ones
 *   3. Lowest exact fabrication rate (non-existent papers / unreachable dead links)
 *   4. Highest exact verified rate
 *   5. Lowest orphan citation rate
 *   6. Lowest exact metadata drift rate
 *   7. Higher reference volume (tie-breaker), then alphabetical agent slug
 */
export function rankLeaderboardAgents(
  scores: AgentLeaderboardScore[]
): AgentLeaderboardScore[] {
  return [...scores].sort((a, b) => {
    const aHasRefs = a.referencesAudited > 0 ? 1 : 0;
    const bHasRefs = b.referencesAudited > 0 ? 1 : 0;
    if (aHasRefs !== bHasRefs) return bHasRefs - aHasRefs;

    const aHasVerifiable = a.referencesAudited > a.referencesUnverifiable ? 1 : 0;
    const bHasVerifiable = b.referencesAudited > b.referencesUnverifiable ? 1 : 0;
    if (aHasVerifiable !== bHasVerifiable) return bHasVerifiable - aHasVerifiable;

    const aFab = exactRate(a.referencesFabricated, a.referencesAudited);
    const bFab = exactRate(b.referencesFabricated, b.referencesAudited);
    if (aFab !== bFab) return aFab - bFab;

    const aVer = exactRate(a.referencesVerified, a.referencesAudited);
    const bVer = exactRate(b.referencesVerified, b.referencesAudited);
    if (aVer !== bVer) return bVer - aVer;

    if (a.orphanRate !== b.orphanRate) return a.orphanRate - b.orphanRate;

    const aDrift = exactRate(a.referencesMetadataDrift, a.referencesAudited);
    const bDrift = exactRate(b.referencesMetadataDrift, b.referencesAudited);
    if (aDrift !== bDrift) return aDrift - bDrift;

    if (a.referencesAudited !== b.referencesAudited) {
      return b.referencesAudited - a.referencesAudited;
    }
    return a.agent.localeCompare(b.agent);
  });
}

export function renderLeaderboardMarkdown(params: {
  title: string;
  generatedAt: string;
  mode: "live" | "demo";
  exaEnabled: boolean;
  rows: AgentLeaderboardScore[];
}): string {
  const ranked = rankLeaderboardAgents(params.rows);
  const safeTitle = params.title.replace(/\r?\n+/g, " ").trim();
  const lines: string[] = [
    `# ${safeTitle}`,
    "",
    `- **Generated:** ${params.generatedAt}`,
    `- **Mode:** \`${params.mode}\` | **Exa Contents web grounding:** ${params.exaEnabled ? "enabled" : "disabled (scholarly registries + direct HTTP)"}`,
    `- **Ranking order:** Evaluated submissions -> lowest fabrication rate -> highest verified rate -> lowest orphan citation rate`,
    "",
  ];

  if (ranked.length === 0) {
    lines.push(
      "_No agent submissions found yet. Add Markdown or LaTeX reports under `submissions/<agent-slug>/<prompt-id>.md` and run `npm run leaderboard`._",
      ""
    );
    return lines.join("\n");
  }

  lines.push(
    "| Rank | Agent | Reports | Refs Audited | Verified | Fabricated | Metadata Drift | Orphans | Source Text |",
    "| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
  );

  ranked.forEach((row, idx) => {
    lines.push(
      `| ${idx + 1} | **${escapeMarkdownCell(row.displayName)}** | ${row.reportsEvaluated} | ${row.referencesAudited} | ${row.verifiedRate.toFixed(1)}% (${row.referencesVerified}) | ${row.fabricationRate.toFixed(1)}% (${row.referencesFabricated}) | ${row.metadataDriftRate.toFixed(1)}% (${row.referencesMetadataDrift}) | ${row.orphanCitations} (${row.orphanRate.toFixed(1)}%) | ${row.sourceTextCoverageRate.toFixed(1)}% |`
    );
  });

  lines.push(
    "",
    "### Metric Definitions",
    "- **Verified:** Exact match in CrossRef, OpenAlex, PubMed, or reachable URL / Exa Contents with zero metadata discrepancies.",
    "- **Fabricated:** Non-existent DOI/PMID/arXiv ID, unindexed paper with zero registry match, or unreachable dead URL (`canonical === null`).",
    "- **Metadata Drift:** Real indexed paper whose draft citation carries a wrong DOI, year error, author mismatch, or venue discrepancy (`canonical !== null`).",
    "- **Orphans:** Inline citation markers (`[N]` or `(Author, Year)`) pointing to entries missing from the report's bibliography.",
    ""
  );

  return lines.join("\n");
}
