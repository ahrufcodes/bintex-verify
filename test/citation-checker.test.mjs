import test from "node:test";
import assert from "node:assert/strict";
import { runCitationCheck } from "../dist/citation-checker.js";

test("runCitationCheck runs Tier 1 + Tier 2, catches orphans, and enforces deterministic verbatim quotes", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const realAbstract =
    "We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely. Experiments on two machine translation tasks show these models to be superior in quality while being more parallelizable.";

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("api.crossref.org/works/10.5555%2F3295222.3295349")) {
      return new Response(
        JSON.stringify({
          message: {
            DOI: "10.5555/3295222.3295349",
            title: ["Attention Is All You Need"],
            author: [{ given: "Ashish", family: "Vaswani" }],
            issued: { "date-parts": [[2017]] },
            "container-title": ["NeurIPS"],
            abstract: `<jats:p>${realAbstract}</jats:p>`,
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.openalex.org") || u.includes("api.crossref.org")) {
      return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  const draft = [
    "The Transformer architecture removes recurrence and relies purely on attention mechanisms [1].",
    "Quantum teleportation triples GPU throughput in data centers [9].",
    "A fabricated 2025 clinical study supposedly cured aging completely [2].",
    "",
    "References",
    "[1] Vaswani, A. (2019). Attention Is All You Need. NeurIPS. https://doi.org/10.5555/3295222.3295349",
    "[2] Nobody, Z. (2025). Completely Fabricated Quantum Longevity Breakthrough Study. Imaginary Journal.",
  ].join("\n");

  const judgedIds = [];
  const report = await runCitationCheck({
    text: draft,
    checkClaims: true,
    judgeBatch: async (batch) => {
      for (const item of batch) judgedIds.push(item.id);
      return batch.map((item) => ({
        id: item.id,
        verdict: "supported",
        reason: "The abstract states the Transformer relies solely on attention mechanisms.",
        sourceRefId: item.sources[0]?.refId,
        quote: "This invented paraphrase does not appear verbatim in the paper text.",
      }));
    },
  });

  assert.equal(report.summary.referencesTotal, 2);
  assert.equal(report.references[0].status, "major_inconsistency");
  assert.ok(report.references[0].suggestedCitation?.includes("(2017)"));
  assert.equal(report.references[1].status, "major_inconsistency");
  assert.equal(report.references[1].canonical, null);

  assert.equal(report.summary.claimsTotal, 3);
  assert.deepEqual(judgedIds, ["claim-1"]);
  assert.equal(report.claims[0].verdict, "supported");
  assert.ok(report.claims[0].evidenceQuote);
  assert.ok(!report.claims[0].evidenceQuote.includes("invented paraphrase"));
  assert.ok(
    realAbstract.includes(report.claims[0].evidenceQuote.replace(/^\.\.\.|…$/g, "").slice(0, 40))
  );

  assert.equal(report.claims[1].verdict, "unsupported");
  assert.deepEqual(report.claims[1].orphanMarkers, ["[9]"]);
  assert.equal(report.summary.orphanCitations, 1);

  assert.equal(report.claims[2].verdict, "unsupported");
});

test("runCitationCheck hydrates web source text via Exa Contents for Tier 2 verification", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const webText =
    "Cloudflare Workers runs JavaScript and WebAssembly isolates across over 300 cities globally with zero cold-start overhead on V8 isolates.";

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/contents")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              url: "https://developers.cloudflare.com/workers/",
              title: "Cloudflare Workers Documentation",
              text: webText,
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
  };

  const draft = [
    "Cloudflare Workers executes V8 isolates globally across over 300 cities [1].",
    "",
    "References",
    "[1] Cloudflare Workers Documentation. https://developers.cloudflare.com/workers/",
  ].join("\n");

  const report = await runCitationCheck({
    text: draft,
    checkClaims: true,
    exa: { apiKey: "test-exa-key" },
  });

  assert.equal(report.references[0].status, "verified");
  assert.equal(report.references[0].matchedBy, "exa");
  assert.ok(report.claims[0].evidenceQuote?.includes("300 cities"));
});
