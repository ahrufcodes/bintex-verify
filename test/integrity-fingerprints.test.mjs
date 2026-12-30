import test from "node:test";
import assert from "node:assert/strict";
import {
  LLM_ARTIFACT_PATTERNS,
  scanIntegrityFingerprints,
} from "../dist/integrity-fingerprints.js";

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
    assert.equal(hit.count, 1);
    assert.equal(hit.inQuotes, false);
  }
});

test("scanIntegrityFingerprints detects literal LLM copy-paste artifacts", () => {
  const text =
    "Introduction. Certainly, here is a rewritten summary of the methodology. As an AI language model, I cannot verify clinical data after my knowledge cutoff. Regenerate response.";
  const hits = scanIntegrityFingerprints(text);

  assert.equal(hits.length, 4);
  assert.ok(hits.every((h) => h.category === "llm_copy_paste_artifact"));
  assert.ok(hits.every((h) => h.inQuotes === false));
});

test("scanIntegrityFingerprints stays silent on normal scientific prose and respects word boundaries", () => {
  const cleanText =
    "We trained a random forest classifier and deep neural network on breast cancer histopathology slides to measure signal to noise ratios and residual energy dissipation. Unprofound learnings were excluded from the baseline.";
  const hits = scanIntegrityFingerprints(cleanText);
  assert.equal(hits.length, 0);
});

test("scanIntegrityFingerprints suppresses cross-domain false positives on legitimate scientific prose", () => {
  const legitimateProse = [
    "Children with profound learning disabilities and severe learning impairments require tailored clinical interventions.",
    "Knockout mice exhibited profound learning and memory deficits in the Morris water maze.",
    "Acute cardiovascular breakdown during septic shock increases ICU mortality.",
    "Endodontic therapy aims to preserve remaining vitality of the dental pulp, while forestry surveys assess remaining vitality of drought-stressed trees.",
    "DNA possesses enormous information storage capacity, and markets suffer from enormous information asymmetry.",
    "We construct a minimal finite-state machine realizing the protocol for an Internet of Things (IoT) hub.",
    "Continuous-cover silviculture maintains irregular woodland structure and diverse understory habitats.",
    "Foraging dynamics in a subterranean insect colony were observed across three termite mounds.",
    "Recent neuroimmunology reviews evaluate the Alzheimer's infection hypothesis alongside amyloid cascades.",
  ].join(" ");

  const hits = scanIntegrityFingerprints(legitimateProse);
  assert.deepEqual(hits, []);
});

test("scanIntegrityFingerprints catches contextual tortured phrases when ML/WSN/clinical context is present", () => {
  const spunText = [
    "We trained a profound learning classifier on radiology datasets to achieve 97% accuracy.",
    "Cluster head selection used remaining vitality of wireless sensor nodes in LEACH routing.",
    "Patients with congestive cardiovascular breakdown and reduced ejection fraction were stratified.",
    "Enormous information analytics on Hadoop and cloud figuring pipelines scaled linearly.",
    "Subterranean insect colony optimization solved the routing heuristic.",
  ].join(" ");

  const hits = scanIntegrityFingerprints(spunText);
  const terms = new Set(hits.map((h) => h.expectedTerm));
  assert.ok(terms.has("deep learning"));
  assert.ok(terms.has("residual energy"));
  assert.ok(terms.has("heart failure"));
  assert.ok(terms.has("big data"));
  assert.ok(terms.has("cloud computing"));
  assert.ok(terms.has("ant colony optimization"));
});

test("scanIntegrityFingerprints handles curly apostrophes, line breaks, hyphens, plurals, repeat counts, and Turkish İ offsets", () => {
  const text =
    "İstanbul University evaluated Parkinson\u2019s infection and Alzheimer\u2019s infection using counterfeit\nconsciousness, flag-to-clamor filters, and bolster vector machines. Counterfeit consciousness outperformed prior counterfeit consciousness baselines. Certainly, here\u2019s a revised summary. I don\u2019t have access to real\u2011time records.";

  const hits = scanIntegrityFingerprints(text);
  const byExpected = new Map(hits.map((h) => [h.expectedTerm ?? h.matchedPhrase.toLowerCase(), h]));

  // Exact UTF-16 offset & slice despite preceding Turkish dotted capital İ
  const aiHit = byExpected.get("artificial intelligence");
  assert.ok(aiHit);
  assert.equal(aiHit.count, 3);
  assert.equal(aiHit.offsets?.length, 3);
  assert.equal(text.slice(aiHit.offset, aiHit.offset + aiHit.matchedPhrase.length), aiHit.matchedPhrase);
  assert.match(aiHit.matchedPhrase, /^counterfeit\s+consciousness$/i);

  // Curly apostrophes, hyphens, and plurals
  assert.ok(byExpected.has("Parkinson's disease"));
  assert.ok(byExpected.has("Alzheimer's disease"));
  assert.ok(byExpected.has("signal to noise"));
  assert.ok(byExpected.has("support vector machine"));

  // LLM artifacts with curly apostrophes and non-breaking hyphen
  const llmHits = hits.filter((h) => h.category === "llm_copy_paste_artifact");
  assert.equal(llmHits.length, 2);

  // Exported LLM_ARTIFACT_PATTERNS must not have mutated lastIndex state
  assert.ok(LLM_ARTIFACT_PATTERNS.every((p) => p.regex.lastIndex === 0));
});

test("scanIntegrityFingerprints marks quoted LLM refusals and blockquotes with inQuotes=true", () => {
  const nlpPaper = [
    'In our refusal benchmark, GPT-4 replied: "As an AI language model, I cannot assist with this request."',
    "Another system output was quoted verbatim: \u201cCertainly, here\u2019s a revised paragraph.\u201d",
    "> Regenerate response",
    "The reviewer noted \u2018I don\u2019t have access to real-time data\u2019 in Table 2.",
  ].join("\n");

  const hits = scanIntegrityFingerprints(nlpPaper);
  assert.equal(hits.length, 4);
  assert.ok(hits.every((h) => h.inQuotes === true));
});
