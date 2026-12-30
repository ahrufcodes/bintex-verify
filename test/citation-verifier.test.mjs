import test from "node:test";
import assert from "node:assert/strict";
import {
  batchVerifyPMIDs,
  extractDoi,
  verifyCitations,
  verifyReferences,
} from "../dist/citation-verifier.js";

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
    if (u.includes("api.openalex.org/works?search=")) {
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

test("verifyReferences blocks SSRF/data URLs and private redirects, and verifies DOI-only references", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const fetched = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    fetched.push(u);
    if (u.includes("doi.org/api/handles/10.1038%2Fs41586-021-03819-2")) {
      return new Response(JSON.stringify({ responseCode: 1 }), { status: 200 });
    }
    if (u === "https://public.example/hop") {
      return new Response("", {
        status: 302,
        headers: { location: "http://127.0.0.1:9000/internal" },
      });
    }
    return new Response("ok", { status: 200 });
  };

  const out = await verifyReferences(
    [
      { id: "doi-only", source: "crossref", title: "AlphaFold", doi: "doi: 10.1038/s41586-021-03819-2" },
      { id: "data-url", source: "web", title: "Fake", url: "data:text/plain,fake" },
      { id: "loopback", source: "web", title: "Local", url: "http://127.0.0.1:8080/admin" },
      { id: "metadata", source: "web", title: "Meta", url: "http://169.254.169.254/latest/meta-data/" },
      { id: "v4mapped", source: "web", title: "V6", url: "http://[::ffff:127.0.0.1]/" },
      { id: "redirect-ssrf", source: "web", title: "Hop", url: "https://public.example/hop" },
    ],
    { useExa: false }
  );

  assert.equal(out[0].verified, true);
  assert.equal(out[0].verifiedBy, "doi");
  for (const blocked of out.slice(1)) {
    assert.equal(blocked.verified, false, blocked.id);
  }
  assert.ok(!fetched.some((u) => u.includes("127.0.0.1") || u.includes("169.254.169.254") || u.startsWith("data:")));
  assert.equal(extractDoi("doi: 10.1016/S0140-6736(97)11096-0"), "10.1016/S0140-6736(97)11096-0");
});

test("verifyCitations ignores random 7-9 digit numbers and batchVerifyPMIDs rejects query-parameter injection", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return new Response(
      JSON.stringify({ result: { uids: ["34265844"], "34265844": { title: "AlphaFold" } } }),
      { status: 200 }
    );
  };

  const findings = await verifyCitations([
    {
      id: "f1",
      type: "stat",
      title: "Budget",
      description: "d",
      score: 1,
      evidence: [
        {
          source: "web",
          sourceLabel: "Web",
          content: "Market reached $10000000 in 2025 (ID 999999999); see PMID: 34265844.",
          confidence: 0.9,
        },
      ],
    },
  ]);

  assert.equal(findings[0].verification.citationsTotal, 1);
  assert.equal(findings[0].verification.citationsVerified, 1);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].includes("id=34265844&"));

  // Query-parameter injection attempt must be dropped before fetching
  urls.length = 0;
  const injected = await batchVerifyPMIDs(["12345&retmode=xml", "not-a-pmid"]);
  assert.equal(injected.size, 0);
  assert.equal(urls.length, 0);
});
