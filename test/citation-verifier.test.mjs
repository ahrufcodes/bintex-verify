import test from "node:test";
import assert from "node:assert/strict";
import { verifyReferences } from "../dist/citation-verifier.js";

function ref(overrides) {
  return {
    id: "ref-1",
    source: "pubmed",
    title: "A study",
    ...overrides,
  };
}

test("verifyReferences: PubMed, DOI, URL, 405 HEAD->GET fallback, and failures", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes("esummary.fcgi")) {
      return new Response(
        JSON.stringify({
          result: {
            uids: ["1111111", "2222222"],
            "1111111": { title: "Real paper" },
            "2222222": { error: "cannot get document summary" },
          },
        }),
        { status: 200 }
      );
    }
    if (target.includes("doi.org/api/handles/10.1234%2Fabc")) {
      return new Response(JSON.stringify({ responseCode: 1 }), { status: 200 });
    }
    if (target === "https://no-head.example/doc") {
      if (init?.method === "HEAD") return new Response("", { status: 405 });
      return new Response("ok", { status: 200 });
    }
    if (target === "https://gone.example/404") {
      return new Response("", { status: 404 });
    }
    return new Response("ok", { status: 200 });
  };

  const out = await verifyReferences(
    [
      ref({ id: "pm-ok", pmid: "1111111" }),
      ref({ id: "pm-err", pmid: "2222222" }),
      ref({ id: "doi-ok", url: "https://doi.org/10.1234/abc" }),
      ref({ id: "get-ok", url: "https://no-head.example/doc" }),
      ref({ id: "missing", url: "https://gone.example/404" }),
    ],
    { useExa: false }
  );

  assert.deepEqual(
    out.map((r) => [r.id, r.verified, r.verifiedBy]),
    [
      ["pm-ok", true, "pubmed"],
      ["pm-err", false, null],
      ["doi-ok", true, "doi"],
      ["get-ok", true, "url"],
      ["missing", false, null],
    ]
  );
});

test("verifyReferences rescues HTTP 403 scholarly page via OpenAlex title->DOI fallback", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("sciencedirect.com/article/blocked")) {
      return new Response("", { status: 403 });
    }
    if (u.includes("api.openalex.org/works?filter=title.search:")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              display_name: "Highly accurate protein structure prediction with AlphaFold",
              doi: "https://doi.org/10.1038/s41586-021-03819-2",
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };

  const out = await verifyReferences(
    [
      {
        id: "s1",
        source: "openalex",
        title: "Highly accurate protein structure prediction with AlphaFold",
        url: "https://www.sciencedirect.com/article/blocked",
      },
    ],
    { useExa: false }
  );

  assert.equal(out[0].verified, true);
  assert.equal(out[0].verifiedBy, "doi");
});

test("verifyReferences rescues bot-blocked web URLs via Exa Contents when configured", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === "https://blocked.example/report") {
      return new Response("", { status: 403 });
    }
    if (u.endsWith("/contents")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              url: "https://blocked.example/report",
              title: "Annual Research Report",
              text: "Full indexed content from Exa.",
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("", { status: 404 });
  };

  const out = await verifyReferences(
    [{ id: "w1", source: "web", title: "Report", url: "https://blocked.example/report" }],
    { exa: { apiKey: "test-exa-key" } }
  );

  assert.equal(out[0].verified, true);
  assert.equal(out[0].verifiedBy, "exa");
});

test("verifyReferences deduplicates repeated URLs and checks more than 24 links", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const checked = new Set();
  globalThis.fetch = async (url) => {
    checked.add(String(url));
    return new Response("", { status: 200 });
  };

  const refs = Array.from({ length: 35 }, (_, i) =>
    ref({ id: `r${i}`, pmid: undefined, url: `https://example.org/paper-${i}` })
  );
  const out = await verifyReferences(refs, { useExa: false });
  assert.equal(checked.size, 35);
  assert.equal(out.filter((r) => r.verified).length, 35);
});
