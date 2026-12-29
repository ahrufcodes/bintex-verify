import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bibTeXToStructuredCitations,
  normalizeLatexDocument,
  parseBibTeX,
} from "../dist/document-parsers.js";
import { extractCitedClaimsFromDraft, extractDraftReferences } from "../dist/citation-checker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("parseBibTeX extracts nested braces, DOIs, PMIDs, and arXiv eprints", () => {
  const bib = `
@inproceedings{vaswani2017,
  title = {{Attention Is All You Need}},
  author = {Vaswani, Ashish and Shazeer, Noam},
  booktitle = {NeurIPS},
  year = 2017,
  doi = {10.5555/3295222.3295349}
}
@misc{preprint2025,
  title = "Fast Verification",
  author = "Doe, Jane",
  year = {2025},
  eprint = {2501.01234}
}`;
  const entries = parseBibTeX(bib);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].fields.title, "Attention Is All You Need");
  assert.equal(entries[0].fields.year, "2017");

  const structured = bibTeXToStructuredCitations(bib);
  assert.equal(structured[0].doi, "10.5555/3295222.3295349");
  assert.equal(structured[1].url, "https://arxiv.org/abs/2501.01234");
});

test("normalizeLatexDocument resolves \\cite keys to numeric markers and flags missing keys as orphans", () => {
  const tex = fs.readFileSync(path.join(__dirname, "../examples/sample-paper.tex"), "utf8");
  const bib = fs.readFileSync(path.join(__dirname, "../examples/sample-refs.bib"), "utf8");

  const normalized = normalizeLatexDocument(tex, bib);
  assert.equal(normalized.citations.length, 2);
  assert.deepEqual(normalized.missingCiteKeys, ["ghost2026"]);
  assert.ok(normalized.text.includes("[1]"));
  assert.ok(normalized.text.includes("[2]"));

  const { bodyText, references } = extractDraftReferences(normalized.text, normalized.citations);
  const claims = extractCitedClaimsFromDraft(bodyText, references);
  assert.equal(claims.length, 3);
  assert.equal(claims[2].orphanMarkers.length, 1);
});
