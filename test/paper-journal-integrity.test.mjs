import test from "node:test";
import assert from "node:assert/strict";
import { auditJournal, detectMaxVolumeSpike } from "../dist/journal-audit.js";
import { auditPaperIntegrity } from "../dist/paper-integrity.js";
import { handleMcpRequest } from "../dist/mcp-server.js";
import { runCli } from "../dist/cli.js";

test("detectMaxVolumeSpike catches 2.5x+ jumps above baseline and ignores tiny baselines", () => {
  const tiny = detectMaxVolumeSpike([
    { year: 2021, worksCount: 5, citedByCount: 10 },
    { year: 2022, worksCount: 40, citedByCount: 50 },
  ]);
  assert.equal(tiny, null);

  const spiked = detectMaxVolumeSpike([
    { year: 2020, worksCount: 120, citedByCount: 500 },
    { year: 2021, worksCount: 140, citedByCount: 600 },
    { year: 2022, worksCount: 700, citedByCount: 900 },
  ]);
  assert.ok(spiked);
  assert.equal(spiked.fromYear, 2021);
  assert.equal(spiked.toYear, 2022);
  assert.equal(spiked.ratio, 5);
});

test("auditJournal reports retraction rate, volume spikes, DOAJ status, and disclaimer", async () => {
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("api.openalex.org/sources/issn:1234-5678")) {
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/S999999999",
          display_name: "Journal of Rapid Special Issues",
          issn_l: "1234-5678",
          issn: ["1234-5678"],
          host_organization_name: "Example Press",
          country_code: "GB",
          type: "journal",
          is_in_doaj: true,
          is_oa: true,
          works_count: 1000,
          cited_by_count: 4200,
          summary_stats: { h_index: 22, "2yr_mean_citedness": 1.8 },
          counts_by_year: [
            { year: 2021, works_count: 100, cited_by_count: 400 },
            { year: 2022, works_count: 450, cited_by_count: 900 },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("is_retracted:true")) {
      return new Response(JSON.stringify({ meta: { count: 25 }, results: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  const result = await auditJournal("1234-5678", { fetchFn: mockFetch });
  assert.equal(result.found, true);
  assert.equal(result.source?.displayName, "Journal of Rapid Special Issues");
  assert.equal(result.retractions.retractedWorksCount, 25);
  assert.equal(result.retractions.retractionRatePer1000, 25);
  assert.equal(result.volumeTrend.maxYearOverYearSpike?.ratio, 4.5);

  const codes = result.signals.map((s) => s.code);
  assert.ok(codes.includes("HIGH_RETRACTION_RATE"));
  assert.ok(codes.includes("VOLUME_SPIKE"));
  assert.ok(codes.includes("DOAJ_INDEXED"));
  assert.ok(result.disclaimer.includes("human expert review"));
});

test("auditPaperIntegrity combines retraction status, retracted references, Exa PubPeer scrutiny, Statcheck, and fingerprints", async () => {
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("api.openalex.org/works/doi:10.1000%2Ftest.paper")) {
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/W100001",
          doi: "https://doi.org/10.1000/test.paper",
          display_name: "Counterfeit Consciousness in Bosom Peril Screening",
          publication_year: 2023,
          is_retracted: false,
          cited_by_count: 4,
          authorships: [{ author: { display_name: "Jane Doe" } }],
          primary_location: {
            landing_page_url: "https://example.org/paper",
            source: { id: "https://openalex.org/S55555", display_name: "Test Journal" },
          },
          abstract_inverted_index: {
            We: [0],
            report: [1],
            "t(42)": [2],
            "=": [3],
            "1.15,": [4],
            p: [5],
            "=": [6],
            ".012": [7],
            using: [8],
            counterfeit: [9],
            "consciousness.": [10],
          },
          referenced_works: [
            "https://openalex.org/W200001",
            "https://openalex.org/W200002",
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.crossref.org/works/10.1000%2Ftest.paper")) {
      return new Response(
        JSON.stringify({
          message: {
            DOI: "10.1000/test.paper",
            title: ["Counterfeit Consciousness in Bosom Peril Screening"],
            relation: {
              "has-expression-of-concern": [{ id: "10.1000/eoc.1", "id-type": "doi" }],
            },
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("filter=openalex:W200001|W200002")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "https://openalex.org/W200001",
              doi: "https://doi.org/10.1000/retracted.1",
              display_name: "A Retracted Prior Study",
              publication_year: 2020,
              is_retracted: true,
              authorships: [{ author: { display_name: "A. Smith" } }],
            },
            {
              id: "https://openalex.org/W200002",
              doi: "https://doi.org/10.1000/clean.2",
              display_name: "A Clean Prior Study",
              publication_year: 2021,
              is_retracted: false,
              authorships: [{ author: { display_name: "B. Jones" } }],
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.openalex.org/sources/S55555")) {
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/S55555",
          display_name: "Test Journal",
          works_count: 5000,
          cited_by_count: 25000,
          is_in_doaj: false,
          is_oa: false,
          counts_by_year: [{ year: 2023, works_count: 500, cited_by_count: 1000 }],
        }),
        { status: 200 }
      );
    }
    if (u.includes("is_retracted:true")) {
      return new Response(JSON.stringify({ meta: { count: 2 }, results: [] }), { status: 200 });
    }
    if (u.includes("api.exa.ai/search")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "PubPeer — Counterfeit Consciousness in Bosom Peril Screening",
              url: "https://pubpeer.com/publications/ABCDEF123456",
              highlights: ["DOI 10.1000/test.paper contains multiple tortured phrases."],
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.exa.ai/contents")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              url: "https://example.org/paper",
              text: "Results showed t(42) = 1.15, p = .012. Certainly, here is a rewritten discussion using counterfeit consciousness.",
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };

  const dossier = await auditPaperIntegrity("10.1000/test.paper", {
    fetchFn: mockFetch,
    exa: { apiKey: "test-exa-key", fetchFn: mockFetch },
  });

  assert.equal(dossier.overallAttention, "high_attention");
  assert.equal(dossier.paper?.isRetracted, false);
  assert.equal(dossier.referenceAudit.auditedCount, 2);
  assert.equal(dossier.referenceAudit.retractedReferences.length, 1);
  assert.equal(dossier.postPublicationScrutiny.provider, "exa");
  assert.equal(dossier.postPublicationScrutiny.notices.length, 1);
  assert.equal(dossier.postPublicationScrutiny.notices[0].source, "pubpeer");
  assert.equal(dossier.statisticalChecks.decisionInconsistent, 1);
  assert.ok(dossier.textFingerprints.torturedPhrases.length >= 2);
  assert.equal(dossier.textFingerprints.llmArtifacts.length, 1);

  const codes = new Set(dossier.signals.map((s) => s.code));
  assert.ok(codes.has("EXPRESSION_OF_CONCERN"));
  assert.ok(codes.has("CITES_RETRACTED_WORKS"));
  assert.ok(codes.has("POST_PUBLICATION_SCRUTINY"));
  assert.ok(codes.has("STATISTICAL_DECISION_INCONSISTENCY"));
  assert.ok(codes.has("TORTURED_PHRASES_DETECTED"));
  assert.ok(codes.has("LLM_COPY_PASTE_ARTIFACT"));
});

test("CLI paper/journal/grim exit codes and MCP integrity tools work end-to-end", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stdout.write.bind(process.stdout);
  let captured = "";
  process.stdout.write = (chunk) => {
    captured += String(chunk);
    return true;
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalWrite;
  });

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("api.openalex.org/works/doi:10.1000%2Fretracted.paper")) {
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/W999001",
          doi: "https://doi.org/10.1000/retracted.paper",
          display_name: "Retracted Landmark Example",
          publication_year: 1998,
          is_retracted: true,
          authorships: [{ author: { display_name: "A. Author" } }],
          referenced_works: [],
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.openalex.org/sources/issn:0028-0836")) {
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/S137773608",
          display_name: "Nature",
          issn_l: "0028-0836",
          works_count: 400000,
          cited_by_count: 20000000,
          is_in_doaj: false,
          is_oa: false,
          counts_by_year: [{ year: 2024, works_count: 3500, cited_by_count: 100000 }],
        }),
        { status: 200 }
      );
    }
    if (u.includes("is_retracted:true")) {
      return new Response(JSON.stringify({ meta: { count: 120 }, results: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  // CLI paper --fail-on-retracted returns exit code 2
  const paperCode = await runCli(["paper", "10.1000/retracted.paper", "--fail-on-retracted", "--no-exa"]);
  assert.equal(paperCode, 2);
  assert.ok(captured.includes("Paper Integrity Dossier"));
  assert.ok(captured.includes("RETRACTED"));

  // CLI grim exit codes
  captured = "";
  const grimFail = await runCli(["grim", "3.45", "12"]);
  assert.equal(grimFail, 2);
  assert.ok(captured.includes("GRIM inconsistency"));

  captured = "";
  const grimPass = await runCli(["grim", "3.50", "12"]);
  assert.equal(grimPass, 0);

  // MCP tools/call for audit_paper_integrity and audit_journal_integrity
  const mcpPaper = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: {
      name: "audit_paper_integrity",
      arguments: { query: "10.1000/retracted.paper", useExa: false },
    },
  });
  assert.equal(mcpPaper?.result?.structuredContent?.overallAttention, "retracted");

  const mcpJournal = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: "audit_journal_integrity",
      arguments: { query: "0028-0836" },
    },
  });
  assert.equal(mcpJournal?.result?.structuredContent?.source?.displayName, "Nature");
});
