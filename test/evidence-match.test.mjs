import test from "node:test";
import assert from "node:assert/strict";
import {
  sourcePassages,
  validateEvidenceMatch,
  validateRelationshipReview,
} from "../dist/evidence-match.js";
import {
  claimScopeSchema,
  completeStructuredReview,
  verificationSchema,
} from "../dist/verification-schema.js";
import {
  abstractFromInvertedIndex,
  decodeEntities,
  readableHtml,
  readableMarkdown,
} from "../dist/source-excerpts.js";

const quote = "Acme Support Growth costs USD 20 per agent per month when billed annually.";
const sources = [{ number: 2, excerpt: quote }];
const proof = () => ({
  checks: Object.fromEntries(
    ["subject", "authority", "time", "population", "conditions"].map((key) => [
      key,
      {
        status: "matched",
        claimScope: "Acme Support Growth, annually billed",
        sourceScope: "Acme official Support Growth pricing, annually billed",
      },
    ])
  ),
  passages: [{ citationNumber: 2, quote }],
});

test("a positive judgment requires exact passages and explicit applicability checks", () => {
  const result = validateEvidenceMatch(proof(), "SUPPORTED", sources);
  assert.equal(result.verdict, "SUPPORTED");
  assert.equal(result.evidenceMatch?.version, 1);
  assert.equal(result.evidenceMatch?.passages[0].quote, quote);
  assert.equal(validateEvidenceMatch(undefined, "SUPPORTED", sources).verdict, "NOT_ENOUGH_EVIDENCE");
});

test("wrong subject, authority, time, population, or conditions cannot be marked SUPPORTED", () => {
  for (const dimension of ["subject", "authority", "time", "population", "conditions"]) {
    for (const status of ["mismatched", "unknown"]) {
      const input = proof();
      input.checks[dimension].status = status;
      const result = validateEvidenceMatch(input, "SUPPORTED", sources);
      assert.equal(result.verdict, "NOT_ENOUGH_EVIDENCE");
      assert.match(result.failure || "", new RegExp(dimension));
    }
  }
});

test("non-contiguous snippet joins and uncited/fabricated quotes fail closed", () => {
  const spliced = proof();
  spliced.passages[0].quote =
    "Any legal entity may participate [...] Accelerator applicants must establish locally.";
  assert.equal(
    validateEvidenceMatch(spliced, "SUPPORTED", [{ number: 2, excerpt: spliced.passages[0].quote }])
      .verdict,
    "NOT_ENOUGH_EVIDENCE"
  );
  assert.equal(
    validateEvidenceMatch(proof(), "SUPPORTED", [{ ...sources[0], titleOnly: true }]).verdict,
    "NOT_ENOUGH_EVIDENCE"
  );
});

test("unresolved values are not counterfacts, while actual contradictions survive", () => {
  const checks = Object.fromEntries(
    ["subject", "authority", "time", "population", "conditions"].map((k) => [
      k,
      { status: "matched", claimScope: "Recorded site and period", sourceScope: "Recorded site and period" },
    ])
  );
  const uncertainty =
    "Neither record is authoritative, and the discrepancy has not been reconciled; the true count remains unresolved.";

  for (const [claim, counter, refuted] of [
    ["The true bird count was one hundred two.", uncertainty, false],
    ["The true bird count was confirmed to be one hundred two.", uncertainty, true],
    ["The actual pressure was ten pascals.", "The gauge measured twelve pascals; the cause remains unknown.", true],
  ]) {
    const passages = [{ citationNumber: 1, passageId: "1:0" }];
    const srcs = [{ number: 1, excerpt: counter, passages: sourcePassages(1, counter) }];
    const counterQuote = { citationNumber: 1, quote: counter };
    const match = {
      checks,
      passages,
      assertions: [
        {
          text: claim,
          relation: "contradicted",
          claimType: "world_fact",
          basis: "statement",
          explanation: "Counterquote check.",
          passages,
          counterQuote,
        },
      ],
    };
    assert.equal(
      validateEvidenceMatch(match, "REFUTED", srcs, claim).verdict,
      refuted ? "REFUTED" : "NOT_ENOUGH_EVIDENCE",
      claim
    );
    const rel = validateRelationshipReview(
      {
        id: "c",
        relationships: [
          {
            claimReference: "c",
            sourceRelationship: "Independent relationship review.",
            scopeRestrictions: [],
            relation: "contradicted",
            passages,
            counterQuote,
          },
        ],
      },
      claim,
      srcs,
      "",
      "c"
    );
    assert.equal(rel.checked, true);
    assert.equal(rel.refuted, refuted, claim);
  }
});

test("completeStructuredReview derives bookkeeping deterministically and never upgrades unknown assertions", () => {
  const checks = Object.fromEntries(
    ["subject", "authority", "time", "population", "conditions"].map((key) => [
      key,
      { status: "matched", claimScope: "Acme annual price", sourceScope: "Acme annual price" },
    ])
  );
  const claim = "Acme costs USD 20 per agent per month when billed annually.";
  const source = { number: 2, excerpt: claim, passages: sourcePassages(2, claim) };
  const assertion = {
    text: claim,
    relation: "entailed",
    claimType: "world_fact",
    basis: "statement",
    explanation: "The source states this price.",
    passages: ["2:0"],
  };
  const valid = completeStructuredReview({
    claims: { a: { evidenceMatch: { checks, assertions: [assertion] } } },
  }).claims[0];
  assert.equal(valid.verdict, "SUPPORTED");
  assert.equal(
    validateEvidenceMatch(valid.evidenceMatch, valid.verdict, [source], claim).verdict,
    "SUPPORTED"
  );

  const unknown = completeStructuredReview({
    claims: {
      a: {
        verdict: "SUPPORTED",
        evidenceMatch: { checks, assertions: [{ ...assertion, relation: "unknown" }] },
      },
    },
  }).claims[0];
  assert.equal(unknown.verdict, "NOT_ENOUGH_EVIDENCE");
});

test("validateRelationshipReview blocks single-char reportQuote bypasses and missing-observation false refutations", () => {
  const srcText =
    "Acme Support Growth costs USD 20 per agent per month only when billed annually in North America.";
  const srcs = [{ number: 1, excerpt: srcText, passages: sourcePassages(1, srcText) }];

  const bypass = validateRelationshipReview(
    {
      id: "c1",
      relationships: [
        {
          claimReference: "c1",
          sourceRelationship: "Matches pricing.",
          scopeRestrictions: [
            {
              condition: "Only when billed annually in North America",
              citationNumber: 1,
              passageId: "1:0",
              reportQuote: "a",
            },
          ],
          relation: "entailed",
          passages: [{ citationNumber: 1, passageId: "1:0" }],
        },
      ],
    },
    "Acme Support Growth costs USD 20 per agent per month.",
    srcs,
    "",
    "c1"
  );
  assert.equal(bypass.supported, false);

  const validQualified = validateRelationshipReview(
    {
      id: "c1",
      relationships: [
        {
          claimReference: "c1",
          sourceRelationship: "Matches annual pricing.",
          scopeRestrictions: [
            {
              condition: "Only when billed annually",
              citationNumber: 1,
              passageId: "1:0",
              reportQuote: "billed annually",
            },
          ],
          relation: "entailed",
          passages: [{ citationNumber: 1, passageId: "1:0" }],
        },
      ],
    },
    "Acme Support Growth costs USD 20 per agent per month when billed annually.",
    srcs,
    "",
    "c1"
  );
  assert.equal(validQualified.supported, true);

  const unmeasuredText = "Long-term survival outcomes were not measured during the 12-week trial.";
  const unmeasuredSrcs = [
    { number: 1, excerpt: unmeasuredText, passages: sourcePassages(1, unmeasuredText) },
  ];
  const unmeasuredRel = validateRelationshipReview(
    {
      id: "c2",
      relationships: [
        {
          claimReference: "c2",
          sourceRelationship: "Trial did not measure survival.",
          scopeRestrictions: [],
          relation: "contradicted",
          passages: [{ citationNumber: 1, passageId: "1:0" }],
          counterQuote: { citationNumber: 1, quote: unmeasuredText },
        },
      ],
    },
    "The drug improves long-term survival.",
    unmeasuredSrcs,
    "",
    "c2"
  );
  assert.equal(unmeasuredRel.refuted, false);
});

test("verificationSchema omits empty enums and source-excerpts resists ReDoS and huge sparse inverted indexes", () => {
  const schema = verificationSchema([{ id: "c1", reportAbsence: true, sources: [] }]);
  const sourceNumSchema =
    schema.properties.claims.properties.c1.properties.absenceScan.items.properties.sourceNumber;
  assert.equal("enum" in sourceNumSchema, false);

  const scopeSchema = claimScopeSchema([]);
  assert.equal("enum" in scopeSchema.properties.claims.items.properties.id, false);

  assert.equal(decodeEntities("p &lt; 0.05 &amp; &#x2212;2.1"), "p < 0.05 & −2.1");

  const t0 = performance.now();
  readableHtml("<!--".repeat(25000));
  readableHtml("<script>".repeat(25000));
  readableMarkdown("x\n".repeat(25000));
  const inv = abstractFromInvertedIndex({ hello: [0], world: [10_000_000], bad: "oops" });
  const elapsedMs = performance.now() - t0;
  assert.equal(inv, "hello");
  assert.ok(elapsedMs < 250, `Expected linear-time processing, took ${elapsedMs.toFixed(1)}ms`);
});
