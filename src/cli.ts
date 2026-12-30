import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditSingleReference } from "./bibliographic-audit.js";
import { runCitationCheck, type CitationCheckReport } from "./citation-checker.js";
import { bibTeXToStructuredCitations, normalizeLatexDocument } from "./document-parsers.js";
import { groundClaimWithExa, type ExaSearchCategory } from "./exa.js";
import { auditJournal, type JournalAuditResult } from "./journal-audit.js";
import { createOpenAICompatibleJudge } from "./llm-judge.js";
import { auditPaperIntegrity, type PaperIntegrityDossier } from "./paper-integrity.js";
import { checkGrim } from "./statistical-forensics.js";
import { PACKAGE_VERSION } from "./version.js";

const VERSION = PACKAGE_VERSION;

const EXA_CATEGORIES = new Set<ExaSearchCategory>([
  "company",
  "research paper",
  "news",
  "pdf",
  "github",
  "tweet",
  "personal site",
  "linkedin profile",
  "financial report",
]);

const HELP_TEXT = `bintex-verify v${VERSION} — Open-source citation, paper integrity, and claim-grounding verifier

Usage:
  bintex-verify check <file> [options]        Audit a Markdown, LaTeX (.tex), BibTeX (.bib), or text manuscript
  bintex-verify paper [doi|arxiv|pmid|title]  Run a Paper Integrity Dossier (or pass --text <file> for local text)
  bintex-verify journal "<name|ISSN>"         Run a Journal Health Profile (retraction rate, volume spikes, DOAJ indexing)
  bintex-verify ref "<citation>" [options]    Audit a single citation string, DOI, PMID, or URL
  bintex-verify ground "<claim>" [options]    Ground a claim via Exa Search & Contents (requires EXA_API_KEY)
  bintex-verify grim <mean> <N> [items]       Run a deterministic GRIM granularity check on an integer-scale mean

Check options:
  --bib <file>          Attach a BibTeX (.bib) file when auditing a .tex manuscript
  --json                Output machine-readable JSON
  --markdown            Output a Markdown report (ideal for PR comments / GitHub Job Summaries)
  --no-claims           Skip Tier 2 claim checks (run Tier 1 reference audit only)
  --no-exa              Disable Exa Search/Contents even if EXA_API_KEY is set
  --llm                 Enable OpenAI-compatible LLM entailment judging (uses LLM_API_KEY / OPENAI_API_KEY)
  --fail-on-major       Exit with code 2 if any major reference discrepancy is detected
  --fail-on-minor       Exit with code 2 if any major or minor reference discrepancy is detected
  --fail-on-orphan      Exit with code 2 if any inline citation has no matching bibliography entry
  --max-refs <n>        Maximum references to audit (default: 25; 0 skips reference audits)
  --max-claims <n>      Maximum cited claims to audit (default: 20; 0 skips claim audits)

Paper options:
  --text <file>         Attach local manuscript/extracted text for full-text statcheck & fingerprint scans (may be used without a query)
  --no-exa              Disable Exa Search/Contents even if EXA_API_KEY is set
  --max-refs <n>        Maximum cited references to batch-check in OpenAlex (default: 50; 0 skips)
  --fail-on-retracted   Exit with code 2 if the paper itself is retracted
  --fail-on-high        Exit with code 2 if overallAttention is retracted or high_attention
  --markdown            Output formatted Markdown dossier (default)
  --json                Output machine-readable JSON

Journal options:
  --markdown            Output formatted Markdown profile (default)
  --json                Output machine-readable JSON

Ref options:
  --no-exa              Disable Exa Contents even if EXA_API_KEY is set
  --fail-on-major       Exit with code 2 on major_inconsistency
  --fail-on-minor       Exit with code 2 on major_inconsistency or minor_inconsistency
  --json                Output machine-readable JSON

Ground options:
  --limit <n>           Number of Exa sources to retrieve (1-25, default: 5)
  --category <name>     Exa category (e.g. "research paper", "news", "company", "github", "pdf")
  --json                Output machine-readable JSON

GRIM options:
  --json                Output machine-readable JSON

Environment variables:
  EXA_API_KEY           Enables native Exa Search & Contents web grounding + PubPeer/Retraction Watch lookup
  OPENALEX_API_KEY      Optional higher rate limits for OpenAlex
  LLM_API_KEY           Optional OpenAI-compatible API key for Tier 2 entailment (--llm)
  LLM_BASE_URL          Optional OpenAI-compatible base URL (e.g. http://localhost:11434/v1)
  LLM_MODEL             Optional model name (default: gpt-4o-mini)
`;

const VALUE_FLAGS = new Set([
  "bib",
  "text",
  "max-refs",
  "max-claims",
  "limit",
  "category",
]);

const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "json",
  "markdown",
  "no-claims",
  "no-exa",
  "llm",
  "fail-on-major",
  "fail-on-minor",
  "fail-on-orphan",
  "fail-on-retracted",
  "fail-on-high",
]);

const COMMAND_ALLOWED_FLAGS: Record<string, Set<string>> = {
  check: new Set([
    "help",
    "version",
    "bib",
    "json",
    "markdown",
    "no-claims",
    "no-exa",
    "llm",
    "fail-on-major",
    "fail-on-minor",
    "fail-on-orphan",
    "max-refs",
    "max-claims",
  ]),
  paper: new Set([
    "help",
    "version",
    "text",
    "json",
    "markdown",
    "no-exa",
    "max-refs",
    "fail-on-retracted",
    "fail-on-high",
  ]),
  journal: new Set(["help", "version", "json", "markdown"]),
  ref: new Set(["help", "version", "json", "no-exa", "fail-on-major", "fail-on-minor"]),
  ground: new Set(["help", "version", "json", "limit", "category"]),
  grim: new Set(["help", "version", "json"]),
};

const NEGATIVE_NUMBER_RE = /^-(?:\d+(?:\.\d+)?|\.\d+)$/;

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
  errors: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const errors: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (afterDoubleDash) {
      positional.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!token.startsWith("-") || token === "-" || NEGATIVE_NUMBER_RE.test(token)) {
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
    if (!token.startsWith("--")) {
      errors.push(`Error: unknown option: ${token}`);
      continue;
    }

    const body = token.slice(2);
    const eqIndex = body.indexOf("=");
    if (eqIndex !== -1) {
      const name = body.slice(0, eqIndex);
      const val = body.slice(eqIndex + 1);
      if (VALUE_FLAGS.has(name)) {
        if (val.length === 0) {
          errors.push(`Error: --${name} requires a non-empty value.`);
        } else {
          flags[name] = val;
        }
      } else if (BOOLEAN_FLAGS.has(name)) {
        errors.push(`Error: --${name} does not accept a value.`);
      } else {
        errors.push(`Error: unknown option: --${name}`);
      }
      continue;
    }

    if (VALUE_FLAGS.has(body)) {
      const next = argv[i + 1];
      const nextIsFlag =
        next !== undefined &&
        next.startsWith("-") &&
        next !== "-" &&
        !NEGATIVE_NUMBER_RE.test(next);
      if (next === undefined || nextIsFlag) {
        errors.push(`Error: --${body} requires a value.`);
      } else {
        flags[body] = next;
        i++;
      }
      continue;
    }

    if (BOOLEAN_FLAGS.has(body)) {
      flags[body] = true;
      continue;
    }

    errors.push(`Error: unknown option: --${body}`);
  }

  return { positional, flags, errors };
}

function parseStrictInt(
  raw: string,
  label: string,
  opts: { min: number; max?: number }
): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { error: `Error: ${label} must be an integer (received "${raw}").` };
  }
  const value = Number(trimmed);
  if (
    !Number.isSafeInteger(value) ||
    value < opts.min ||
    (opts.max !== undefined && value > opts.max)
  ) {
    const range = opts.max !== undefined ? `${opts.min}-${opts.max}` : `>= ${opts.min}`;
    return { error: `Error: ${label} must be an integer in range ${range} (received "${raw}").` };
  }
  return { value };
}

function readRequiredFile(
  filePath: string,
  label: string
): { content?: string; resolved: string; error?: string } {
  const resolved = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return { resolved, error: `Error: ${label} not found: ${resolved}` };
  }
  if (!stat.isFile()) {
    return { resolved, error: `Error: ${label} is not a regular file: ${resolved}` };
  }
  try {
    return { resolved, content: fs.readFileSync(resolved, "utf8") };
  } catch (err) {
    return {
      resolved,
      error: `Error: failed to read ${label} (${resolved}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

function escapeMdInline(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

function escapeMdCode(value: string): string {
  const flat = value.replace(/\r?\n/g, " ");
  let maxRun = 0;
  for (const m of flat.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad = flat.startsWith("`") || flat.endsWith("`");
  return needsPad ? `${fence} ${flat} ${fence}` : `${fence}${flat}${fence}`;
}

export function formatReportMarkdown(report: CitationCheckReport, sourceLabel: string): string {
  const s = report.summary;
  const lines: string[] = [
    `## bintex-verify Report — ${escapeMdCode(sourceLabel)}`,
    "",
    `| Metric | Count |`,
    `| --- | ---: |`,
    `| References audited | ${s.referencesTotal} |`,
    `| Verified | ${s.referencesVerified} |`,
    `| Minor discrepancies | ${s.referencesMinor} |`,
    `| Major discrepancies | ${s.referencesMajor} |`,
    `| Unverifiable | ${s.referencesUnverifiable} |`,
    `| Cited claims extracted | ${s.claimsTotal} |`,
    `| Claims supported | ${s.claimsSupported} |`,
    `| Claims partial | ${s.claimsPartial} |`,
    `| Claims unsupported | ${s.claimsUnsupported} |`,
    `| Claims inconclusive | ${s.claimsInconclusive} |`,
    `| Orphan citations | ${s.orphanCitations} |`,
    "",
  ];

  if (report.truncatedReferences || report.truncatedClaims) {
    const parts: string[] = [];
    if (report.truncatedReferences) {
      parts.push(`references capped at ${report.references.length}`);
    }
    if (report.truncatedClaims) {
      parts.push(`cited claims capped at ${report.claims.length}`);
    }
    lines.push(
      `> **Note:** Output was truncated (${parts.join("; ")}). Increase \`--max-refs\` or \`--max-claims\` to inspect all entries.`,
      ""
    );
  }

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
      lines.push(`- **[${ref.number}] ${badge}${via}** — ${escapeMdInline(ref.displayTitle)}`);
      for (const d of ref.discrepancies) {
        lines.push(`  - ${escapeMdCode(d.field)} (${d.severity}): ${escapeMdInline(d.message)}`);
      }
      if (ref.status !== "verified" && ref.suggestedCitation) {
        lines.push(`  - Suggested fix: ${escapeMdCode(ref.suggestedCitation)}`);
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
      lines.push(
        `- **${claim.verdict.toUpperCase()}** ${claim.citationMarkers.join(" ")}: ${escapeMdInline(claim.sentence)}`
      );
      lines.push(`  - ${escapeMdInline(claim.reason)}`);
      if (claim.evidenceQuote) {
        lines.push(`  - Source excerpt: "${escapeMdInline(claim.evidenceQuote)}"`);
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
  ];

  if (report.truncatedReferences || report.truncatedClaims) {
    const parts: string[] = [];
    if (report.truncatedReferences) {
      parts.push(`references capped at ${report.references.length}`);
    }
    if (report.truncatedClaims) {
      parts.push(`cited claims capped at ${report.claims.length}`);
    }
    lines.push(
      `Notice:     truncated (${parts.join("; ")}) — pass --max-refs / --max-claims to inspect all entries.`
    );
  }
  lines.push("");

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

export function formatPaperDossierMarkdown(
  dossier: PaperIntegrityDossier,
  fallbackLabel?: string
): string {
  if (!dossier.paper) {
    return `## Paper Integrity Dossier — Not Found\n\nNo indexed record matched ${escapeMdCode(dossier.query || fallbackLabel || "")}.\n`;
  }
  const p = dossier.paper;
  const r = dossier.referenceAudit;
  const displayTitle = escapeMdInline(p.title || fallbackLabel || "Local Manuscript");
  const lines: string[] = [
    `## Paper Integrity Dossier — ${displayTitle}`,
    "",
    `- **Attention level:** ${escapeMdCode(dossier.overallAttention.toUpperCase())}`,
    `- **Authors:** ${escapeMdInline(p.authorSummary || "Unknown")}${p.year ? ` (${p.year})` : ""}`,
    `- **Venue:** ${escapeMdInline(p.journal || "Unknown")}${p.doi ? ` | **DOI:** ${escapeMdCode(p.doi)}` : ""}${p.pmid ? ` | **PMID:** ${escapeMdCode(p.pmid)}` : ""}`,
    `- **Retracted in registries:** ${p.isRetracted ? "**YES**" : "No"}`,
    `- **References audited:** ${r.auditedCount}/${r.totalReferencedWorks} | **Retracted citations:** ${r.retractedReferences.length}`,
    `- **Statistical checks:** ${dossier.statisticalChecks.totalParsed} parsed (${dossier.statisticalChecks.decisionInconsistent} decision-inconsistent, ${dossier.statisticalChecks.inconsistent} inconsistent)`,
    `- **Text fingerprints (${dossier.textFingerprints.textCharsInspected} chars):** ${dossier.textFingerprints.torturedPhrases.length} tortured phrases, ${dossier.textFingerprints.llmArtifacts.length} LLM-interface phrases`,
    "",
  ];

  if (dossier.signals.length > 0) {
    lines.push("### Integrity Signals", "");
    for (const s of dossier.signals) {
      lines.push(`- **[${s.severity.toUpperCase()}] ${escapeMdCode(s.code)}** — ${escapeMdInline(s.summary)}`);
      lines.push(`  - Evidence: ${escapeMdInline(s.evidence)}`);
      if (s.receiptUrl) lines.push(`  - Receipt: ${s.receiptUrl}`);
    }
    lines.push("");
  } else {
    lines.push(
      "### Integrity Signals",
      "",
      "- No automated integrity anomalies detected across checked registries and text.",
      ""
    );
  }

  if (dossier.journalContext?.found && dossier.journalContext.source) {
    const js = dossier.journalContext.source;
    const jr = dossier.journalContext.retractions;
    lines.push(
      "### Venue Context",
      "",
      `- **${escapeMdInline(js.displayName)}** (${escapeMdInline(js.publisher || "Unknown publisher")}) — ${js.worksCount.toLocaleString("en-US")} indexed works | DOAJ: ${js.isInDoaj ? "Yes" : "No (full-OA journals only)"} | Retracted works: ${jr.retractedWorksCount ?? "n/a"} (${jr.retractionRatePer1000 ?? "n/a"} per 1,000)`,
      ""
    );
  }

  lines.push(`> ${dossier.disclaimer}`, "");
  return lines.join("\n");
}

export function formatJournalAuditMarkdown(audit: JournalAuditResult): string {
  if (!audit.found || !audit.source) {
    return `## Journal Health Profile — Not Found\n\nNo OpenAlex source matched ${escapeMdCode(audit.query)}.\n`;
  }
  const s = audit.source;
  const r = audit.retractions;
  const lines: string[] = [
    `## Journal Health Profile — ${escapeMdInline(s.displayName)}`,
    "",
    `- **Publisher:** ${escapeMdInline(s.publisher || "Unknown")}${s.issnL ? ` | **ISSN-L:** ${escapeMdCode(s.issnL)}` : ""}${s.countryCode ? ` | **Country:** ${escapeMdInline(s.countryCode)}` : ""}`,
    `- **Indexed works:** ${s.worksCount.toLocaleString("en-US")} | **Citations:** ${s.citedByCount.toLocaleString("en-US")} | **DOAJ:** ${s.isInDoaj ? "Yes" : "No (full-OA journals only)"}`,
    `- **Retracted works:** ${r.retractedWorksCount ?? "n/a"} (${r.retractionRatePer1000 ?? "n/a"} per 1,000 indexed works)`,
    "",
  ];
  if (audit.volumeTrend.yearly.length > 0) {
    lines.push("| Year | Indexed Works |", "| ---: | ---: |");
    for (const y of audit.volumeTrend.yearly) {
      lines.push(`| ${y.year} | ${y.worksCount.toLocaleString("en-US")} |`);
    }
    lines.push("");
  }
  if (audit.signals.length > 0) {
    lines.push("### Signals", "");
    for (const sig of audit.signals) {
      lines.push(
        `- **[${sig.severity.toUpperCase()}] ${escapeMdCode(sig.code)}** — ${escapeMdInline(sig.summary)} (${escapeMdInline(sig.evidence)})`
      );
    }
    lines.push("");
  }
  lines.push(`> ${audit.disclaimer}`, "");
  return lines.join("\n");
}

export async function runCli(argv: string[]): Promise<number> {
  const { positional, flags, errors } = parseArgs(argv);

  if (flags.version && errors.length === 0) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  if (flags.help && errors.length === 0) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (errors.length > 0) {
    for (const err of errors) {
      process.stderr.write(`${err}\n`);
    }
    return 1;
  }

  if (positional.length === 0) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const command = positional[0];
  const allowedFlags = COMMAND_ALLOWED_FLAGS[command];
  if (!allowedFlags) {
    process.stderr.write(`Unknown command: ${command}\n\n${HELP_TEXT}`);
    return 1;
  }

  for (const key of Object.keys(flags)) {
    if (!allowedFlags.has(key)) {
      process.stderr.write(`Error: option --${key} is not valid for command "${command}".\n`);
      return 1;
    }
  }

  if (command === "paper") {
    const target = positional.slice(1).join(" ").trim();
    let fullText: string | undefined;
    let textFileLabel: string | undefined;
    if (typeof flags.text === "string") {
      const fileRes = readRequiredFile(flags.text, "--text file");
      if (fileRes.error) {
        process.stderr.write(`${fileRes.error}\n`);
        return 1;
      }
      fullText = fileRes.content;
      textFileLabel = path.basename(fileRes.resolved);
    }
    if (!target && !fullText) {
      process.stderr.write(
        "Error: provide a DOI, arXiv ID, PMID, paper URL, title, or --text <file>.\n"
      );
      return 1;
    }

    let maxReferences = 50;
    if (typeof flags["max-refs"] === "string") {
      const parsed = parseStrictInt(flags["max-refs"], "--max-refs", { min: 0, max: 200 });
      if (parsed.error) {
        process.stderr.write(`${parsed.error}\n`);
        return 1;
      }
      maxReferences = parsed.value!;
    }

    const dossier = await auditPaperIntegrity(target, {
      fullText,
      useExa: flags["no-exa"] ? false : undefined,
      maxReferences,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(dossier, null, 2)}\n`);
    } else {
      process.stdout.write(formatPaperDossierMarkdown(dossier, textFileLabel));
    }
    if (flags["fail-on-retracted"] && dossier.overallAttention === "retracted") return 2;
    if (
      flags["fail-on-high"] &&
      (dossier.overallAttention === "retracted" || dossier.overallAttention === "high_attention")
    ) {
      return 2;
    }
    return 0;
  }

  if (command === "journal") {
    const target = positional.slice(1).join(" ").trim();
    if (!target) {
      process.stderr.write("Error: provide a journal name, ISSN, or OpenAlex source ID.\n");
      return 1;
    }
    const result = await auditJournal(target);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(formatJournalAuditMarkdown(result));
    }
    return 0;
  }

  if (command === "grim") {
    const meanStr = positional[1];
    const nStr = positional[2];
    const itemsStr = positional[3];
    if (!meanStr || !nStr || positional.length > 4) {
      process.stderr.write("Usage: bintex-verify grim <mean> <sampleSize> [items]\n");
      return 1;
    }
    if (!/^[-+−–‐‑‒]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(meanStr.trim())) {
      process.stderr.write(`Error: <mean> must be a finite number (received "${meanStr}").\n`);
      return 1;
    }
    const parsedN = parseStrictInt(nStr, "<sampleSize>", { min: 1 });
    if (parsedN.error) {
      process.stderr.write(`${parsedN.error}\n`);
      return 1;
    }
    let items = 1;
    if (itemsStr !== undefined) {
      const parsedItems = parseStrictInt(itemsStr, "[items]", { min: 1 });
      if (parsedItems.error) {
        process.stderr.write(`${parsedItems.error}\n`);
        return 1;
      }
      items = parsedItems.value!;
    }
    const result = checkGrim(meanStr, parsedN.value!, items);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${result.explanation}\n`);
    }
    return result.applicable && result.consistent === false ? 2 : 0;
  }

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
    const failedMajor = Boolean(flags["fail-on-major"]) && result.status === "major_inconsistency";
    const failedMinor =
      Boolean(flags["fail-on-minor"]) &&
      (result.status === "major_inconsistency" || result.status === "minor_inconsistency");
    return failedMajor || failedMinor ? 2 : 0;
  }

  if (command === "ground") {
    const claim = positional.slice(1).join(" ").trim();
    if (!claim) {
      process.stderr.write("Error: provide a claim string to ground via Exa.\n");
      return 1;
    }
    let limit = 5;
    if (typeof flags.limit === "string") {
      const parsed = parseStrictInt(flags.limit, "--limit", { min: 1, max: 25 });
      if (parsed.error) {
        process.stderr.write(`${parsed.error}\n`);
        return 1;
      }
      limit = parsed.value!;
    }
    let category: ExaSearchCategory | undefined;
    if (typeof flags.category === "string") {
      if (!EXA_CATEGORIES.has(flags.category as ExaSearchCategory)) {
        process.stderr.write(
          `Error: invalid --category "${flags.category}". Valid categories: ${Array.from(EXA_CATEGORIES).join(", ")}.\n`
        );
        return 1;
      }
      category = flags.category as ExaSearchCategory;
    }
    const result = await groundClaimWithExa(claim, {
      numResults: limit,
      category,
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
    if (!filePath || positional.length > 2) {
      process.stderr.write("Error: provide a single file path (e.g. bintex-verify check paper.md).\n");
      return 1;
    }
    const targetFile = readRequiredFile(filePath, "file");
    if (targetFile.error) {
      process.stderr.write(`${targetFile.error}\n`);
      return 1;
    }
    const resolved = targetFile.resolved;
    const rawContent = targetFile.content!;
    const ext = path.extname(resolved).toLowerCase();

    let maxReferences: number | undefined;
    if (typeof flags["max-refs"] === "string") {
      const parsed = parseStrictInt(flags["max-refs"], "--max-refs", { min: 0 });
      if (parsed.error) {
        process.stderr.write(`${parsed.error}\n`);
        return 1;
      }
      maxReferences = parsed.value;
    }

    let maxClaims: number | undefined;
    if (typeof flags["max-claims"] === "string") {
      const parsed = parseStrictInt(flags["max-claims"], "--max-claims", { min: 0 });
      if (parsed.error) {
        process.stderr.write(`${parsed.error}\n`);
        return 1;
      }
      maxClaims = parsed.value;
    }

    if (flags.llm) {
      const hasKey = Boolean(
        process.env.LLM_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim()
      );
      const hasCustomBase = Boolean(process.env.LLM_BASE_URL?.trim());
      if (!hasKey && !hasCustomBase) {
        process.stderr.write(
          "Error: --llm requires LLM_API_KEY or OPENAI_API_KEY (or LLM_BASE_URL for local endpoints like Ollama).\n"
        );
        return 1;
      }
    }

    if (flags["fail-on-orphan"] && flags["no-claims"]) {
      process.stderr.write(
        "Warning: --fail-on-orphan has no effect when combined with --no-claims (inline claims are not extracted).\n"
      );
    }

    let text = rawContent;
    let citations = undefined;
    let checkClaims = !flags["no-claims"];

    if (typeof flags.bib === "string") {
      const bibFile = readRequiredFile(flags.bib, "--bib file");
      if (bibFile.error) {
        process.stderr.write(`${bibFile.error}\n`);
        return 1;
      }
      if (ext === ".tex") {
        const normalized = normalizeLatexDocument(rawContent, bibFile.content);
        text = normalized.text;
        citations = normalized.citations;
      } else {
        process.stderr.write(
          `Warning: --bib is only applied when checking .tex manuscripts (ignoring for ${ext || "plain text"}).\n`
        );
        if (ext === ".bib") {
          citations = bibTeXToStructuredCitations(rawContent);
          text = "";
          checkClaims = false;
        }
      }
    } else if (ext === ".bib") {
      citations = bibTeXToStructuredCitations(rawContent);
      text = "";
      checkClaims = false;
    } else if (ext === ".tex") {
      const normalized = normalizeLatexDocument(rawContent, undefined);
      text = normalized.text;
      citations = normalized.citations;
    }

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
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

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
