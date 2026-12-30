import test from "node:test";
import assert from "node:assert/strict";
import { scanIntegrityFingerprints } from "../dist/integrity-fingerprints.js";

test("scanIntegrityFingerprints detects curated tortured phrases with exact excerpts", () => {
  const text =
    "Recent advances in counterfeit consciousness and irregular woodland models improved early screening for bosom peril across clinical cohorts.";
  const hits = scanIntegrityFingerprints(text);

  assert.equal(hits.length, 3);
  assert.deepEqual(
    hits.map((h) => [h.category, h.matchedPhrase.toLowerCase(), h.expectedTerm]),
    [
      ["tortured_phrase", "counterfeit consciousness", "artificial intelligence"],
      ["tortured_phrase", "irregular woodland", "random forest"],
      ["tortured_phrase", "bosom peril", "breast cancer"],
    ]
  );
  for (const hit of hits) {
    assert.ok(hit.excerpt.toLowerCase().includes(hit.matchedPhrase.toLowerCase()));
    assert.ok(hit.offset >= 0);
  }
});

test("scanIntegrityFingerprints detects literal LLM copy-paste artifacts", () => {
  const text =
    "Introduction. Certainly, here is a rewritten summary of the methodology. As an AI language model, I cannot verify clinical data after my knowledge cutoff. Regenerate response.";
  const hits = scanIntegrityFingerprints(text);

  assert.equal(hits.length, 4);
  assert.ok(hits.every((h) => h.category === "llm_copy_paste_artifact"));
});

test("scanIntegrityFingerprints stays silent on normal scientific prose and respects word boundaries", () => {
  const cleanText =
    "We trained a random forest classifier and deep neural network on breast cancer histopathology slides to measure signal to noise ratios and residual energy dissipation. Unprofound learnings were excluded from the baseline.";
  const hits = scanIntegrityFingerprints(cleanText);
  assert.equal(hits.length, 0);
});
