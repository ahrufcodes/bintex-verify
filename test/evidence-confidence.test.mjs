import test from "node:test";
import assert from "node:assert/strict";
import {
  computeEvidenceConfidence,
  computeSourcesConfidence,
  EVIDENCE_CONFIDENCE_FORMULA_VERSION,
} from "../dist/evidence-confidence.js";
import { sourceDomain } from "../dist/source-provenance.js";

function claim(overrides = {}) {
  return {
    id: "c1",
    sectionId: "s1",
    claim: "A material claim",
    citationNumbers: [1],
    status: "supported",
    verdict: "SUPPORTED",
    centrality: "important",
    cited: true,
    confidence: 0.9,
    reason: "Supported",
    ...overrides,
  };
}

function audit(claims, overrides = {}) {
  return {
    totalClaims: claims.length,
    supported: claims.filter((c) => c.verdict === "SUPPORTED").length,
    contradicted: claims.filter((c) => c.verdict === "REFUTED").length,
    uncertain: claims.filter((c) => c.verdict === "NOT_ENOUGH_EVIDENCE").length,
    supportRatio: 0,
    claims,
    flags: [],
    verifierAvailable: true,
    ...overrides,
  };
}

const refs = [
  { id: "r1", source: "web", title: "One", url: "https://one.example/a", verified: true },
  { id: "r2", source: "web", title: "Two", url: "https://two.example/b", verified: true },
];

test("same claim distribution yields the same score at any report size", () => {
  const small = computeEvidenceConfidence({
    claimAudit: audit([claim({ citationNumbers: [1, 2] })]),
    references: refs,
  });
  const largeClaims = Array.from({ length: 100 }, (_, i) =>
    claim({ id: `c${i}`, citationNumbers: [1, 2] })
  );
  const large = computeEvidenceConfidence({
    claimAudit: audit(largeClaims),
    references: refs,
  });
  assert.equal(small.score, large.score);
  assert.equal(small.formulaVersion, EVIDENCE_CONFIDENCE_FORMULA_VERSION);
});

test("padding unused references cannot inflate confidence", () => {
  const claims = [claim()];
  const base = computeEvidenceConfidence({
    claimAudit: audit(claims),
    references: refs.slice(0, 1),
  });
  const padded = computeEvidenceConfidence({
    claimAudit: audit(claims),
    references: [
      ...refs.slice(0, 1),
      ...Array.from({ length: 50 }, (_, i) => ({
        id: `unused-${i}`,
        source: "web",
        title: "Unused",
        verified: true,
      })),
    ],
  });
  assert.equal(base.score, padded.score);
});

test("refuted critical claim caps at 44 and unresolved material claim caps at 74", () => {
  const refutedCritical = claim({
    verdict: "REFUTED",
    status: "contradicted",
    centrality: "critical",
  });
  const low = computeEvidenceConfidence({
    claimAudit: audit([
      refutedCritical,
      ...Array.from({ length: 20 }, (_, i) => claim({ id: `ok-${i}` })),
    ]),
    references: refs,
  });
  assert.equal(low.score, 44);
  assert.equal(low.level, "Low");

  const unresolvedImportant = claim({
    id: "gap",
    status: "uncertain",
    verdict: "NOT_ENOUGH_EVIDENCE",
    centrality: "important",
    checked: true,
  });
  const mod = computeEvidenceConfidence({
    claimAudit: audit([
      unresolvedImportant,
      ...Array.from({ length: 20 }, (_, i) => claim({ id: `ok-${i}` })),
    ]),
    references: refs,
  });
  assert.equal(mod.score, 74);
  assert.equal(mod.level, "Moderate");
});

test("computeSourcesConfidence rewards verified diverse bibliographies", () => {
  const score = computeSourcesConfidence([
    { id: "1", source: "doi", title: "A", url: "https://doi.org/10.1016/a", verified: true },
    { id: "2", source: "doi", title: "B", url: "https://doi.org/10.1038/b", verified: true },
    { id: "3", source: "doi", title: "C", url: "https://doi.org/10.1126/c", verified: true },
    { id: "4", source: "doi", title: "D", url: "https://doi.org/10.5555/d", verified: true },
  ]);
  assert.equal(score.score, 100);
  assert.equal(score.level, "High");
});

test("unchecked SUPPORTED claims get zero support credit and all-synthesis audits return unavailable", () => {
  const unchecked = computeEvidenceConfidence({
    claimAudit: audit([
      claim({
        centrality: "supplementary",
        cited: false,
        checked: false,
        status: "supported",
        verdict: "SUPPORTED",
      }),
    ]),
    references: refs,
  });
  assert.equal(unchecked.components.find((c) => c.key === "claimSupport")?.value, 0);
  assert.ok(unchecked.score < 45);

  const synthOnly = computeEvidenceConfidence({
    claimAudit: audit([
      claim({ centrality: "synthesis", status: "uncertain", verdict: "NOT_ENOUGH_EVIDENCE" }),
    ]),
    references: refs,
  });
  assert.equal(synthOnly.status, "unavailable");
  assert.equal(synthOnly.score, null);
  assert.equal(synthOnly.level, "Unavailable");

  assert.equal(sourceDomain({ id: "d1", source: "doi", title: "T", doi: "doi: 10.1016/j.cell.2020.01.001" }), "doi:10.1016");
  assert.equal(sourceDomain({ id: "d2", source: "arxiv", title: "T", url: "https://arxiv.org/abs/1706.03762" }), "doi:10.48550");
});
