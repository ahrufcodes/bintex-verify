#!/usr/bin/env node
/**
 * Deep-Research Citation Audit Leaderboard Runner
 *
 * Usage:
 *   npm run leaderboard                   # Audit all real reports in submissions/<agent>/
 *   npm run leaderboard:demo              # Offline synthetic fixture demo (CI-safe)
 *   node benchmarks/deep-research-leaderboard/run-leaderboard.mjs --write --print-summary
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isExaConfigured,
  normalizeLatexDocument,
  rankLeaderboardAgents,
  renderLeaderboardMarkdown,
  runCitationCheck,
  scoreAgentSubmission,
} from "../../dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const submissionsDir = path.join(__dirname, "submissions");
const demoMode = process.argv.includes("--demo");
const writeOutputs = process.argv.includes("--write");
const printSummary = process.argv.includes("--print-summary");
const disableExa = process.argv.includes("--no-exa");

async function runDemoFixtures() {
  const originalFetch = globalThis.fetch;
  const realAbstract =
    "We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.";

  globalThis.fetch = async (url) => {
    const u = decodeURIComponent(String(url)).toLowerCase();
    if (u.includes("10.48550/arxiv.1706.03762")) {
      return new Response(
        JSON.stringify({
          message: {
            DOI: "10.48550/arXiv.1706.03762",
            title: ["Attention Is All You Need"],
            author: [{ given: "Ashish", family: "Vaswani" }],
            issued: { "date-parts": [[2017]] },
            "container-title": ["arXiv"],
            abstract: `<jats:p>${realAbstract}</jats:p>`,
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("esummary.fcgi") && u.includes("34265844")) {
      return new Response(
        JSON.stringify({
          result: {
            uids: ["34265844"],
            "34265844": {
              title: "Highly accurate protein structure prediction with AlphaFold.",
              authors: [{ name: "Jumper J" }],
              pubdate: "2021 Aug",
              fulljournalname: "Nature",
              articleids: [{ idtype: "doi", value: "10.1038/s41586-021-03819-2" }],
            },
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("efetch.fcgi") && u.includes("34265844")) {
      return new Response(
        `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>34265844</PMID><Article><Abstract><AbstractText>AlphaFold regularly predicts protein structures with atomic accuracy.</AbstractText></Abstract></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`,
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200 });
  };

  try {
    const cleanDraft = [
      "The Transformer dispenses with recurrence and convolutions entirely [1].",
      "AlphaFold predicts protein structures with atomic accuracy [2].",
      "",
      "## References",
      "[1] Vaswani, A. (2017). Attention Is All You Need. arXiv:1706.03762",
      "[2] Jumper, J. (2021). Highly accurate protein structure prediction with AlphaFold. Nature. PMID: 34265844",
    ].join("\n");

    const sloppyDraft = [
      "The Transformer dispenses with recurrence and convolutions entirely [1].",
      "A fabricated quantum longevity paper solved aging [2].",
      "Unreferenced benchmarks show 99% speedup [7].",
      "",
      "## References",
      "[1] Vaswani, A. (2020). Attention Is All You Need. arXiv:1706.03762",
      "[2] Vance, K. (2025). Quantum-Entangled Sparse Attention for Zero-Shot Protein Synthesis. NeurIPS.",
    ].join("\n");

    const [cleanReport, sloppyReport] = await Promise.all([
      runCitationCheck({ text: cleanDraft, checkClaims: true, useExa: false }),
      runCitationCheck({ text: sloppyDraft, checkClaims: true, useExa: false }),
    ]);

    return [
      scoreAgentSubmission(
        "synthetic-clean-agent",
        [{ promptId: "demo-01", report: cleanReport }],
        "Synthetic Clean Agent (demo fixture)"
      ),
      scoreAgentSubmission(
        "synthetic-sloppy-agent",
        [{ promptId: "demo-01", report: sloppyReport }],
        "Synthetic Sloppy Agent (demo fixture)"
      ),
    ];
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function runRealSubmissions() {
  if (!fs.existsSync(submissionsDir)) return [];
  const agentDirs = fs
    .readdirSync(submissionsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();

  const useExa = !disableExa && isExaConfigured();
  const scores = [];

  for (const agentSlug of agentDirs) {
    const dir = path.join(submissionsDir, agentSlug);
    const metaPath = path.join(dir, "agent.json");
    const meta = fs.existsSync(metaPath)
      ? JSON.parse(fs.readFileSync(metaPath, "utf8"))
      : {};
    const reportFiles = fs
      .readdirSync(dir)
      .filter((f) => /\.(md|txt|tex)$/i.test(f) && f.toLowerCase() !== "readme.md")
      .sort();

    if (reportFiles.length === 0) continue;

    const entries = [];
    for (const file of reportFiles) {
      const fullPath = path.join(dir, file);
      const raw = fs.readFileSync(fullPath, "utf8");
      const ext = path.extname(file).toLowerCase();
      let text = raw;
      let citations = undefined;
      if (ext === ".tex") {
        const bibPath = fullPath.replace(/\.tex$/i, ".bib");
        const bibContent = fs.existsSync(bibPath) ? fs.readFileSync(bibPath, "utf8") : undefined;
        const normalized = normalizeLatexDocument(raw, bibContent);
        text = normalized.text;
        citations = normalized.citations;
      }
      const report = await runCitationCheck({
        text,
        citations,
        checkClaims: true,
        maxReferences: 50,
        maxClaims: 50,
        useExa,
      });
      entries.push({ promptId: path.basename(file, ext), report });
    }

    scores.push(scoreAgentSubmission(agentSlug, entries, meta.displayName || agentSlug));
  }

  return scores;
}

const rows = demoMode ? await runDemoFixtures() : await runRealSubmissions();
const ranked = rankLeaderboardAgents(rows);
const exaEnabled = !demoMode && !disableExa && isExaConfigured();
const generatedAt = new Date().toISOString();

const markdown = renderLeaderboardMarkdown({
  title: demoMode
    ? "Deep-Research Citation Audit Leaderboard (Synthetic Demo Fixture)"
    : "Deep-Research Citation Audit Leaderboard",
  generatedAt,
  mode: demoMode ? "demo" : "live",
  exaEnabled,
  rows: ranked,
});

process.stdout.write(`${markdown}\n`);

if (printSummary && ranked.length > 0) {
  process.stdout.write("--- Shareable Summary ---\n");
  for (const [i, r] of ranked.entries()) {
    process.stdout.write(
      `${i + 1}. ${r.displayName}: ${r.verifiedRate}% verified | ${r.fabricationRate}% fabricated | ${r.metadataDriftRate}% drift | ${r.orphanCitations} orphan cites (${r.referencesAudited} refs across ${r.reportsEvaluated} reports)\n`
    );
  }
}

if (writeOutputs && !demoMode) {
  fs.writeFileSync(path.join(__dirname, "LEADERBOARD.md"), markdown, "utf8");
  fs.writeFileSync(
    path.join(__dirname, "results.json"),
    `${JSON.stringify({ generatedAt, exaEnabled, rows: ranked }, null, 2)}\n`,
    "utf8"
  );
  process.stdout.write(`Updated LEADERBOARD.md and results.json\n`);
}
