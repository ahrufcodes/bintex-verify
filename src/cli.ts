import fs from "node:fs";
import path from "node:path";
import { auditSingleReference } from "./bibliographic-audit.js";
import { runCitationCheck, type CitationCheckReport } from "./citation-checker.js";
import { bibTeXToStructuredCitations, normalizeLatexDocument } from "./document-parsers.js";
import { groundClaimWithExa, type ExaSearchCategory } from "./exa.js";
import { createOpenAICompatibleJudge } from "./llm-judge.js";

const VERSION = "0.1.0";

const HELP_TEXT = `bintex-verify v${VERSION} — Open-source citation, bibliographic, and claim-grounding verifier

Usage:
  bintex-verify check <file> [options]     Audit a Markdown, LaTeX (.tex), BibTeX (.bib), or text manuscript
  bintex-verify ref "<citation>" [options] Audit a single citation string, DOI, PMID, or URL
  bintex-verify ground "<claim>" [options] Ground a claim via Exa Search & Contents (requires EXA_API_KEY)

Check options:
  --bib <file>          Attach a BibTeX (.bib) file when auditing a .tex manuscript
  --json                Output machine-readable JSON
  --markdown            Output a Markdown report (ideal for PR comments / GitHub Job Summaries)
  --no-claims           Skip Tier 2 claim checks (run Tier 1 reference audit only)
  --no-exa              Disable Exa Contents lookup even if EXA_API_KEY is set
  --llm                 Enable OpenAI-compatible LLM entailment judging (uses LLM_API_KEY / OPENAI_API_KEY)
  --fail-on-major       Exit with code 2 if any major reference discrepancy is detected
  --fail-on-minor       Exit with code 2 if any major or minor reference discrepancy is detected
  --fail-on-orphan      Exit with code 2 if any inline citation has no matching bibliography entry
  --max-refs <n>        Maximum references to audit (default: 25)
  --max-claims <n>      Maximum cited claims to audit (default: 20)

Ground options:
  --limit <n>           Number of Exa sources to retrieve (default: 5)
  --category <name>     Exa category (e.g. "research paper", "news", "company", "github", "pdf")
  --json                Output machine-readable JSON

Environment variables:
  EXA_API_KEY           Enables native Exa Search & Contents web grounding (default web provider)
  OPENALEX_API_KEY      Optional higher rate limits for OpenAlex
  LLM_API_KEY           Optional OpenAI-compatible API key for Tier 2 entailment (--llm)
  LLM_BASE_URL          Optional OpenAI-compatible base URL (e.g. http://localhost:11434/v1)
  LLM_MODEL             Optional model name (default: gpt-4o-mini)
`;

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("-")) {
      positional.push(token);
      continue;
    }
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (token === "-v" || token === "--version") {
      flags.version = true;
      continue;
    }
    const clean = token.replace(/^--?/, "");
    const next = argv[i + 1];
    if (
      ["bib", "max-refs", "max-claims", "limit", "category"].includes(clean) &&
      next &&
      !next.startsWith("-")
    ) {
      flags[clean] = next;
      i++;
    } else {
      flags[clean] = true;
    }
  }
  return { positional, flags };
}

export function formatReportMarkdown(report: CitationCheckReport, sourceLabel: string): string {
  const s = report.summary;
  const lines: string[] = [
    `## bintex-verify Report — \`${sourceLabel}\``,
    "",
    `| Metric | Count |`,
    `| --- | ---: |`,
    `| References audited | ${s.referencesTotal} |`,
    `| Verified | ${s.referencesVerified} |`,
    `| Minor discrepancies | ${s.referencesMinor} |`,
    `| Major discrepancies | ${s.referencesMajor} |`,
    `| Unverifiable | ${s.referencesUnverifiable} |`,
    `| Cited claims extracted | ${s.claimsTotal} |`,
    `| Orphan citations | ${s.orphanCitations} |`,
    "",
  ];

  if (report.references.length > 0) {
    lines.push("### References", "");
    for (const ref of report.references) {
      const badge =
        ref.status === "verified"
          ? "VERIFIED"
          : ref.status === "minor_inconsistency"
            ? "MINOR"
            : ref.status === "major_inconsistency"
              ? "MAJOR"
              : "UNVERIFIABLE";
      const via = ref.matchedBy ? ` (${ref.matchedBy})` : "";
      lines.push(`- **[${ref.number}] ${badge}${via}** — ${ref.displayTitle}`);
      for (const d of ref.discrepancies) {
        lines.push(`  - \`${d.field}\` (${d.severity}): ${d.message}`);
      }
      if (ref.status !== "verified" && ref.suggestedCitation) {
        lines.push(`  - Suggested fix: \`${ref.suggestedCitation}\``);
      }
    }
    lines.push("");
  }

  const flaggedClaims = report.claims.filter(
    (c) => c.verdict === "unsupported" || c.verdict === "partial" || c.orphanMarkers.length > 0
  );
  if (flaggedClaims.length > 0) {
    lines.push("### Flagged Claims", "");
    for (const claim of flaggedClaims) {
      lines.push(`- **${claim.verdict.toUpperCase()}** ${claim.citationMarkers.join(" ")}: ${claim.sentence}`);
      lines.push(`  - ${claim.reason}`);
      if (claim.evidenceQuote) {
        lines.push(`  - Source excerpt: "${claim.evidenceQuote}"`);
      }
    }
    lines.push("");
  }

  return lines.join("\n").trim() + "\n";
}

function formatReportTerminal(report: CitationCheckReport, sourceLabel: string): string {
  const s = report.summary;
  const lines: string[] = [
    `bintex-verify — ${sourceLabel}`,
    `References: ${s.referencesTotal} total | ${s.referencesVerified} verified | ${s.referencesMinor} minor | ${s.referencesMajor} major | ${s.referencesUnverifiable} unverifiable`,
    `Claims:     ${s.claimsTotal} cited | ${s.claimsSupported} supported | ${s.claimsPartial} partial | ${s.claimsUnsupported} unsupported | ${s.claimsInconclusive} inconclusive | ${s.orphanCitations} orphan markers`,
    "",
  ];

  for (const ref of report.references) {
    const tag =
      ref.status === "verified"
        ? "[OK]   "
        : ref.status === "minor_inconsistency"
          ? "[MINOR]"
          : ref.status === "major_inconsistency"
            ? "[MAJOR]"
            : "[UNVER]";
    const via = ref.matchedBy ? ` via ${ref.matchedBy}` : "";
    lines.push(`${tag} [${ref.number}] ${ref.displayTitle}${via}`);
    for (const d of ref.discrepancies) {
      lines.push(`        - ${d.field} (${d.severity}): ${d.message}`);
    }
    if (ref.status !== "verified" && ref.suggestedCitation) {
      lines.push(`        -> fix: ${ref.suggestedCitation}`);
    }
  }

  if (report.claims.length > 0) {
    lines.push("", "Claims:");
    for (const claim of report.claims) {
      lines.push(
        `  [${claim.verdict.toUpperCase()}] ${claim.citationMarkers.join(" ")} ${claim.sentence.slice(0, 140)}`
      );
      lines.push(`      ${claim.reason}`);
      if (claim.evidenceQuote) {
        lines.push(`      quote: "${claim.evidenceQuote.slice(0, 180)}"`);
      }
    }
  }

  return lines.join("\n") + "\n";
}

export async function runCli(argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv);

  if (flags.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  if (flags.help || positional.length === 0) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const command = positional[0];

  if (command === "ref") {
    const raw = positional.slice(1).join(" ").trim();
    if (!raw) {
      process.stderr.write("Error: provide a citation string, DOI, PMID, or URL.\n");
      return 1;
    }
    const result = await auditSingleReference(
      { id: "cli-ref-1", rawText: raw },
      { useExa: flags["no-exa"] ? false : undefined }
    );
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Status: ${result.status}${result.matchedBy ? ` (matched via ${result.matchedBy})` : ""}\n`
      );
      if (result.canonical) {
        process.stdout.write(`Title:  ${result.canonical.title}\n`);
        if (result.canonical.authorSummary) {
          process.stdout.write(`Author: ${result.canonical.authorSummary}\n`);
        }
        if (result.canonical.year) process.stdout.write(`Year:   ${result.canonical.year}\n`);
        if (result.canonical.doi) process.stdout.write(`DOI:    ${result.canonical.doi}\n`);
        if (result.canonical.url) process.stdout.write(`URL:    ${result.canonical.url}\n`);
      }
      for (const d of result.discrepancies) {
        process.stdout.write(`  - [${d.severity}] ${d.field}: ${d.message}\n`);
      }
      if (result.suggestedCitation) {
        process.stdout.write(`Suggested: ${result.suggestedCitation}\n`);
      }
    }
    return result.status === "major_inconsistency" && flags["fail-on-major"] ? 2 : 0;
  }

  if (command === "ground") {
    const claim = positional.slice(1).join(" ").trim();
    if (!claim) {
      process.stderr.write("Error: provide a claim string to ground via Exa.\n");
      return 1;
    }
    const limit = flags.limit ? Math.max(1, parseInt(String(flags.limit), 10) || 5) : 5;
    const result = await groundClaimWithExa(claim, {
      numResults: limit,
      category: typeof flags.category === "string" ? (flags.category as ExaSearchCategory) : undefined,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`Claim: ${result.claim}\nSources (${result.sources.length} via Exa):\n\n`);
      for (const s of result.sources) {
        process.stdout.write(`[${s.number}] ${s.title}\n    ${s.url}\n`);
        const snippet = s.highlights[0] || s.excerpt.slice(0, 260);
        if (snippet) process.stdout.write(`    "${snippet.replace(/\s+/g, " ").trim()}"\n`);
        process.stdout.write("\n");
      }
    }
    return 0;
  }

  if (command === "check") {
    const filePath = positional[1];
    if (!filePath) {
      process.stderr.write("Error: provide a file path (e.g. bintex-verify check paper.md).\n");
      return 1;
    }
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      process.stderr.write(`Error: file not found: ${resolved}\n`);
      return 1;
    }
    const rawContent = fs.readFileSync(resolved, "utf8");
    const ext = path.extname(resolved).toLowerCase();

    let text = rawContent;
    let citations = undefined;
    let checkClaims = !flags["no-claims"];

    if (ext === ".bib") {
      citations = bibTeXToStructuredCitations(rawContent);
      text = "";
      checkClaims = false;
    } else if (ext === ".tex") {
      const bibContent =
        typeof flags.bib === "string" && fs.existsSync(path.resolve(flags.bib))
          ? fs.readFileSync(path.resolve(flags.bib), "utf8")
          : undefined;
      const normalized = normalizeLatexDocument(rawContent, bibContent);
      text = normalized.text;
      citations = normalized.citations;
    }

    const maxReferences = flags["max-refs"]
      ? Math.max(1, parseInt(String(flags["max-refs"]), 10) || 25)
      : undefined;
    const maxClaims = flags["max-claims"]
      ? Math.max(1, parseInt(String(flags["max-claims"]), 10) || 20)
      : undefined;

    const judgeBatch = flags.llm ? createOpenAICompatibleJudge() : undefined;

    const report = await runCitationCheck({
      text,
      citations,
      checkClaims,
      judgeBatch,
      maxReferences,
      maxClaims,
      useExa: flags["no-exa"] ? false : undefined,
    });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (flags.markdown) {
      process.stdout.write(formatReportMarkdown(report, path.basename(resolved)));
    } else {
      process.stdout.write(formatReportTerminal(report, path.basename(resolved)));
    }

    const failedMajor = Boolean(flags["fail-on-major"]) && report.summary.referencesMajor > 0;
    const failedMinor =
      Boolean(flags["fail-on-minor"]) &&
      (report.summary.referencesMajor > 0 || report.summary.referencesMinor > 0);
    const failedOrphan = Boolean(flags["fail-on-orphan"]) && report.summary.orphanCitations > 0;

    return failedMajor || failedMinor || failedOrphan ? 2 : 0;
  }

  process.stderr.write(`Unknown command: ${command}\n\n${HELP_TEXT}`);
  return 1;
}

const isDirectRun =
  typeof process !== "undefined" &&
  Boolean(process.argv[1]?.endsWith("cli.js"));

if (isDirectRun) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
