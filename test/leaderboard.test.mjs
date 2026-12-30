import test from "node:test";
import assert from "node:assert/strict";
import {
  rankLeaderboardAgents,
  renderLeaderboardMarkdown,
  scoreAgentSubmission,
} from "../dist/leaderboard.js";

function makeReport({ refs = [], claims = [], orphans = 0 }) {
  return {
    checkedAt: "2026-12-29T00:00:00.000Z",
    summary: {
      referencesTotal: refs.length,
      referencesVerified: refs.filter((r) => r.status === "verified").length,
      referencesMinor: refs.filter((r) => r.status === "minor_inconsistency").length,
      referencesMajor: refs.filter((r) => r.status === "major_inconsistency").length,
      referencesUnverifiable: refs.filter((r) => r.status === "unverifiable").length,
      claimsTotal: claims.length,
      claimsSupported: 0,
      claimsPartial: 0,
      claimsUnsupported: 0,
      claimsInconclusive: claims.length,
      orphanCitations: orphans,
    },
    references: refs,
    claims,
    truncatedReferences: false,
    truncatedClaims: false,
  };
}

test("scoreAgentSubmission distinguishes verified, metadata drift, and fabricated references accurately", () => {
  const report = makeReport({
    refs: [
      {
        id: "r1",
        number: 1,
        source: "bibliography_text",
        rawText: "Good",
        displayTitle: "Good",
        status: "verified",
        matchedBy: "crossref",
        confidence: 1,
        discrepancies: [],
        canonical: {
          title: "Good",
          authors: ["A"],
          authorSummary: "A",
          registry: "crossref",
          abstract: "A sufficiently long real abstract exceeding sixty characters so source text coverage counts it.",
        },
      },
      {
        id: "r2",
        number: 2,
        source: "bibliography_text",
        rawText: "Wrong year",
        displayTitle: "Wrong year",
        status: "major_inconsistency",
        matchedBy: "openalex",
        confidence: 1,
        discrepancies: [{ field: "year", severity: "major", expected: "2017", found: "2021", message: "year" }],
        canonical: { title: "Real Paper", authors: ["A"], authorSummary: "A", registry: "openalex" },
      },
      {
        id: "r3",
        number: 3,
        source: "bibliography_text",
        rawText: "Hallucinated",
        displayTitle: "Hallucinated",
        status: "major_inconsistency",
        matchedBy: null,
        confidence: 0,
        discrepancies: [{ field: "existence", severity: "major", expected: "real", found: "fake", message: "fake" }],
        canonical: null,
      },
      {
        id: "r4",
        number: 4,
        source: "bibliography_text",
        rawText: "Minor venue",
        displayTitle: "Minor venue",
        status: "minor_inconsistency",
        matchedBy: "crossref",
        confidence: 1,
        discrepancies: [{ field: "journal", severity: "minor", expected: "Nature", found: "Science", message: "venue" }],
        canonical: { title: "Minor", authors: ["B"], authorSummary: "B", registry: "crossref" },
      },
    ],
    claims: [
      { id: "c1", sentence: "Claim 1 [1].", citationMarkers: ["[1]"], citedRefIds: ["r1"], orphanMarkers: [], verdict: "inconclusive", reason: "ok" },
      { id: "c2", sentence: "Claim 2 [9].", citationMarkers: ["[9]"], citedRefIds: [], orphanMarkers: ["[9]"], verdict: "unsupported", reason: "orphan" },
    ],
    orphans: 1,
  });

  const score = scoreAgentSubmission("agent-a", [{ promptId: "p1", report }], "Agent A");
  assert.equal(score.referencesAudited, 4);
  assert.equal(score.referencesVerified, 1);
  assert.equal(score.referencesFabricated, 1);
  assert.equal(score.referencesMetadataDrift, 2);
  assert.equal(score.verifiedRate, 25);
  assert.equal(score.fabricationRate, 25);
  assert.equal(score.metadataDriftRate, 50);
  assert.equal(score.orphanCitations, 1);
  assert.equal(score.orphanRate, 50);
  assert.equal(score.sourceTextCoverageRate, 25);
});

test("rankLeaderboardAgents ranks lowest fabrication first, then highest verified rate, and renders Markdown", () => {
  const clean = scoreAgentSubmission(
    "clean",
    [
      {
        promptId: "p1",
        report: makeReport({
          refs: [
            {
              id: "r1",
              number: 1,
              source: "bibliography_text",
              rawText: "Good",
              displayTitle: "Good",
              status: "verified",
              matchedBy: "crossref",
              confidence: 1,
              discrepancies: [],
              canonical: { title: "Good", authors: [], authorSummary: "", registry: "crossref" },
            },
          ],
        }),
      },
    ],
    "Clean Agent"
  );
  const hallucinator = scoreAgentSubmission(
    "hallucinator",
    [
      {
        promptId: "p1",
        report: makeReport({
          refs: [
            {
              id: "r1",
              number: 1,
              source: "bibliography_text",
              rawText: "Fake",
              displayTitle: "Fake",
              status: "major_inconsistency",
              matchedBy: null,
              confidence: 0,
              discrepancies: [],
              canonical: null,
            },
          ],
        }),
      },
    ],
    "Hallucinator Agent"
  );

  const ranked = rankLeaderboardAgents([hallucinator, clean]);
  assert.equal(ranked[0].agent, "clean");
  assert.equal(ranked[1].agent, "hallucinator");

  const md = renderLeaderboardMarkdown({
    title: "Test Leaderboard",
    generatedAt: "2026-12-29T00:00:00Z",
    mode: "demo",
    exaEnabled: false,
    rows: ranked,
  });
  assert.ok(md.includes("| 1 | **Clean Agent** |"));
  assert.ok(md.includes("| 2 | **Hallucinator Agent** |"));
});

test("rankLeaderboardAgents prevents 0-ref / all-unverifiable gaming, bounds orphanRate <= 100%, and escapes Markdown cells", () => {
  const zeroRefs = scoreAgentSubmission(
    "zero-refs",
    [{ promptId: "p1", report: makeReport({ refs: [] }) }],
    "Zero | Pipe\nAgent"
  );
  const strong = scoreAgentSubmission(
    "strong",
    [
      {
        promptId: "p1",
        report: makeReport({
          refs: Array.from({ length: 20 }, (_, i) => ({
            id: `r${i}`,
            number: i + 1,
            source: "bibliography_text",
            rawText: "Ref",
            displayTitle: "Ref",
            status: i < 19 ? "verified" : "major_inconsistency",
            matchedBy: i < 19 ? "crossref" : null,
            confidence: i < 19 ? 1 : 0,
            discrepancies: [],
            canonical: i < 19 ? { title: "Ref", authors: [], authorSummary: "", registry: "crossref" } : null,
          })),
          claims: [
            {
              id: "c1",
              sentence: "Claim [99, 100, 101].",
              citationMarkers: ["[99, 100, 101]"],
              citedRefIds: [],
              orphanMarkers: ["[99]", "[100]", "[101]"],
              verdict: "unsupported",
              reason: "orphan",
            },
          ],
          orphans: 3,
        }),
      },
    ],
    "Strong Agent"
  );

  assert.equal(strong.orphanRate, 100);
  const ranked = rankLeaderboardAgents([zeroRefs, strong]);
  assert.equal(ranked[0].agent, "strong");
  assert.equal(ranked[1].agent, "zero-refs");

  const md = renderLeaderboardMarkdown({
    title: "Leaderboard\nTitle",
    generatedAt: "2026-12-30T00:00:00Z",
    mode: "demo",
    exaEnabled: false,
    rows: ranked,
  });
  assert.ok(md.includes("# Leaderboard Title"));
  assert.ok(md.includes("| 2 | **Zero \\| Pipe Agent** |"));
});
