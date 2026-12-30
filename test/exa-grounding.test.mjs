import test from "node:test";
import assert from "node:assert/strict";
import { exaGetContents, exaSearch, findExaContent, groundClaimWithExa } from "../dist/exa.js";
import { validateEvidenceMatch } from "../dist/evidence-match.js";

test("exaSearch sends x-api-key and contents.highlights/text and parses structured results", async () => {
  let seenUrl = "";
  let seenHeaders = {};
  let seenBody = {};

  const mockFetch = async (url, init) => {
    seenUrl = String(url);
    seenHeaders = init.headers;
    seenBody = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        requestId: "req-123",
        resolvedSearchType: "auto",
        results: [
          {
            id: "https://arxiv.org/abs/1706.03762",
            url: "https://arxiv.org/abs/1706.03762",
            title: "Attention Is All You Need",
            author: "Ashish Vaswani",
            publishedDate: "2017-06-12T00:00:00Z",
            score: 0.94,
            text: "We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.",
            highlights: ["dispensing with recurrence and convolutions entirely."],
            highlightScores: [0.91],
          },
        ],
      }),
      { status: 200 }
    );
  };

  const res = await exaSearch("Transformer removes recurrence", {
    apiKey: "exa-secret",
    category: "research paper",
    numResults: 3,
    fetchFn: mockFetch,
  });

  assert.equal(seenUrl, "https://api.exa.ai/search");
  assert.equal(seenHeaders["x-api-key"], "exa-secret");
  assert.equal(seenBody.category, "research paper");
  assert.equal(seenBody.numResults, 3);
  assert.ok(seenBody.contents.highlights);
  assert.ok(seenBody.contents.text);
  assert.equal(res.requestId, "req-123");
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].title, "Attention Is All You Need");
});

test("exaGetContents uses root-level urls/text and normalizes trailing slashes", async () => {
  let seenBody = {};
  const mockFetch = async (_url, init) => {
    seenBody = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        results: [
          {
            url: "https://example.org/doc/",
            title: "Example Doc",
            text: "Verbatim text extracted by Exa Contents API.",
          },
        ],
      }),
      { status: 200 }
    );
  };

  const map = await exaGetContents(["https://example.org/doc"], {
    apiKey: "exa-secret",
    maxCharacters: 2000,
    fetchFn: mockFetch,
  });

  assert.deepEqual(seenBody.urls, ["https://example.org/doc"]);
  assert.deepEqual(seenBody.text, { maxCharacters: 2000 });
  const hit = findExaContent(map, "https://example.org/doc#section-1");
  assert.equal(hit?.title, "Example Doc");
  assert.ok(hit?.text?.includes("Verbatim text extracted"));
});

test("groundClaimWithExa builds numbered verbatim passages ready for proof checking", async () => {
  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        requestId: "req-ground",
        results: [
          {
            url: "https://nature.com/articles/s41586-021-03819-2",
            title: "Highly accurate protein structure prediction with AlphaFold",
            text: "Here we provide the first computational method that can regularly predict protein structures with atomic accuracy even in cases in which no similar structure is known.",
            highlights: ["regularly predict protein structures with atomic accuracy"],
          },
        ],
      }),
      { status: 200 }
    );

  const grounded = await groundClaimWithExa(
    "AlphaFold predicts protein structures with atomic accuracy",
    { apiKey: "exa-secret", fetchFn: mockFetch }
  );

  assert.equal(grounded.provider, "exa");
  assert.equal(grounded.sources.length, 1);
  assert.equal(grounded.sources[0].number, 1);
  assert.ok(grounded.sources[0].passages.length >= 1);
  assert.equal(grounded.sources[0].passages[0].id, "1:0");
  assert.ok(grounded.sources[0].passages[0].quote.includes("atomic accuracy"));
});

test("exaSearch fails fast with clear error when EXA_API_KEY is missing", async (t) => {
  const prev = process.env.EXA_API_KEY;
  delete process.env.EXA_API_KEY;
  t.after(() => {
    if (prev !== undefined) process.env.EXA_API_KEY = prev;
  });
  await assert.rejects(() => exaSearch("test claim"), /EXA_API_KEY is required/);
});

test("groundClaimWithExa passages split on omission markers so validateEvidenceMatch succeeds", async () => {
  const longText = Array.from(
    { length: 12 },
    (_, i) =>
      `Paragraph ${i}: ` +
      (i === 0 || i === 10
        ? "AlphaFold predicts protein structures with atomic accuracy for novel targets."
        : "Unrelated filler text discussing scheduling logistics and administrative procedures.") +
      " Additional filler sentence to span multiple chunks cleanly.".repeat(4)
  ).join("\n\n");

  const grounded = await groundClaimWithExa(
    "AlphaFold predicts protein structures with atomic accuracy",
    {
      apiKey: "exa-secret",
      maxCharacters: 1200,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [{ url: "https://example.org/p", title: "AlphaFold", text: longText }],
          }),
          { status: 200 }
        ),
    }
  );

  assert.ok(grounded.sources[0].excerpt.includes("[... source text omitted ...]"));
  assert.ok(
    grounded.sources[0].passages.every((p) => !p.quote.includes("[... source text omitted ...]"))
  );
  const checks = Object.fromEntries(
    ["subject", "authority", "time", "population", "conditions"].map((k) => [
      k,
      { status: "matched", claimScope: "AlphaFold accuracy", sourceScope: "AlphaFold accuracy" },
    ])
  );
  const validated = validateEvidenceMatch(
    { checks, passages: [{ citationNumber: 1, passageId: grounded.sources[0].passages[0].id }] },
    "SUPPORTED",
    grounded.sources
  );
  assert.equal(validated.verdict, "SUPPORTED");
});

test("exaGetContents filters private/non-HTTP URLs and batches >25 public URLs", async () => {
  const batchSizes = [];
  const sentUrls = [];
  const urls = [
    "http://127.0.0.1:8080/secret",
    "http://10.0.0.5/internal",
    "data:text/plain,nope",
    ...Array.from({ length: 30 }, (_, i) => `https://example.org/doc-${i}`),
  ];

  const map = await exaGetContents(urls, {
    apiKey: "exa-secret",
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      batchSizes.push(body.urls.length);
      sentUrls.push(...body.urls);
      return new Response(
        JSON.stringify({
          results: body.urls.map((u) => ({ url: u, title: "Doc", text: "Content" })),
        }),
        { status: 200 }
      );
    },
  });

  assert.deepEqual(batchSizes, [25, 5]);
  assert.equal(sentUrls.length, 30);
  assert.ok(!sentUrls.some((u) => u.includes("127.0.0.1") || u.includes("10.0.0.5")));
  assert.equal(findExaContent(map, "https://example.org/doc-29")?.title, "Doc");
});
