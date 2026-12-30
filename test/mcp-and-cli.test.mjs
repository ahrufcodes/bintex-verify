import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { handleMcpRequest, MCP_TOOLS } from "../dist/mcp-server.js";
import { formatReportMarkdown, runCli } from "../dist/cli.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

async function captureCli(argv, mockFetch) {
  const originalFetch = globalThis.fetch;
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  let stdout = "";
  let stderr = "";
  process.stdout.write = (chunk) => {
    stdout += String(chunk);
    return true;
  };
  process.stderr.write = (chunk) => {
    stderr += String(chunk);
    return true;
  };
  if (mockFetch) globalThis.fetch = mockFetch;
  try {
    const code = await runCli(argv);
    return { code, stdout, stderr };
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

function sendStdioMcp(lines, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(repoRoot, "bin/bintex-verify-mcp.mjs")], {
      env: { ...process.env, EXA_API_KEY: "", ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    for (const line of lines) {
      child.stdin.write(`${line}\n`);
    }
    child.stdin.end();
  });
}

test("MCP server handles initialize, protocol negotiation, tools/list, and tools/call cleanly", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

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
          },
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
  };

  const init = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(init?.result?.serverInfo?.name, "bintex-verify");
  assert.equal(init?.result?.serverInfo?.version, pkgJson.version);
  assert.equal(init?.result?.protocolVersion, "2025-06-18");

  const initLegacy = await handleMcpRequest({
    jsonrpc: "2.0",
    id: "legacy",
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  assert.equal(initLegacy?.result?.protocolVersion, "2024-11-05");

  const list = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(list?.result?.tools?.length, MCP_TOOLS.length);
  const toolNames = new Set(list?.result?.tools?.map((tool) => tool.name));
  assert.ok(toolNames.has("check_grim"));
  assert.ok(toolNames.has("audit_statistics"));
  assert.ok(toolNames.has("scan_integrity_fingerprints"));

  const call = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "audit_reference",
      arguments: {
        reference:
          "Vaswani, A. (2017). Attention Is All You Need. NeurIPS. https://doi.org/10.5555/3295222.3295349",
      },
    },
  });
  assert.equal(call?.result?.structuredContent?.status, "verified");
  assert.equal(call?.result?.structuredContent?.matchedBy, "crossref");

  const callLegacy = await handleMcpRequest(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "check_grim", arguments: { mean: "3.50", sampleSize: 12 } },
    },
    { protocolVersion: "2024-11-05" }
  );
  assert.equal("structuredContent" in (callLegacy?.result ?? {}), false);
  assert.equal(JSON.parse(callLegacy?.result?.content?.[0]?.text).consistent, true);
});

test("MCP server enforces JSON-RPC 2.0 request validation, notifications, and error codes", async () => {
  // Invalid payloads -> -32600
  const nullReq = await handleMcpRequest(null);
  assert.equal(nullReq?.error?.code, -32600);
  const primReq = await handleMcpRequest(123);
  assert.equal(primReq?.error?.code, -32600);
  const wrongVer = await handleMcpRequest({ jsonrpc: "1.0", id: 1, method: "ping" });
  assert.equal(wrongVer?.error?.code, -32600);
  const missingMethod = await handleMcpRequest({ jsonrpc: "2.0", id: 2 });
  assert.equal(missingMethod?.error?.code, -32600);

  // Notifications MUST NOT produce responses
  assert.equal(await handleMcpRequest({ jsonrpc: "2.0", method: "initialize" }), null);
  assert.equal(await handleMcpRequest({ jsonrpc: "2.0", method: "tools/list" }), null);
  assert.equal(await handleMcpRequest({ jsonrpc: "2.0", method: "ping" }), null);
  assert.equal(await handleMcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal(
    await handleMcpRequest({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "check_grim", arguments: { mean: "3.50", sampleSize: 12 } },
    }),
    null
  );

  // Unknown method -> -32601; unknown tool & invalid arguments -> -32602
  const unknownMethod = await handleMcpRequest({ jsonrpc: "2.0", id: 5, method: "nope/method" });
  assert.equal(unknownMethod?.error?.code, -32601);

  const unknownTool = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "nonexistent_tool", arguments: {} },
  });
  assert.equal(unknownTool?.error?.code, -32602);

  const badArgsType = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "check_grim", arguments: "not-an-object" },
  });
  assert.equal(badArgsType?.error?.code, -32602);
});

test("MCP tools validate arguments strictly and expose standalone forensic tools", async (t) => {
  const originalFetch = globalThis.fetch;
  let lastExaBody = null;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("api.exa.ai/search")) {
      lastExaBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          requestId: "req-1",
          results: [
            {
              id: "1",
              url: "https://example.org/paper",
              title: "Example Paper",
              text: "Transformers dispense with recurrence and convolutions entirely.",
              highlights: ["Transformers dispense with recurrence."],
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
  };

  // verify_document rejects missing/empty text
  const emptyDoc = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "verify_document", arguments: {} },
  });
  assert.equal(emptyDoc?.result?.isError, true);

  // verify_document supports bibtex format and maxReferences
  const bibContent = fs.readFileSync(path.join(repoRoot, "examples/sample-refs.bib"), "utf8");
  const bibDoc = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: "verify_document",
      arguments: { text: bibContent, format: "bibtex", maxReferences: 1, useExa: false },
    },
  });
  assert.equal(bibDoc?.result?.structuredContent?.summary?.referencesTotal, 1);
  assert.equal(bibDoc?.result?.structuredContent?.truncatedReferences, true);

  // validate_evidence_match rejects invalid verdict and non-array sources
  const validChecks = {
    subject: { status: "matched", claimScope: "A", sourceScope: "A" },
    authority: { status: "matched", claimScope: "B", sourceScope: "B" },
    time: { status: "matched", claimScope: "2020", sourceScope: "2020" },
    population: { status: "matched", claimScope: "all", sourceScope: "all" },
    conditions: { status: "matched", claimScope: "none", sourceScope: "none" },
  };
  const badVerdict = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: {
      name: "validate_evidence_match",
      arguments: {
        evidenceMatch: {
          checks: validChecks,
          passages: [{ citationNumber: 1, quote: "AlphaFold predicts protein structures with atomic accuracy." }],
        },
        verdict: "INVALID_VERDICT",
        sources: [{ number: 1, excerpt: "AlphaFold predicts protein structures with atomic accuracy." }],
      },
    },
  });
  assert.equal(badVerdict?.result?.isError, true);

  const badSources = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: {
      name: "validate_evidence_match",
      arguments: {
        evidenceMatch: { checks: validChecks, passages: [] },
        verdict: "SUPPORTED",
        sources: "not-an-array",
      },
    },
  });
  assert.equal(badSources?.result?.isError, true);
  assert.match(badSources?.result?.content?.[0]?.text, /must be an array/i);

  const badSourcePassages = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 131,
    method: "tools/call",
    params: {
      name: "validate_evidence_match",
      arguments: {
        evidenceMatch: {
          checks: validChecks,
          passages: [{ citationNumber: 1, passageId: "1:0" }],
        },
        verdict: "SUPPORTED",
        sources: [
          {
            number: 1,
            excerpt: "AlphaFold predicts protein structures with atomic accuracy.",
            passages: "not-an-array",
          },
        ],
      },
    },
  });
  assert.equal(badSourcePassages?.result?.isError, true);
  assert.match(badSourcePassages?.result?.content?.[0]?.text, /passages.*must be an array/i);

  // compute_evidence_confidence rejects malformed inputs cleanly
  const badConf = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 14,
    method: "tools/call",
    params: { name: "compute_evidence_confidence", arguments: {} },
  });
  assert.equal(badConf?.result?.isError, true);
  assert.match(badConf?.result?.content?.[0]?.text, /claimAudit/i);

  // ground_claim clamps numResults to 1..15 and validates category
  const origExa = process.env.EXA_API_KEY;
  process.env.EXA_API_KEY = "test-exa-key";
  try {
    const clampedGround = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: {
        name: "ground_claim",
        arguments: { claim: "Transformers dispense with recurrence", numResults: 999, category: "research paper" },
      },
    });
    assert.equal(clampedGround?.result?.isError, undefined);
    assert.equal(lastExaBody?.numResults, 15);

    const badCat = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: {
        name: "ground_claim",
        arguments: { claim: "test", category: "invalid_category" },
      },
    });
    assert.equal(badCat?.result?.isError, true);
  } finally {
    if (origExa === undefined) delete process.env.EXA_API_KEY;
    else process.env.EXA_API_KEY = origExa;
  }

  // New standalone forensic MCP tools
  const grimRes = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 17,
    method: "tools/call",
    params: { name: "check_grim", arguments: { mean: "-1.23", sampleSize: 12 } },
  });
  assert.equal(grimRes?.result?.structuredContent?.applicable, true);
  assert.equal(grimRes?.result?.structuredContent?.consistent, false);

  const statRes = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 18,
    method: "tools/call",
    params: {
      name: "audit_statistics",
      arguments: { text: "Group difference: t(42) = 1.15, p = .012." },
    },
  });
  assert.equal(statRes?.result?.structuredContent?.totalParsed, 1);
  assert.equal(statRes?.result?.structuredContent?.decisionInconsistent, 1);

  const fpRes = await handleMcpRequest({
    jsonrpc: "2.0",
    id: 19,
    method: "tools/call",
    params: {
      name: "scan_integrity_fingerprints",
      arguments: {
        text: "We trained a counterfeit consciousness model. Certainly, here is a summary.",
      },
    },
  });
  assert.ok(fpRes?.result?.structuredContent?.torturedPhrases?.length >= 1);
  assert.ok(fpRes?.result?.structuredContent?.llmArtifacts?.length >= 1);
});

test("CLI check returns exit code 2 when --fail-on-major or --fail-on-orphan trips and reports truncation", async () => {
  const emptyFetch = async () =>
    new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });

  const samplePath = path.join(repoRoot, "examples/sample-manuscript.md");
  const res = await captureCli(
    ["check", samplePath, "--markdown", "--fail-on-major", "--no-exa"],
    emptyFetch
  );
  assert.equal(res.code, 2);
  assert.ok(res.stdout.includes("## bintex-verify Report"));
  assert.ok(res.stdout.includes("Orphan citations"));
  assert.ok(res.stdout.includes("Claims supported"));

  // Truncation notice + --max-refs=1 equals syntax
  const trunc = await captureCli(
    ["check", samplePath, "--markdown", "--max-refs=1", "--no-claims", "--no-exa"],
    emptyFetch
  );
  assert.equal(trunc.code, 0);
  assert.match(trunc.stdout, /truncated/i);

  // --max-refs 0 and --max-claims 0 respected (not reverted to defaults)
  const zero = await captureCli(
    ["check", samplePath, "--max-refs", "0", "--max-claims", "0", "--no-exa", "--json"],
    emptyFetch
  );
  assert.equal(zero.code, 0);
  const parsed = JSON.parse(zero.stdout);
  assert.equal(parsed.summary.referencesTotal, 0);
  assert.equal(parsed.summary.claimsTotal, 0);
});

test("CLI rejects unknown flags, missing flag values, missing files, directories, and invalid numbers", async () => {
  const emptyFetch = async () =>
    new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
  const samplePath = path.join(repoRoot, "examples/sample-manuscript.md");
  const texPath = path.join(repoRoot, "examples/sample-paper.tex");

  // Unknown flag
  const unk = await captureCli(["check", samplePath, "--fail-on-majors", "--no-exa"], emptyFetch);
  assert.equal(unk.code, 1);
  assert.match(unk.stderr, /unknown option/i);

  // Flag invalid for command
  const wrongCmdFlag = await captureCli(["grim", "3.45", "12", "--fail-on-major"]);
  assert.equal(wrongCmdFlag.code, 1);
  assert.match(wrongCmdFlag.stderr, /not valid for command/i);

  // Missing option value
  const missingVal = await captureCli(["check", texPath, "--bib", "--json"], emptyFetch);
  assert.equal(missingVal.code, 1);
  assert.match(missingVal.stderr, /--bib requires a value/i);

  // Missing --bib file errors instead of silently ignoring
  const missingBib = await captureCli(
    ["check", texPath, "--bib", "does-not-exist.bib", "--no-claims", "--no-exa"],
    emptyFetch
  );
  assert.equal(missingBib.code, 1);
  assert.match(missingBib.stderr, /--bib file not found/i);

  // Missing --text file on paper errors instead of silently ignoring
  const missingText = await captureCli(
    ["paper", "10.1000/test", "--text", "does-not-exist.txt", "--no-exa"],
    emptyFetch
  );
  assert.equal(missingText.code, 1);
  assert.match(missingText.stderr, /--text file not found/i);

  // Directory passed to check returns exit 1 cleanly instead of uncaught EISDIR
  const dirCheck = await captureCli(["check", path.join(repoRoot, "examples"), "--no-exa"], emptyFetch);
  assert.equal(dirCheck.code, 1);
  assert.match(dirCheck.stderr, /not a regular file/i);

  // --llm fails fast when no key or custom base URL is configured
  const k1 = process.env.LLM_API_KEY;
  const k2 = process.env.OPENAI_API_KEY;
  const b1 = process.env.LLM_BASE_URL;
  delete process.env.LLM_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.LLM_BASE_URL;
  try {
    const llmNoKey = await captureCli(["check", samplePath, "--llm", "--no-exa"], emptyFetch);
    assert.equal(llmNoKey.code, 1);
    assert.match(llmNoKey.stderr, /LLM_API_KEY/i);
  } finally {
    if (k1 !== undefined) process.env.LLM_API_KEY = k1;
    if (k2 !== undefined) process.env.OPENAI_API_KEY = k2;
    if (b1 !== undefined) process.env.LLM_BASE_URL = b1;
  }

  // ground --limit 0 errors cleanly
  const badLimit = await captureCli(["ground", "some claim", "--limit", "0"]);
  assert.equal(badLimit.code, 1);
  assert.match(badLimit.stderr, /--limit must be an integer/i);
});

test("CLI grim handles negative means, -- terminator, and strict integer validation", async () => {
  const neg = await captureCli(["grim", "-1.23", "12", "--json"]);
  assert.equal(neg.code, 2);
  const parsedNeg = JSON.parse(neg.stdout);
  assert.equal(parsedNeg.applicable, true);
  assert.equal(parsedNeg.consistent, false);
  assert.equal(parsedNeg.reportedMean, "-1.23");

  const dashDash = await captureCli(["grim", "--", "-1.25", "12"]);
  assert.equal(dashDash.code, 0);

  const floatN = await captureCli(["grim", "3.45", "12.5"]);
  assert.equal(floatN.code, 1);
  assert.equal(floatN.stdout, "");
  assert.match(floatN.stderr, /integer/i);

  const badItems = await captureCli(["grim", "3.45", "12", "abc"]);
  assert.equal(badItems.code, 1);
  assert.equal(badItems.stdout, "");
  assert.match(badItems.stderr, /integer/i);

  const negItems = await captureCli(["grim", "3.45", "12", "-1"]);
  assert.equal(negItems.code, 1);
  assert.equal(negItems.stdout, "");
  assert.match(negItems.stderr, /integer/i);

  // Regression: unescaped hyphen range in regex must reject ASCII letters like A3.45
  const alphaMean = await captureCli(["grim", "A3.45", "12"]);
  assert.equal(alphaMean.code, 1);
  assert.equal(alphaMean.stdout, "");
  assert.match(alphaMean.stderr, /<mean> must be a finite number/i);

  // Unicode minus accepted cleanly
  const unicodeMinus = await captureCli(["grim", "−1.23", "12", "--json"]);
  assert.equal(unicodeMinus.code, 2);
  assert.equal(JSON.parse(unicodeMinus.stdout).consistent, false);
});

test("CLI paper --text works without positional query, and ref supports --fail-on-minor", async () => {
  let fetchedUrls = [];
  const mockFetch = async (url) => {
    const u = String(url);
    fetchedUrls.push(u);
    if (u.includes("api.crossref.org/works/10.5555%2F3295222.3295349")) {
      return new Response(
        JSON.stringify({
          message: {
            DOI: "10.5555/3295222.3295349",
            title: ["Attention Is All You Need"],
            author: [{ given: "Ashish", family: "Vaswani" }],
            issued: { "date-parts": [[2018]] },
            "container-title": ["NeurIPS"],
          },
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
  };

  // paper --text alone runs local scan without needing a DOI
  const samplePath = path.join(repoRoot, "examples/sample-manuscript.md");
  const localPaper = await captureCli(["paper", "--text", samplePath, "--no-exa", "--json"], mockFetch);
  assert.equal(localPaper.code, 0);
  assert.equal(fetchedUrls.length, 0);
  const dossier = JSON.parse(localPaper.stdout);
  assert.ok(dossier.textFingerprints.textCharsInspected > 0);

  // ref --fail-on-minor exits 2 on minor year drift (2019 vs 2018)
  const refMinor = await captureCli(
    [
      "ref",
      "Vaswani, A. (2019). Attention Is All You Need. NeurIPS. https://doi.org/10.5555/3295222.3295349",
      "--no-exa",
      "--fail-on-minor",
      "--json",
    ],
    mockFetch
  );
  assert.equal(refMinor.code, 2);
  assert.equal(JSON.parse(refMinor.stdout).status, "minor_inconsistency");
});

test("Child-process CLI and MCP stdio integration tests", async () => {
  // CLI binary --version matches package.json
  const ver = spawnSync(process.execPath, [path.join(repoRoot, "bin/bintex-verify.mjs"), "--version"], {
    encoding: "utf8",
  });
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), pkgJson.version);

  // CLI binary grim -1.23 12 --json keeps stdout pure JSON
  const cliGrim = spawnSync(
    process.execPath,
    [path.join(repoRoot, "bin/bintex-verify.mjs"), "grim", "-1.23", "12", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(cliGrim.status, 2);
  assert.equal(cliGrim.stderr, "");
  assert.equal(JSON.parse(cliGrim.stdout).consistent, false);

  // MCP binary real stdio framing, sequential ordering, batch, errors, and negotiation
  const mcpRun = await sendStdioMcp([
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "check_grim", arguments: { mean: "3.45", sampleSize: 12 } },
    }),
    "{malformed-json",
    "null",
    JSON.stringify([
      { jsonrpc: "2.0", id: 4, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]),
  ]);

  assert.equal(mcpRun.code, 0);
  assert.equal(mcpRun.stderr, "");
  const outLines = mcpRun.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  assert.equal(outLines.length, 6);
  assert.equal(outLines[0].id, 1);
  assert.equal(outLines[0].result.protocolVersion, "2024-11-05");
  assert.equal(outLines[1].id, 2);
  assert.deepEqual(outLines[1].result, {});
  assert.equal(outLines[2].id, 3);
  // Negotiated 2024-11-05 omits structuredContent
  assert.equal("structuredContent" in outLines[2].result, false);
  assert.equal(JSON.parse(outLines[2].result.content[0].text).consistent, false);
  assert.equal(outLines[3].error.code, -32700);
  assert.equal(outLines[4].error.code, -32600);
  assert.ok(Array.isArray(outLines[5]));
  assert.equal(outLines[5].length, 1);
  assert.equal(outLines[5][0].id, 4);
});

test("formatReportMarkdown escapes backticks in titles and suggested fixes", () => {
  const md = formatReportMarkdown(
    {
      checkedAt: "2026-01-01T00:00:00.000Z",
      summary: {
        referencesTotal: 1,
        referencesVerified: 0,
        referencesMinor: 1,
        referencesMajor: 0,
        referencesUnverifiable: 0,
        claimsTotal: 0,
        claimsSupported: 0,
        claimsPartial: 0,
        claimsUnsupported: 0,
        claimsInconclusive: 0,
        orphanCitations: 0,
      },
      references: [
        {
          id: "ref-1",
          number: 1,
          source: "bibliography_text",
          rawText: "test",
          displayTitle: "Paper `with` backticks\nnewline",
          status: "minor_inconsistency",
          matchedBy: "crossref",
          confidence: 0.9,
          discrepancies: [],
          canonical: null,
          suggestedCitation: "Author. `Title` (2024).",
        },
      ],
      claims: [],
      truncatedReferences: true,
      truncatedClaims: false,
    },
    "draft`1.md"
  );
  assert.ok(md.includes("``draft`1.md``"));
  assert.ok(md.includes("Paper `with` backticks newline"));
  assert.ok(md.includes("``Author. `Title` (2024).``"));
  assert.match(md, /truncated/i);
});
