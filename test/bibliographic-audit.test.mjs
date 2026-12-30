import test from "node:test";
import assert from "node:assert/strict";
import {
  auditBibliographicReferences,
  auditSingleReference,
  compareMetadataToCanonical,
  extractArxivIdFromText,
  extractDoiFromText,
  extractPmidFromText,
  extractSurnames,
  extractUrlFromText,
  parseReferenceString,
  titleSimilarity,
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

test("extractDoiFromText, extractArxivIdFromText, extractPmidFromText, and extractUrlFromText handle edge cases without regressions", () => {
  // Forward-scanned balanced parens/brackets/SICI DOIs
  assert.equal(
    extractDoiFromText("See [study](https://doi.org/10.1038/s41586-021-03819-2)[2]."),
    "10.1038/s41586-021-03819-2"
  );
  assert.equal(
    extractDoiFromText("(10.1038/s41586-021-03819-2)(2021)"),
    "10.1038/s41586-021-03819-2"
  );
  assert.equal(
    extractDoiFromText("10.1002/(SICI)1097-0258(19980815)17:15/16<1661::AID-SIM968>3.0.CO;2-2"),
    "10.1002/(SICI)1097-0258(19980815)17:15/16<1661::AID-SIM968>3.0.CO;2-2"
  );
  assert.equal(
    extractDoiFromText("10.1175/1520-0493(1994)122[0927:TSMECM]2.0.CO;2"),
    "10.1175/1520-0493(1994)122[0927:TSMECM]2.0.CO;2"
  );
  assert.equal(
    extractDoiFromText("https://doi.org/10.1038/s41586-021-03819-2?utm_source=x#top"),
    "10.1038/s41586-021-03819-2"
  );
  assert.equal(extractDoiFromText("Price is $210.1000/year"), null);

  // Classic pre-2007 arXiv IDs, /html/ URLs, and no 6-digit truncation
  assert.equal(extractArxivIdFromText("arXiv:hep-th/9901001v2"), "hep-th/9901001");
  assert.equal(extractArxivIdFromText("https://arxiv.org/abs/math.AG/0601001"), "math.AG/0601001");
  assert.equal(extractArxivIdFromText("https://arxiv.org/html/2401.12345v1"), "2401.12345");
  assert.equal(extractArxivIdFromText("https://arxiv.org/abs/2401.123456"), null);
  assert.equal(extractDoiFromText("arXiv:hep-th/9901001"), "10.48550/arXiv.hep-th/9901001");

  // 1-5 digit PMIDs, legacy PubMed URLs, and no 10-digit truncation
  assert.equal(extractPmidFromText("PMID: 12345"), "12345");
  assert.equal(
    extractPmidFromText("https://www.ncbi.nlm.nih.gov/pubmed/34265844"),
    "34265844"
  );
  assert.equal(extractPmidFromText("https://pubmed.ncbi.nlm.nih.gov/1234567890"), null);

  // Balanced-paren URL extraction (Wikipedia & Elsevier PII)
  assert.equal(
    extractUrlFromText("See (https://en.wikipedia.org/wiki/Transformer_(deep_learning_architecture))."),
    "https://en.wikipedia.org/wiki/Transformer_(deep_learning_architecture)"
  );
  assert.equal(
    extractUrlFromText("https://doi.org/10.1016/S0140-6736(97)11096-0"),
    "https://doi.org/10.1016/S0140-6736(97)11096-0"
  );
});

test("parseReferenceString, extractSurnames, titleSimilarity, and compareMetadataToCanonical handle IEEE, 2-letter surnames, fake first author, and PMID+bad DOI", () => {
  const ieee = parseReferenceString("[1] A. Vaswani, N. Shazeer. Attention Is All You Need. NeurIPS 2017.");
  assert.equal(ieee.authors, "A. Vaswani, N. Shazeer");
  assert.equal(ieee.title, "Attention Is All You Need");
  assert.equal(ieee.journal, "NeurIPS");

  const question = parseReferenceString("Vaswani, A. (2017). Is Attention All You Need? NeurIPS.");
  assert.equal(question.title, "Is Attention All You Need?");
  assert.equal(question.journal, "NeurIPS");

  const trailingSlash = parseReferenceString("[1] Docs. https://example.com/workers/");
  assert.equal(trailingSlash.title, "Docs");

  // 2-letter surnames (Li, Wu) must NOT be swapped to given names
  assert.deepEqual(extractSurnames(["Wei Li", "Jie Wu"]), ["li", "wu"]);
  assert.deepEqual(extractSurnames("Jumper JM, Evans R"), ["jumper", "evans"]);
  const liResult = compareMetadataToCanonical(
    { id: "li", title: "Deep Learning", authors: "Li, W., Wu, J.", year: "2020" },
    {
      title: "Deep Learning",
      authors: ["Wei Li", "Jie Wu"],
      authorSummary: "Wei Li & Jie Wu",
      year: "2020",
      registry: "crossref",
    }
  );
  assert.equal(liResult.status, "verified");

  // Fabricated first author must fail even if a co-author matches
  const fakeFirst = compareMetadataToCanonical(
    { id: "ff", title: "Attention Is All You Need", authors: "FakeAuthor, Z., Shazeer, N.", year: "2017" },
    {
      title: "Attention Is All You Need",
      authors: ["Ashish Vaswani", "Noam Shazeer"],
      authorSummary: "Ashish Vaswani & Noam Shazeer",
      year: "2017",
      registry: "crossref",
    }
  );
  assert.equal(fakeFirst.status, "major_inconsistency");
  assert.ok(fakeFirst.discrepancies.some((d) => d.field === "authors" && d.severity === "major"));

  // Short generic prefix must not inflate to 0.88
  assert.ok(
    titleSimilarity(
      "A study of clinical outcomes",
      "A study of clinical outcomes in pediatric acute myeloid leukemia across 14 european centers"
    ) < 0.65
  );
});

test("auditSingleReference fails closed to unverifiable on partial upstream outage, catches PMID+wrong DOI, and blocks SSRF/data URLs", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // 1. Partial outage (CrossRef 404 on DataCite arXiv DOI + OpenAlex 429) -> unverifiable
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("api.crossref.org/works/10.48550")) return new Response("{}", { status: 404 });
    if (u.includes("api.crossref.org/works?query")) {
      return new Response(JSON.stringify({ message: { items: [] } }), { status: 200 });
    }
    if (u.includes("api.openalex.org")) return new Response("rate limited", { status: 429 });
    return new Response("{}", { status: 404 });
  };
  const partial = await auditSingleReference({
    id: "arxiv-outage",
    rawText: "[1] Vaswani, A. (2017). Attention Is All You Need. arXiv:1706.03762",
  });
  assert.equal(partial.status, "unverifiable");

  // 2. Valid PMID + fabricated DOI -> major_inconsistency
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("esummary.fcgi")) {
      return new Response(
        JSON.stringify({
          result: {
            uids: ["34265844"],
            "34265844": {
              title: "Highly accurate protein structure prediction with AlphaFold.",
              authors: [{ name: "Jumper J" }],
              pubdate: "2021",
              fulljournalname: "Nature",
              articleids: [{ idtype: "doi", value: "10.1038/s41586-021-03819-2" }],
            },
          },
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };
  const pmidBadDoi = await auditSingleReference({
    id: "pmid-bad-doi",
    title: "Highly accurate protein structure prediction with AlphaFold",
    authors: "Jumper J",
    year: "2021",
    pmid: "34265844",
    doi: "10.9999/completely.fabricated.doi",
  });
  assert.equal(pmidBadDoi.status, "major_inconsistency");
  assert.ok(pmidBadDoi.discrepancies.some((d) => d.field === "doi" && d.severity === "major"));

  // 3. SSRF / data: URLs never fetched and never verified
  const touchedUrls = [];
  globalThis.fetch = async (url) => {
    touchedUrls.push(String(url));
    if (String(url) === "https://public.example/redirect") {
      return new Response("", {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    }
    return new Response("ok", { status: 200 });
  };
  for (const badUrl of [
    "data:text/plain,fake",
    "http://127.0.0.1:8080/admin",
    "http://169.254.169.254/latest/meta-data/",
    "https://public.example/redirect",
  ]) {
    const res = await auditSingleReference(
      { id: "ssrf", url: badUrl },
      { useExa: false }
    );
    assert.equal(res.status, "major_inconsistency", badUrl);
  }
  assert.ok(!touchedUrls.some((u) => u.includes("127.0.0.1") || u.includes("169.254.169.254") || u.startsWith("data:")));

  // 4. Concurrency <= 0 and maxItems = 0 guards
  assert.deepEqual(await auditBibliographicReferences([{ id: "x", rawText: "x" }], { maxItems: 0 }), []);
  const concRes = await auditBibliographicReferences([{ id: "x", url: "http://127.0.0.1/" }], {
    concurrency: 0,
    useExa: false,
  });
  assert.equal(concRes.length, 1);
  assert.equal(concRes[0].status, "major_inconsistency");

  // 5. Transient CrossRef HTTP 429 retries and still detects a fabricated title-only reference
  let crossRefSearchAttempts = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("api.crossref.org/works?query.bibliographic=")) {
      crossRefSearchAttempts++;
      if (crossRefSearchAttempts === 1) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "1" },
        });
      }
      return new Response(JSON.stringify({ message: { items: [] } }), { status: 200 });
    }
    if (u.includes("api.openalex.org/works?search=")) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  const retriedFab = await auditSingleReference({
    id: "fab-retry",
    rawText:
      "[1] Nobody, Z. (2025). Completely Fabricated Quantum Protein Attention Paper. Imaginary Journal.",
  });
  assert.equal(crossRefSearchAttempts, 2);
  assert.equal(retriedFab.status, "major_inconsistency");
});
