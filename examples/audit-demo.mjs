#!/usr/bin/env node
/**
 * Quick demo of bintex-verify on examples/sample-manuscript.md.
 *
 * By default runs completely offline with mocked CrossRef/OpenAlex/PubMed
 * responses so anyone can verify the pipeline in <1 second without network
 * access. Pass `--live` to hit live CrossRef, OpenAlex, PubMed, and (if
 * EXA_API_KEY is set) Exa Contents.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCitationCheck } from "../dist/index.js";
import { formatReportMarkdown } from "../dist/cli.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const manuscriptPath = path.join(__dirname, "sample-manuscript.md");
const text = fs.readFileSync(manuscriptPath, "utf8");
const live = process.argv.includes("--live");

const originalFetch = globalThis.fetch;

if (!live) {
  const transformerAbstract =
    "We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.";
  const alphafoldAbstract =
    "Here we provide the first computational method that can regularly predict protein structures with atomic accuracy even in cases in which no similar structure is known.";

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("api.crossref.org/works/10.5555%2F3295222.3295349")) {
      return new Response(
        JSON.stringify({
          message: {
            DOI: "10.5555/3295222.3295349",
            title: ["Attention Is All You Need"],
            author: [
              { given: "Ashish", family: "Vaswani" },
              { given: "Noam", family: "Shazeer" },
              { given: "Niki", family: "Parmar" },
            ],
            issued: { "date-parts": [[2017]] },
            "container-title": ["Advances in Neural Information Processing Systems"],
            abstract: `<jats:p>${transformerAbstract}</jats:p>`,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("esummary.fcgi") && u.includes("34265844")) {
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
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("efetch.fcgi") && u.includes("34265844")) {
      return new Response(
        `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>34265844</PMID><Article><Abstract><AbstractText>${alphafoldAbstract}</AbstractText></Abstract></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`,
        { status: 200, headers: { "Content-Type": "application/xml" } }
      );
    }
    return new Response(JSON.stringify({ results: [], message: { items: [] } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

try {
  const report = await runCitationCheck({ text, checkClaims: true });
  process.stdout.write(formatReportMarkdown(report, `sample-manuscript.md (${live ? "live" : "offline fixture"})`));
} finally {
  globalThis.fetch = originalFetch;
}
