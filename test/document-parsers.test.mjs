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
import { extractSurnames } from "../dist/bibliographic-audit.js";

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

test("parseBibTeX handles whitespace before paren, @comment blocks, braces inside quotes, classic arXiv eprints, and author surnames", () => {
  const bib = `
@comment{ note, @article{ghost, title={Should Be Ignored}} }
@article (k1,
  title = "Foo } Bar" # " Baz",
  author = {Vaswani, Ashish and Shazeer, Noam and G{\\'o}mez, Aidan},
  year = 2017,
  eprint = {hep-th/9901001},
  pmid = {not-a-pmid&inject=1}
)
@article{k2,
  title = {Second Entry},
  year = {2021}
}`;
  const entries = parseBibTeX(bib);
  assert.deepEqual(
    entries.map((e) => e.citeKey),
    ["k1", "k2"]
  );
  assert.equal(entries[0].fields.title, "Foo Bar Baz");
  assert.equal(entries[0].fields.year, "2017");

  const structured = bibTeXToStructuredCitations(bib);
  assert.equal(structured[0].url, "https://arxiv.org/abs/hep-th/9901001");
  assert.equal(structured[0].pmid, undefined);
  assert.deepEqual(extractSurnames(structured[0].authors), ["vaswani", "shazeer", "gomez"]);
});

test("normalizeLatexDocument strips comments after \\\\ line breaks and parses \\bibitem fields cleanly", () => {
  const tex = `
\\begin{document}
Accuracy improved by 50\\% on benchmark tasks \\\\% \\cite{commented_out}
Batch normalization accelerates training \\cite{ioffe2015}.
\\begin{thebibliography}{9}
\\bibitem{ioffe2015} Ioffe, S. and Szegedy, C. (2015). Batch Normalization. ICML. https://doi.org/10.48550/arXiv.1502.03167
\\end{thebibliography}
\\end{document}`;
  const normalized = normalizeLatexDocument(tex);
  assert.deepEqual(normalized.missingCiteKeys, []);
  assert.equal(normalized.citations.length, 1);
  assert.equal(normalized.citations[0].title, "Batch Normalization");
  assert.equal(normalized.citations[0].year, "2015");
  assert.equal(normalized.citations[0].doi, "10.48550/arXiv.1502.03167");
  assert.ok(normalized.citations[0].authors?.includes("Ioffe"));
});
