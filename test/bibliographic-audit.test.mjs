import test from "node:test";
import assert from "node:assert/strict";
import {
  auditSingleReference,
  compareMetadataToCanonical,
  extractArxivIdFromText,
  extractDoiFromText,
  parseReferenceString,
} from "../dist/bibliographic-audit.js";

test("extractArxivIdFromText and extractDoiFromText normalize arXiv IDs and URLs to DataCite DOIs", () => {
  assert.equal(extractArxivIdFromText("Vaswani et al. (2017). arXiv:1706.03762v7"), "1706.03762");
  assert.equal(extractArxivIdFromText("https://arxiv.org/abs/2005.14165"), "2005.14165");
  assert.equal(extractDoiFromText("arXiv:1706.03762"), "10.48550/arXiv.1706.03762");
  assert.equal(
    extractDoiFromText("https://arxiv.org/pdf/2005.11401v4.pdf"),
    "10.48550/arXiv.2005.11401"
  );
  // Preserve balanced parentheses in Elsevier PII DOIs while stripping enclosing prose parens
  assert.equal(
    extractDoiFromText("10.1016/S0140-6736(97)11096-0"),
    "10.1016/S0140-6736(97)11096-0"
  );
  assert.equal(
    extractDoiFromText("(https://doi.org/10.1016/S0140-6736(97)11096-0)."),
    "10.1016/S0140-6736(97)11096-0"
  );
  assert.equal(
    extractDoiFromText("(10.1038/s41586-021-03819-2)"),
    "10.1038/s41586-021-03819-2"
  );
});

test("parseReferenceString extracts authors, year, title, journal, DOI, and PMID cleanly", () => {
  const apa = parseReferenceString(
    "[1] Vaswani, A., Shazeer, N., & Parmar, N. (2017). Attention Is All You Need. NeurIPS. https://doi.org/10.48550/arXiv.1706.03762"
  );
  assert.equal(apa.year, "2017");
  assert.equal(apa.title, "Attention Is All You Need");
  assert.equal(apa.doi, "10.48550/arXiv.1706.03762");
  assert.ok(apa.authors && apa.authors.includes("Vaswani"));

  const vancouver = parseReferenceString(
    "2. Jumper J, Evans R, Pritzel A. Highly accurate protein structure prediction with AlphaFold. Nature. 2021;596:583-589. PMID: 34265844"
  );
  assert.equal(vancouver.year, "2021");
  assert.equal(vancouver.pmid, "34265844");
  assert.equal(vancouver.title, "Highly accurate protein structure prediction with AlphaFold");
  assert.equal(vancouver.journal, "Nature");
});

test("compareMetadataToCanonical classifies verified, minor (±1 year/venue), and major drift", () => {
  const canonical = {
    title: "Attention Is All You Need",
    authors: ["Ashish Vaswani", "Noam Shazeer", "Niki Parmar"],
    authorSummary: "Ashish Vaswani, Noam Shazeer, & Niki Parmar",
    year: "2017",
    journal: "Advances in Neural Information Processing Systems",
    doi: "10.5555/3295222.3295349",
    url: "https://doi.org/10.5555/3295222.3295349",
    registry: "crossref",
  };

  const clean = compareMetadataToCanonical(
    {
      id: "r1",
      title: "Attention Is All You Need",
      authors: "Vaswani, A., Shazeer, N.",
      year: "2017",
      journal: "NeurIPS",
    },
    canonical
  );
  assert.equal(clean.status, "verified");
  assert.equal(clean.discrepancies.length, 0);

  const minorYear = compareMetadataToCanonical(
    {
      id: "r2",
      title: "Attention Is All You Need",
      authors: "Vaswani, A.",
      year: "2018",
      journal: "NeurIPS",
    },
    canonical
  );
  assert.equal(minorYear.status, "minor_inconsistency");
  assert.equal(minorYear.discrepancies[0].field, "year");
  assert.equal(minorYear.discrepancies[0].severity, "minor");

  const majorDrift = compareMetadataToCanonical(
    {
      id: "r3",
      title: "Attention Is All You Need",
      authors: "FakeAuthor, Z.",
      year: "2021",
    },
    canonical
  );
  assert.equal(majorDrift.status, "major_inconsistency");
  assert.ok(majorDrift.discrepancies.some((d) => d.field === "year" && d.severity === "major"));
  assert.ok(majorDrift.discrepancies.some((d) => d.field === "authors" && d.severity === "major"));
});

test("auditSingleReference catches a 404 DOI, finds the real paper by title, and suggests 1-click DOI fix", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("10.9999%2Fbroken.doi")) {
      return new Response("{}", { status: 404 });
    }
    if (u.includes("api.openalex.org/works?search=")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "https://openalex.org/W2963403868",
              doi: "https://doi.org/10.5555/3295222.3295349",
              display_name: "Attention Is All You Need",
              publication_year: 2017,
              authorships: [{ author: { display_name: "Ashish Vaswani" } }],
              primary_location: { source: { display_name: "NeurIPS" } },
              abstract_inverted_index: {
                The: [0],
                dominant: [1],
                sequence: [2],
                transduction: [3],
                models: [4],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.crossref.org/works?query.bibliographic=")) {
      return new Response(JSON.stringify({ message: { items: [] } }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  const result = await auditSingleReference({
    id: "ref-broken-doi",
    rawText:
      "[1] Vaswani, A. (2017). Attention Is All You Need. NeurIPS. https://doi.org/10.9999/broken.doi",
  });

  assert.equal(result.status, "major_inconsistency");
  assert.equal(result.matchedBy, "openalex");
  assert.ok(result.discrepancies.some((d) => d.field === "doi" && d.severity === "major"));
  assert.equal(result.canonical?.doi, "10.5555/3295222.3295349");
  assert.ok(result.suggestedCitation?.includes("10.5555/3295222.3295349"));
  assert.ok(result.canonical?.abstract?.includes("dominant sequence transduction"));
});

test("auditSingleReference reports honest unverifiable on upstream outage", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => {
    throw new Error("ETIMEDOUT");
  };

  const result = await auditSingleReference({
    id: "ref-outage",
    rawText:
      "[1] Jumper, J. (2021). Highly accurate protein structure prediction with AlphaFold. Nature.",
  });

  assert.equal(result.status, "unverifiable");
  assert.equal(result.matchedBy, null);
});

test("auditSingleReference verifies web URLs via native Exa Contents when API key is provided", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/contents")) {
      assert.equal(init?.headers?.["x-api-key"], "test-exa-key");
      return new Response(
        JSON.stringify({
          results: [
            {
              url: "https://docs.example.org/pricing",
              title: "Example Cloud Pricing",
              publishedDate: "2026-06-01T00:00:00Z",
              text: "The Pro tier costs $29 per seat per month when billed annually.",
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
  };

  const result = await auditSingleReference(
    { id: "web-1", rawText: "[1] Example Cloud Pricing. https://docs.example.org/pricing" },
    { exa: { apiKey: "test-exa-key" } }
  );

  assert.equal(result.status, "verified");
  assert.equal(result.matchedBy, "exa");
  assert.equal(result.canonical?.registry, "exa");
  assert.ok(result.canonical?.abstract?.includes("$29 per seat per month"));
});
