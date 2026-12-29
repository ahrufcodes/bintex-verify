#!/usr/bin/env node
/**
 * Reproducible Citation Audit Benchmark Runner
 *
 * Modes:
 *   npm run bench       -> Offline deterministic fixture replay (fast, zero network, CI-safe)
 *   npm run bench:live  -> Live queries against CrossRef, OpenAlex, and NCBI PubMed
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditBibliographicReferences } from "../dist/bibliographic-audit.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const datasetPath = path.join(__dirname, "citation-audit-bench", "dataset.json");
const dataset = JSON.parse(fs.readFileSync(datasetPath, "utf8"));
const live = process.argv.includes("--live");
const writeResults = process.argv.includes("--write");

const OFFLINE_RECORDS = {
  "10.48550/arxiv.1706.03762": {
    crossref: {
      DOI: "10.48550/arXiv.1706.03762",
      title: ["Attention Is All You Need"],
      author: [
        { given: "Ashish", family: "Vaswani" },
        { given: "Noam", family: "Shazeer" },
        { given: "Niki", family: "Parmar" },
      ],
      issued: { "date-parts": [[2017]] },
      "container-title": ["arXiv"],
    },
  },
  "10.1109/cvpr.2016.90": {
    crossref: {
      DOI: "10.1109/CVPR.2016.90",
      title: ["Deep Residual Learning for Image Recognition"],
      author: [
        { given: "Kaiming", family: "He" },
        { given: "Xiangyu", family: "Zhang" },
        { given: "Shaoqing", family: "Ren" },
        { given: "Jian", family: "Sun" },
      ],
      issued: { "date-parts": [[2016]] },
      "container-title": ["2016 IEEE Conference on Computer Vision and Pattern Recognition (CVPR)"],
    },
  },
  "10.18653/v1/n19-1423": {
    crossref: {
      DOI: "10.18653/v1/N19-1423",
      title: ["BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding"],
      author: [
        { given: "Jacob", family: "Devlin" },
        { given: "Ming-Wei", family: "Chang" },
        { given: "Kenton", family: "Lee" },
        { given: "Kristina", family: "Toutanova" },
      ],
      issued: { "date-parts": [[2019]] },
      "container-title": ["Proceedings of the 2019 Conference of the North"],
    },
  },
  "10.48550/arxiv.2005.14165": {
    crossref: {
      DOI: "10.48550/arXiv.2005.14165",
      title: ["Language Models are Few-Shot Learners"],
      author: [
        { given: "Tom B.", family: "Brown" },
        { given: "Benjamin", family: "Mann" },
        { given: "Nick", family: "Ryder" },
      ],
      issued: { "date-parts": [[2020]] },
      "container-title": ["arXiv"],
    },
  },
  "10.48550/arxiv.2005.11401": {
    crossref: {
      DOI: "10.48550/arXiv.2005.11401",
      title: ["Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks"],
      author: [
        { given: "Patrick", family: "Lewis" },
        { given: "Ethan", family: "Perez" },
        { given: "Aleksandra", family: "Piktus" },
      ],
      issued: { "date-parts": [[2020]] },
      "container-title": ["arXiv"],
    },
  },
  "10.1038/s41586-021-03819-2": {
    crossref: {
      DOI: "10.1038/s41586-021-03819-2",
      title: ["Highly accurate protein structure prediction with AlphaFold"],
      author: [
        { given: "John", family: "Jumper" },
        { given: "Richard", family: "Evans" },
        { given: "Alexander", family: "Pritzel" },
      ],
      issued: { "date-parts": [[2021]] },
      "container-title": ["Nature"],
    },
  },
};

const originalFetch = globalThis.fetch;

if (!live) {
  globalThis.fetch = async (url) => {
    const u = decodeURIComponent(String(url));
    const lower = u.toLowerCase();

    if (lower.includes("esummary.fcgi")) {
      if (lower.includes("34265844")) {
        return new Response(
          JSON.stringify({
            result: {
              uids: ["34265844"],
              "34265844": {
                title: "Highly accurate protein structure prediction with AlphaFold.",
                authors: [{ name: "Jumper J" }, { name: "Evans R" }, { name: "Pritzel A" }],
                pubdate: "2021 Aug",
                fulljournalname: "Nature",
                articleids: [{ idtype: "doi", value: "10.1038/s41586-021-03819-2" }],
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ result: { uids: ["99999999"], "99999999": { error: "not found" } } }),
        { status: 200 }
      );
    }

    if (lower.includes("api.crossref.org/works/")) {
      for (const [doi, rec] of Object.entries(OFFLINE_RECORDS)) {
        if (lower.includes(doi)) {
          return new Response(JSON.stringify({ message: rec.crossref }), { status: 200 });
        }
      }
      return new Response("{}", { status: 404 });
    }

    if (lower.includes("api.openalex.org/works/doi:")) {
      return new Response("{}", { status: 404 });
    }

    if (lower.includes("api.crossref.org/works?query.bibliographic=")) {
      const items = [];
      if (lower.includes("attention is all you need")) {
        items.push(OFFLINE_RECORDS["10.48550/arxiv.1706.03762"].crossref);
      }
      if (lower.includes("deep residual learning")) {
        items.push(OFFLINE_RECORDS["10.1109/cvpr.2016.90"].crossref);
      }
      return new Response(JSON.stringify({ message: { items } }), { status: 200 });
    }

    return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
  };
}

const startedAt = Date.now();
let results;
try {
  results = await auditBibliographicReferences(
    dataset.cases.map((c) => ({ id: c.id, rawText: c.rawText })),
    { maxItems: dataset.cases.length, concurrency: 3, useExa: false }
  );
} finally {
  globalThis.fetch = originalFetch;
}
const durationMs = Date.now() - startedAt;

const byId = new Map(results.map((r) => [r.id, r]));
const categoryStats = {};
let exactMatches = 0;
let canonicalMatches = 0;
let fieldMatches = 0;
let fieldTotal = 0;
const failures = [];

for (const c of dataset.cases) {
  const actual = byId.get(c.id);
  const statusOk = actual?.status === c.expectedStatus;
  const canonicalOk = Boolean(actual?.canonical) === Boolean(c.expectCanonical);
  let fieldOk = true;
  if (c.expectedDiscrepancyField) {
    fieldTotal++;
    fieldOk = Boolean(
      actual?.discrepancies?.some((d) => d.field === c.expectedDiscrepancyField)
    );
    if (fieldOk) fieldMatches++;
  }
  if (statusOk) exactMatches++;
  if (canonicalOk) canonicalMatches++;

  if (!categoryStats[c.category]) {
    categoryStats[c.category] = { total: 0, passed: 0 };
  }
  categoryStats[c.category].total++;
  if (statusOk && canonicalOk && fieldOk) {
    categoryStats[c.category].passed++;
  } else {
    failures.push({
      id: c.id,
      expectedStatus: c.expectedStatus,
      actualStatus: actual?.status,
      expectCanonical: c.expectCanonical,
      hasCanonical: Boolean(actual?.canonical),
      matchedBy: actual?.matchedBy,
      discrepancies: actual?.discrepancies?.map((d) => `${d.field}:${d.severity}`),
    });
  }
}

const summary = {
  benchmark: dataset.name,
  mode: live ? "live" : "offline_fixture",
  ranAt: new Date().toISOString(),
  durationMs,
  totalCases: dataset.cases.length,
  statusExactMatch: `${exactMatches}/${dataset.cases.length}`,
  canonicalRecoveryMatch: `${canonicalMatches}/${dataset.cases.length}`,
  discrepancyFieldMatch: `${fieldMatches}/${fieldTotal}`,
  byCategory: categoryStats,
  failures,
};

process.stdout.write(`# ${dataset.name} (${summary.mode}) — ${durationMs} ms\n\n`);
process.stdout.write(`| Category | Passed | Total |\n| --- | ---: | ---: |\n`);
for (const [cat, st] of Object.entries(categoryStats)) {
  process.stdout.write(`| ${cat} | ${st.passed} | ${st.total} |\n`);
}
process.stdout.write(
  `\nExact status accuracy: ${summary.statusExactMatch} | Canonical recovery: ${summary.canonicalRecoveryMatch} | Discrepancy field: ${summary.discrepancyFieldMatch}\n`
);

if (failures.length > 0) {
  process.stdout.write(`\nMismatches:\n${JSON.stringify(failures, null, 2)}\n`);
}

if (writeResults) {
  const outFile = path.join(
    __dirname,
    "citation-audit-bench",
    live ? "latest-live-results.json" : "latest-offline-results.json"
  );
  fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  process.stdout.write(`\nWrote ${outFile}\n`);
}

if (!live && failures.length > 0) {
  process.exitCode = 1;
}
