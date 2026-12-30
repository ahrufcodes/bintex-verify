import test from "node:test";
import assert from "node:assert/strict";
import { auditJournal, detectMaxVolumeSpike, isValidIssn } from "../dist/journal-audit.js";
import { auditPaperIntegrity } from "../dist/paper-integrity.js";
import { handleMcpRequest } from "../dist/mcp-server.js";
import { runCli } from "../dist/cli.js";

test("detectMaxVolumeSpike catches 2.5x+ jumps, ignores tiny/launch baselines & incomplete years, and catches 3-year surges", () => {
  const tiny = detectMaxVolumeSpike([
    { year: 2021, worksCount: 5, citedByCount: 10 },
    { year: 2022, worksCount: 40, citedByCount: 50 },
  ], { currentYear: 2026 });
  assert.equal(tiny, null);

  // Partial launch year (even high-volume like Nature 1869 -> 1870 or Q4 launch 40 -> 200) must not false-trigger
  const launchYear = detectMaxVolumeSpike([
    { year: 2022, worksCount: 40, citedByCount: 10 },
    { year: 2023, worksCount: 200, citedByCount: 500 },
    { year: 2024, worksCount: 210, citedByCount: 900 },
  ], { currentYear: 2026 });
  assert.equal(launchYear, null);

  const natureHistoricLaunch = detectMaxVolumeSpike([
    { year: 1869, worksCount: 228, citedByCount: 100 },
    { year: 1870, worksCount: 1197, citedByCount: 500 },
    { year: 2022, worksCount: 3500, citedByCount: 90000 },
    { year: 2023, worksCount: 3600, citedByCount: 95000 },
    { year: 2024, worksCount: 3550, citedByCount: 92000 },
  ], { currentYear: 2026 });
  assert.equal(natureHistoricLaunch, null);

  // Ancient spike outside default 10-year lookback (e.g. 2011 -> 2012) must not overshadow a modern spike (2021 -> 2022)
  const hindawiModern = detectMaxVolumeSpike([
    { year: 2010, worksCount: 30, citedByCount: 50 },
    { year: 2011, worksCount: 33, citedByCount: 60 },
    { year: 2012, worksCount: 205, citedByCount: 300 },
    { year: 2020, worksCount: 450, citedByCount: 800 },
    { year: 2021, worksCount: 497, citedByCount: 900 },
    { year: 2022, worksCount: 1683, citedByCount: 1500 },
  ], { currentYear: 2026 });
  assert.ok(hindawiModern);
  assert.equal(hindawiModern.fromYear, 2021);
  assert.equal(hindawiModern.toYear, 2022);
  assert.equal(hindawiModern.ratio, 3.39);

  // Incomplete current year / future in-press year must be excluded
  const incompleteCurrent = detectMaxVolumeSpike([
    { year: 2023, worksCount: 95, citedByCount: 180 },
    { year: 2024, worksCount: 100, citedByCount: 200 },
    { year: 2025, worksCount: 110, citedByCount: 220 },
    { year: 2026, worksCount: 600, citedByCount: 10 },
  ], { currentYear: 2026 });
  assert.equal(incompleteCurrent, null);

  const spiked = detectMaxVolumeSpike([
    { year: 2020, worksCount: 120, citedByCount: 500 },
    { year: 2021, worksCount: 140, citedByCount: 600 },
    { year: 2022, worksCount: 700, citedByCount: 900 },
  ], { currentYear: 2026 });
  assert.ok(spiked);
  assert.equal(spiked.fromYear, 2021);
  assert.equal(spiked.toYear, 2022);
  assert.equal(spiked.ratio, 5);

  // Sustained 3-year 11.5x gradual paper-mill surge (each single year < 2.5x) after established baseline
  const gradualSurge = detectMaxVolumeSpike([
    { year: 2019, worksCount: 95, citedByCount: 180 },
    { year: 2020, worksCount: 100, citedByCount: 200 },
    { year: 2021, worksCount: 220, citedByCount: 300 },
    { year: 2022, worksCount: 500, citedByCount: 400 },
    { year: 2023, worksCount: 1150, citedByCount: 500 },
  ], { currentYear: 2026 });
  assert.ok(gradualSurge);
  assert.equal(gradualSurge.fromYear, 2020);
  assert.equal(gradualSurge.toYear, 2023);
  assert.equal(gradualSurge.ratio, 11.5);
});

test("auditJournal validates ISSNs, rejects fabricated names, handles non-journal repositories, and uses article denominators", async () => {
  assert.equal(isValidIssn("0028-0836"), true);
  assert.equal(isValidIssn("1234-5679"), true);
  assert.equal(isValidIssn("2010-2020"), false);

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("api.openalex.org/sources/issn:1234-5679")) {
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/S999999999",
          display_name: "Journal of Rapid Special Issues",
          issn_l: "1234-5679",
          issn: ["1234-5679"],
          host_organization_name: "Example Press",
          country_code: "GB",
          type: "journal",
          is_in_doaj: true,
          is_oa: true,
          works_count: 1000,
          cited_by_count: 4200,
          summary_stats: { h_index: 22, "2yr_mean_citedness": 1.8 },
          counts_by_year: [
            { year: 2020, works_count: 95, cited_by_count: 350 },
            { year: 2021, works_count: 100, cited_by_count: 400 },
            { year: 2022, works_count: 450, cited_by_count: 900 },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.openalex.org/sources/S4306400194")) {
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/S4306400194",
          display_name: "arXiv (Cornell University)",
          type: "repository",
          is_in_doaj: false,
          is_oa: true,
          works_count: 2000000,
          cited_by_count: 50000000,
          counts_by_year: [
            { year: 2020, works_count: 100000, cited_by_count: 1000000 },
            { year: 2021, works_count: 500000, cited_by_count: 2000000 },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.openalex.org/sources?search=Annual%20Review%202010-2020")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "https://openalex.org/S77777",
              display_name: "Annual Review 2010-2020",
              type: "journal",
              works_count: 15,
              cited_by_count: 50,
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.openalex.org/sources?search=International%20Journal%20of%20Quantum%20Alchemy")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "https://openalex.org/S11111",
              display_name: "Journal of General Chemistry",
              type: "journal",
              works_count: 5000,
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("is_retracted:true")) {
      return new Response(JSON.stringify({ meta: { count: 25 }, results: [] }), { status: 200 });
    }
    if (u.includes("is_paratext:false")) {
      return new Response(JSON.stringify({ meta: { count: 500 }, results: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  // Valid ISSN + non-paratext article denominator (25 / 500 = 50 per 1,000)
  const result = await auditJournal("1234-5679", { fetchFn: mockFetch });
  assert.equal(result.found, true);
  assert.equal(result.source?.displayName, "Journal of Rapid Special Issues");
  assert.equal(result.retractions.retractedWorksCount, 25);
  assert.equal(result.retractions.retractionRatePer1000, 50);
  assert.equal(result.retractions.denominatorKind, "articles_and_reviews");
  assert.equal(result.volumeTrend.maxYearOverYearSpike?.ratio, 4.5);

  const codes = result.signals.map((s) => s.code);
  assert.ok(codes.includes("HIGH_RETRACTION_RATE"));
  assert.ok(codes.includes("VOLUME_SPIKE"));
  assert.ok(codes.includes("DOAJ_INDEXED"));
  assert.equal(
    result.signals.find((s) => s.code === "DOAJ_INDEXED")?.receiptUrl,
    "https://doaj.org/toc/1234-5679"
  );
  assert.ok(result.disclaimer.includes("human expert review"));
  assert.ok(result.disclaimer.includes("Absence of signals does not certify validity"));

  // Year range inside journal name is NOT hijacked as ISSN; low-volume journal emits LOW_INDEXED_VOLUME
  const yearTitle = await auditJournal("Annual Review 2010-2020", { fetchFn: mockFetch });
  assert.equal(yearTitle.found, true);
  assert.equal(yearTitle.source?.displayName, "Annual Review 2010-2020");
  assert.ok(yearTitle.signals.some((s) => s.code === "LOW_INDEXED_VOLUME"));

  // Fabricated journal name must NOT silently match an unrelated legitimate journal
  const fakeJournal = await auditJournal("International Journal of Quantum Alchemy", {
    fetchFn: mockFetch,
  });
  assert.equal(fakeJournal.found, false);

  // OpenAlex API URL for a non-journal repository resolves cleanly and emits NO journal spike signals
  const repo = await auditJournal("https://api.openalex.org/sources/S4306400194/", {
    fetchFn: mockFetch,
  });
  assert.equal(repo.found, true);
  assert.equal(repo.source?.type, "repository");
  assert.equal(repo.volumeTrend.maxYearOverYearSpike, null);
  assert.equal(repo.signals.length, 0);
});

test("auditPaperIntegrity combines retraction status, retracted references, Exa PubPeer scrutiny, Statcheck (deduplicated), and fingerprints", async () => {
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
          authorships: [{ author: { id: "https://openalex.org/A1001", display_name: "Jane Doe" } }],
          primary_location: {
            landing_page_url: "https://example.org/paper",
            pdf_url: "https://example.org/paper.pdf",
            source: { id: "https://openalex.org/S55555", display_name: "Test Journal", type: "journal" },
          },
          abstract_inverted_index: {
            We: [0],
            report: [1],
            "t(42)": [2],
            "=": [3, 6],
            "1.15,": [4],
            p: [5],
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
              authorships: [{ author: { id: "https://openalex.org/A2001", display_name: "A. Smith" } }],
            },
            {
              id: "https://openalex.org/W200002",
              doi: "https://doi.org/10.1000/clean.2",
              display_name: "A Clean Prior Study",
              publication_year: 2021,
              is_retracted: false,
              authorships: [{ author: { id: "https://openalex.org/A2002", display_name: "B. Jones" } }],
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
          type: "journal",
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
              url: "https://example.org/paper.pdf",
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
  // Same test in both abstract ("=": [3, 6]) and exa OA full text must be deduplicated to 1
  assert.equal(dossier.statisticalChecks.decisionInconsistent, 1);
  // Exa full text should prefer OA PDF URL over paywalled landing page
  assert.equal(dossier.textFingerprints.textSource, "exa_oa");
  assert.ok(dossier.textFingerprints.torturedPhrases.length >= 2);
  assert.equal(dossier.textFingerprints.llmArtifacts.length, 1);

  const byCode = new Map(dossier.signals.map((s) => [s.code, s]));
  assert.ok(byCode.has("EXPRESSION_OF_CONCERN"));
  assert.equal(byCode.get("EXPRESSION_OF_CONCERN")?.receiptUrl, "https://doi.org/10.1000/eoc.1");
  assert.ok(byCode.has("CITES_RETRACTED_WORKS"));
  assert.ok(byCode.has("POST_PUBLICATION_SCRUTINY"));
  assert.ok(byCode.has("STATISTICAL_DECISION_INCONSISTENCY"));
  assert.ok(byCode.get("STATISTICAL_DECISION_INCONSISTENCY")?.evidence.includes("two-tailed, unadjusted"));
  assert.ok(byCode.has("TORTURED_PHRASES_DETECTED"));
  assert.ok(byCode.get("TORTURED_PHRASES_DETECTED")?.evidence.includes("excerpt:"));
  assert.ok(byCode.has("LLM_COPY_PASTE_ARTIFACT"));
  // Must use neutral, non-accusatory phrasing (never "undisclosed") and include verbatim excerpt
  assert.ok(!byCode.get("LLM_COPY_PASTE_ARTIFACT")?.summary.toLowerCase().includes("undisclosed"));
  assert.ok(byCode.get("LLM_COPY_PASTE_ARTIFACT")?.evidence.includes("excerpt:"));
});

test("auditPaperIntegrity fixes CrossRef update-to inversion, detects withdrawal/erratum/RETRACTED ARTICLE prefix, and avoids surname collision bias", async () => {
  const mockFetch = async (url) => {
    const u = String(url);
    // 1. Retraction Notice itself has `update-to` -> must NOT be flagged as retracted!
    if (u.includes("api.crossref.org/works/10.1000%2Fretraction.notice")) {
      return new Response(
        JSON.stringify({
          message: {
            DOI: "10.1000/retraction.notice",
            title: ["Retraction Note: Flawed Original Study"],
            "update-to": [{ type: "retraction", label: "Retraction", DOI: "10.1000/flawed.orig" }],
          },
        }),
        { status: 200 }
      );
    }
    // 2. Withdrawn paper with Springer-style prefix + reciprocal updated-by/update-to (Elsevier pattern)
    if (u.includes("api.crossref.org/works/10.1000%2Fwithdrawn.paper")) {
      return new Response(
        JSON.stringify({
          message: {
            DOI: "10.1000/withdrawn.paper",
            title: ["RETRACTED ARTICLE: Clinical Trial"],
            "updated-by": [
              { type: "withdrawal", DOI: "10.1000/withdrawal.notice" },
              { type: "erratum", DOI: "10.1000/erratum.notice" },
            ],
            "update-to": [
              { type: "withdrawal", DOI: "10.1000/withdrawal.notice" },
            ],
          },
        }),
        { status: 200 }
      );
    }
    // 3. Common surname authors (Wei Li, Jing Wang) citing unrelated Wei Li / Jing Wang authors with distinct OpenAlex author.id
    if (u.includes("api.openalex.org/works/doi:10.1000%2Fsurname.test")) {
      const refs = Array.from({ length: 12 }, (_, i) => `https://openalex.org/W8000${i}`);
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/W700001",
          doi: "https://doi.org/10.1000/surname.test",
          display_name: "Clean Study by Common Surname Authors",
          publication_year: 2019,
          is_retracted: false,
          authorships: [
            { author: { id: "https://openalex.org/A10001", display_name: "Wei Li" } },
            { author: { id: "https://openalex.org/A10002", display_name: "Jing Wang" } },
          ],
          primary_location: {
            source: { id: "https://openalex.org/S88888", display_name: "Clean Journal", type: "journal" },
          },
          referenced_works: refs,
        }),
        { status: 200 }
      );
    }
    if (u.includes("filter=openalex:W80000|")) {
      const results = Array.from({ length: 12 }, (_, i) => ({
        id: `https://openalex.org/W8000${i}`,
        display_name: `Unrelated Paper ${i}`,
        publication_year: 2018,
        is_retracted: false,
        authorships: [
          // Distinct OpenAlex author IDs despite identical surnames!
          { author: { id: `https://openalex.org/A9000${i}`, display_name: "Hao Li" } },
          { author: { id: `https://openalex.org/A9500${i}`, display_name: "Lei Wang" } },
        ],
      }));
      return new Response(JSON.stringify({ results }), { status: 200 });
    }
    if (u.includes("api.openalex.org/sources/S88888")) {
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/S88888",
          display_name: "Clean Journal",
          type: "journal",
          works_count: 5000,
          counts_by_year: [
            { year: 2020, works_count: 100 },
            { year: 2021, works_count: 120 },
            { year: 2022, works_count: 600 }, // 5x spike AFTER the 2019 paper!
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("is_retracted:true")) {
      return new Response(JSON.stringify({ meta: { count: 1 }, results: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  // Test 1: update-to notice is NOT flagged as retracted
  const noticeDossier = await auditPaperIntegrity("10.1000/retraction.notice", {
    fetchFn: mockFetch,
    useExa: false,
  });
  assert.equal(noticeDossier.paper?.isRetracted, false);
  assert.equal(noticeDossier.overallAttention, "clear");
  assert.ok(noticeDossier.signals.some((s) => s.code === "UPDATE_NOTICE_RECORD" && s.severity === "info"));

  // Test 2: withdrawal + RETRACTED ARTICLE prefix detected with notice receipt DOI,
  // and reciprocal Elsevier update-to does NOT emit misleading UPDATE_NOTICE_RECORD
  const withdrawnDossier = await auditPaperIntegrity("10.1000/withdrawn.paper", {
    fetchFn: mockFetch,
    useExa: false,
  });
  assert.equal(withdrawnDossier.paper?.isRetracted, true);
  assert.equal(withdrawnDossier.overallAttention, "retracted");
  assert.equal(
    withdrawnDossier.signals.find((s) => s.code === "PAPER_RETRACTED")?.receiptUrl,
    "https://doi.org/10.1000/withdrawal.notice"
  );
  assert.ok(!withdrawnDossier.signals.some((s) => s.code === "UPDATE_NOTICE_RECORD"));
  assert.equal(withdrawnDossier.paper?.crossrefUpdateTo, undefined);

  // Test 3: OpenAlex author.id avoids surname collision (0% self-citation, not 100%),
  // and 2022 journal volume spike predated by 2019 paper stays at info -> overallAttention "clear"
  const cleanDossier = await auditPaperIntegrity("10.1000/surname.test", {
    fetchFn: mockFetch,
    useExa: false,
  });
  assert.equal(cleanDossier.referenceAudit.authorSelfCitationCount, 0);
  assert.equal(cleanDossier.referenceAudit.authorSelfCitationRatio, 0);
  assert.ok(!cleanDossier.signals.some((s) => s.code === "HIGH_AUTHOR_SELF_CITATION"));
  const journalSpikeSignal = cleanDossier.signals.find((s) => s.code === "JOURNAL_VOLUME_SPIKE");
  assert.ok(journalSpikeSignal);
  assert.equal(journalSpikeSignal.severity, "info");
  assert.equal(cleanDossier.overallAttention, "clear");
});

test("auditPaperIntegrity filters noisy Exa short-title matches, classifies forbetterscience.com, and supports local/raw text mode", async () => {
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("api.openalex.org/works/doi:10.1000%2Fattention")) {
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/W1",
          doi: "https://doi.org/10.1000/attention",
          display_name: "Attention Is All You Need",
          publication_year: 2017,
          is_retracted: false,
          authorships: [{ author: { id: "https://openalex.org/A1", display_name: "Ashish Vaswani" } }],
          referenced_works: [],
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.exa.ai/search")) {
      return new Response(
        JSON.stringify({
          results: [
            // Unrelated post containing substring "needed" — must be REJECTED
            {
              title: "Schneider Shorts: Unrelated Oncology Paper Mill",
              url: "https://forbetterscience.com/2024/01/01/unrelated/",
              highlights: ["The journal needed to investigate several unrelated papers."],
            },
            // Genuine match citing the exact DOI — must be ACCEPTED and classified as for_better_science
            {
              title: "Commentary referencing 10.1000/attention",
              url: "https://forbetterscience.com/2024/02/02/relevant/",
              highlights: ["Discussion of 10.1000/attention benchmark details."],
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };

  const dossier = await auditPaperIntegrity("10.1000/attention", {
    fetchFn: mockFetch,
    exa: { apiKey: "k", fetchFn: mockFetch },
  });
  assert.equal(dossier.postPublicationScrutiny.notices.length, 1);
  assert.equal(dossier.postPublicationScrutiny.notices[0].source, "for_better_science");
  const scrutinySignal = dossier.signals.find((s) => s.code === "POST_PUBLICATION_SCRUTINY");
  assert.ok(scrutinySignal?.summary.includes("1 For Better Science (investigative blog)"));
  assert.ok(!scrutinySignal?.summary.includes("0 PubPeer"));

  // Local text-only mode with empty query or filename label (never hits network or returns not_found)
  let networkCalls = 0;
  const countingFetch = async () => {
    networkCalls++;
    return new Response("{}", { status: 404 });
  };
  const localDossier = await auditPaperIntegrity("", {
    fullText: 'The chatbot replied "As an AI language model, I cannot verify this." Also t(42) = 1.15, p = .012.',
    fetchFn: countingFetch,
    useExa: false,
  });
  assert.equal(networkCalls, 0);
  assert.equal(localDossier.paper?.title, "Local text submission");
  assert.equal(localDossier.statisticalChecks.decisionInconsistent, 1);
  // Quoted LLM phrase is de-escalated to info (not high_attention)
  assert.equal(
    localDossier.signals.find((s) => s.code === "LLM_COPY_PASTE_ARTIFACT")?.severity,
    "info"
  );

  // Raw prose passed directly as query (without --text) still runs statcheck & fingerprints
  const proseDossier = await auditPaperIntegrity(
    "Results showed t(42) = 1.15, p = .012 using counterfeit consciousness.",
    { fetchFn: countingFetch, useExa: false }
  );
  assert.equal(proseDossier.overallAttention, "high_attention");
  assert.equal(proseDossier.statisticalChecks.decisionInconsistent, 1);
  assert.equal(proseDossier.textFingerprints.torturedPhrases.length, 1);
});

test("auditPaperIntegrity rejects fuzzy unrelated OpenAlex title matches and supports bare arXiv / API OpenAlex URLs", async () => {
  const requestedUrls = [];
  const mockFetch = async (url) => {
    const u = String(url);
    requestedUrls.push(u);
    if (u.includes("api.openalex.org/works?search=")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "https://openalex.org/W999",
              display_name: "Completely Unrelated Published Article About Botany",
              publication_year: 2020,
              is_retracted: true,
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };

  // Non-existent title must NOT adopt an unrelated retracted paper
  const unmatched = await auditPaperIntegrity("Draft Manuscript on Neural Plasticity", {
    fetchFn: mockFetch,
    useExa: false,
  });
  assert.equal(unmatched.overallAttention, "not_found");
  assert.equal(unmatched.paper, null);

  // Bare arXiv ID resolves to OpenAlex DOI and skips CrossRef (DataCite-only)
  requestedUrls.length = 0;
  await auditPaperIntegrity("1706.03762", { fetchFn: mockFetch, useExa: false });
  assert.ok(requestedUrls.some((u) => u.includes("api.openalex.org/works/doi:10.48550%2FarXiv.1706.03762")));
  assert.ok(!requestedUrls.some((u) => u.includes("api.crossref.org")));

  // OpenAlex API work URL resolves directly to /works/W2741809807
  requestedUrls.length = 0;
  await auditPaperIntegrity("https://api.openalex.org/works/W2741809807/", {
    fetchFn: mockFetch,
    useExa: false,
  });
  assert.ok(requestedUrls.some((u) => u.includes("api.openalex.org/works/W2741809807?")));
});

test("auditPaperIntegrity handles >50 multi-batch refs, JATS numeric entities, arXiv repositories, dual stat signals, and repeat torture escalation", async () => {
  const batchUrls = [];
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("api.openalex.org/works/doi:10.1000%2Fmultibatch")) {
      // 65 unique refs + 5 duplicates = 70 raw entries -> 65 deduplicated across 2 batches (50 + 15)
      const uniqueRefs = Array.from({ length: 65 }, (_, i) => `https://openalex.org/W500${String(i).padStart(3, "0")}`);
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/W123456",
          doi: "https://doi.org/10.1000/multibatch",
          display_name: "Large Reference Graph Study",
          publication_year: 2024,
          is_retracted: false,
          authorships: [{ author: { id: "https://openalex.org/A1", display_name: "Alice Researcher" } }],
          primary_location: {
            source: { id: "https://openalex.org/S4306400194", display_name: "arXiv", type: "repository" },
          },
          referenced_works: [...uniqueRefs, ...uniqueRefs.slice(0, 5)],
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.crossref.org/works/10.1000%2Fmultibatch")) {
      return new Response(
        JSON.stringify({
          message: {
            DOI: "10.1000/multibatch",
            title: ["Large Reference Graph Study"],
            // JATS abstract with numeric XML entities (minus sign, curly apostrophe) + both decision & non-decision inconsistencies
            abstract:
              "<jats:p>We tested Parkinson&#x2019;s infection with t(42) = &#x2212;1.15, p = .012 and t(42) = 2.80, p = .040. Counterfeit consciousness appeared once; counterfeit consciousness appeared twice; counterfeit consciousness appeared thrice.</jats:p>",
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.openalex.org/works?filter=openalex:")) {
      batchUrls.push(u);
      const idsMatch = u.match(/filter=openalex:([^&]+)/);
      const ids = idsMatch ? decodeURIComponent(idsMatch[1]).split("|") : [];
      return new Response(
        JSON.stringify({
          results: ids.map((id) => ({
            id: `https://openalex.org/${id}`,
            display_name: `Ref ${id}`,
            publication_year: 2022,
            is_retracted: id === "W500060", // retracted ref in second batch (#61)
            primary_location: { source: { id: "https://openalex.org/S4306400194" } },
            authorships: [{ author: { id: "https://openalex.org/A999", display_name: "Other Author" } }],
          })),
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };

  const dossier = await auditPaperIntegrity("10.1000/multibatch", {
    fetchFn: mockFetch,
    useExa: false,
    maxReferences: 100,
  });

  // Deduplicated 65 refs audited across 2 batches (50 + 15), catching retracted ref #61
  assert.equal(batchUrls.length, 2);
  assert.equal(dossier.referenceAudit.totalReferencedWorks, 65);
  assert.equal(dossier.referenceAudit.auditedCount, 65);
  assert.equal(dossier.referenceAudit.retractedReferences.length, 1);
  assert.equal(dossier.referenceAudit.retractedReferences[0].openAlexId, "https://openalex.org/W500060");

  // Repository source skips journal audit and same-venue signal even though 100% refs share arXiv
  assert.equal(dossier.journalContext, null);
  assert.equal(dossier.coverage?.journalStatus, "skipped_non_journal");
  assert.equal(dossier.referenceAudit.sameVenueCitationRatio, null);
  assert.ok(!dossier.signals.some((s) => s.code === "HIGH_SAME_VENUE_CITATION"));

  // JATS entities decoded: Parkinson’s infection detected + both stat inconsistency signals emitted (no else-if hiding)
  assert.ok(dossier.textFingerprints.torturedPhrases.some((h) => h.expectedTerm === "Parkinson's disease"));
  const aiHit = dossier.textFingerprints.torturedPhrases.find((h) => h.expectedTerm === "artificial intelligence");
  assert.equal(aiHit?.count, 3);
  assert.equal(
    dossier.signals.find((s) => s.code === "TORTURED_PHRASES_DETECTED")?.severity,
    "high_attention"
  );
  assert.ok(dossier.signals.some((s) => s.code === "STATISTICAL_DECISION_INCONSISTENCY"));
  assert.ok(dossier.signals.some((s) => s.code === "STATISTICAL_REPORTING_INCONSISTENCY"));

  // Raw multi-sentence text containing a cited DOI must NOT hijack that DOI for network lookup
  let rawLookupCalls = 0;
  const rawDossier = await auditPaperIntegrity(
    "First we compare against prior benchmarks (see doi:10.1000/other.paper). Second, we ran new tests on our cohort. Third, counterfeit consciousness produced t(42) = 1.15, p = .012.",
    {
      fetchFn: async () => {
        rawLookupCalls++;
        return new Response("{}", { status: 404 });
      },
      useExa: false,
    }
  );
  assert.equal(rawLookupCalls, 0);
  assert.equal(rawDossier.paper?.doi, undefined);
  assert.equal(rawDossier.statisticalChecks.decisionInconsistent, 1);
  assert.equal(rawDossier.textFingerprints.torturedPhrases.length, 1);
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
          authorships: [{ author: { id: "https://openalex.org/A1", display_name: "A. Author" } }],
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
          type: "journal",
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
