# bintex-verify

[![CI](https://github.com/ahrufcodes/bintex-verify/actions/workflows/ci.yml/badge.svg)](https://github.com/ahrufcodes/bintex-verify/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/bintex-verify.svg)](https://www.npmjs.com/package/bintex-verify)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](./package.json)
[![Zero Runtime Dependencies](https://img.shields.io/badge/runtime_dependencies-0-informational.svg)](./package.json)

Open-source citation, paper/journal integrity, statistical forensics, and claim-grounding verification engine for AI research agents, academic manuscripts, and technical writing — extracted from [BINTEX](https://bintex.life).

Zero runtime dependencies. Node.js 20+. Runs as a **TypeScript SDK**, **CLI**, **MCP server**, and **reusable GitHub Action**, with native **[Exa](https://exa.ai) Search & Contents** as the default web grounding and post-publication scrutiny backend alongside **CrossRef**, **OpenAlex**, and **PubMed**.

---

## Why this exists

LLMs and deep-research agents routinely fabricate DOIs, shift publication years, misattribute authors, cite orphan reference numbers (`[9]` when only 4 references exist), or attach real papers to claims those papers never made.

`bintex-verify` checks both layers — and **fails closed**:

1. **Tier 1 — Authoritative Bibliographic & Web Existence Audit**
   - Verifies DOIs, **arXiv IDs** (normalized automatically to DataCite `10.48550/arXiv.<id>`), and PMIDs against CrossRef, OpenAlex, `doi.org` handles, and NCBI PubMed.
   - If a supplied DOI or PMID returns 404, automatically runs a title/author bibliographic search so a mistyped identifier is distinguished from a hallucinated paper and returned with a **1-click canonical fix**.
   - Flags `verified`, `minor_inconsistency` (e.g. year ±1, journal alias, author ordering), `major_inconsistency` (fabricated paper, wrong DOI, year off ≥2, mismatched authors), or `unverifiable` (upstream timeout — never falsely accuses on network outage).
   - Verifies web citations and extracts clean page text via **Exa Contents** (default when `EXA_API_KEY` is set) with direct HTTP fallback.
2. **Tier 2 — Claim Extraction, Verbatim Quote Provenance & Confidence Scoring**
   - Audits Markdown (`.md`), plain text (`.txt`), **LaTeX (`.tex`)**, and **BibTeX (`.bib`)** drafts with numeric (`[1]`, `[1, 2]`, `[1-3]`), author-year (`(Vaswani et al., 2017)`), and `\cite{key}` markers.
   - Catches orphan citations and broken-reference claims deterministically at $0 LLM cost.
   - Hydrates open abstracts (CrossRef JATS, OpenAlex inverted index, PubMed eFetch) and web text (**Exa Contents**).
   - Enforces **deterministic verbatim substring verification** on every supporting quote (paraphrased or invented model quotes are rejected and replaced with real excerpts).
   - Includes BINTEX's monotonic `validateEvidenceMatch` / `validateRelationshipReview` proof checkers and scale-invariant `ec-2.2.0` confidence scorer.
3. **Tier 3 — Deterministic Paper & Journal Integrity Forensics (`v0.2.1`)**
   - **Paper Integrity Dossier (`paper` / `auditPaperIntegrity`)**: Pass any DOI, arXiv ID/URL, PMID, OpenAlex Work ID, or local manuscript (`--text <file>` / `fullText`) to run five verifiable layers:
     1. **Retraction, Expression of Concern & Correction notices** across OpenAlex (`is_retracted`) and CrossRef (`updated-by`, `relation`).
     2. **Reference-graph contamination**: Batch-audits cited works in OpenAlex to detect **retracted citations** plus factual author and same-venue citation ratios.
     3. **Venue / Journal Health Context (`journal` / `auditJournal`)**: Exact OpenAlex retraction count and rate per 1,000 indexed works, multi-year publication volume spike detection (2.5x+ annual jumps above baseline), and DOAJ indexing status.
     4. **Post-Publication Scrutiny via Exa**: Automatically searches `pubpeer.com`, `retractionwatch.com`, and `forbetterscience.com` (and optionally hydrates open-access full text) when `EXA_API_KEY` is configured.
     5. **Deterministic Statistical Forensics & Text Fingerprints**: Rounding-aware Statcheck exact $p$-value recomputation for `t`, `F`, `chi2`, `r`, and `z` tests, **GRIM** integer-mean granularity verification (`grim` / `checkGrim`), curated Cabanac/Labbé **tortured phrases**, and verbatim phrases commonly emitted by LLM interfaces.

> **Design principles & honest scope:** `bintex-verify` never labels a paper "fraud", never emits black-box "fraud percentages", and deliberately excludes probabilistic AI-writing/perplexity detectors (which have high false-positive rates on non-native English researchers). Every integrity signal carries an authoritative registry URL, exact mathematical recomputation, or verbatim text excerpt for human expert review. Semantic entailment still depends on an optional LLM judge (`--llm` / `judgeBatch`) or human review for high-stakes scientific, medical, or legal work.

---

## Quickstart

Requires Node.js 20 or newer. Zero runtime dependencies.

```bash
# Install from npm (zero runtime dependencies)
npm install bintex-verify

# Or run directly without cloning
npx bintex-verify check paper.md

# Or clone and run tests + benchmarks locally
git clone https://github.com/ahrufcodes/bintex-verify.git
cd bintex-verify
npm install
npm test        # build + offline unit & integration tests
npm run demo    # run offline audit demo on examples/sample-manuscript.md
npm run bench   # run 20-case citation audit benchmark (or npm run bench:live)
```

### 1. CLI

```bash
# Audit a Markdown draft (live keyless scholarly APIs + optional Exa Contents if EXA_API_KEY is set)
node bin/bintex-verify.mjs check examples/sample-manuscript.md

# Audit a LaTeX paper with its BibTeX bibliography and fail CI on broken refs or orphans
node bin/bintex-verify.mjs check examples/sample-paper.tex --bib examples/sample-refs.bib --fail-on-major --fail-on-orphan

# Audit a single citation, DOI, PMID, or URL
node bin/bintex-verify.mjs ref "Vaswani, A. (2019). Attention Is All You Need. NeurIPS. https://doi.org/10.5555/3295222.3295349"

# Run a Paper Integrity Dossier on any DOI, arXiv URL, PMID, or local text file
node bin/bintex-verify.mjs paper "10.1016/S0140-6736(20)31180-6" --fail-on-retracted
node bin/bintex-verify.mjs paper "10.1038/s41586-021-03819-2" --text draft.txt
node bin/bintex-verify.mjs paper --text draft.txt --no-exa

# Run a Journal Health Profile by ISSN, OpenAlex source ID, or journal name
node bin/bintex-verify.mjs journal "0028-0836"

# Run a deterministic GRIM granularity check on an integer-scale mean (mean, sample size N)
node bin/bintex-verify.mjs grim 3.45 12
node bin/bintex-verify.mjs grim -1.23 12

# Ground any claim live against the web & research papers via Exa Search + Contents
EXA_API_KEY=your_key node bin/bintex-verify.mjs ground "Transformers dispense with recurrence entirely" --category "research paper"
```

### 2. MCP Server (Claude Code, Cursor, Codex, Goose, Antigravity)

Add `bintex-verify` as a stdio MCP server so coding and research agents can audit citations and ground claims with Exa in real time:

```json
{
  "mcpServers": {
    "bintex-verify": {
      "command": "npx",
      "args": ["-y", "-p", "bintex-verify", "bintex-verify-mcp"],
      "env": {
        "EXA_API_KEY": "your_exa_api_key"
      }
    }
  }
}
```

Exposed MCP tools:
- `audit_reference` — Audit a citation string, DOI, PMID, or URL against CrossRef, OpenAlex, PubMed, and Exa Contents.
- `verify_document` — Two-tier manuscript audit for Markdown, plain text, LaTeX (+ BibTeX), or standalone BibTeX.
- `audit_paper_integrity` — Generate a deterministic Paper Integrity Dossier (retractions, retracted citations, journal context, Exa PubPeer/Retraction Watch lookup, Statcheck p-values, tortured phrases & LLM interface phrases).
- `audit_journal_integrity` — Generate an OpenAlex Journal Health Profile (retraction rate per 1,000 works, volume spike detection, DOAJ status).
- `check_grim` — Deterministic GRIM granularity check on an integer-scale mean for sample size N (and optional item count).
- `audit_statistics` — Deterministic Statcheck-style p-value recomputation for reported `t`, `F`, `chi2`, `r`, and `z` statistics.
- `scan_integrity_fingerprints` — Deterministic verbatim scan for curated tortured phrases and phrases commonly emitted by LLM interfaces.
- `ground_claim` — Live web & research grounding via native Exa Search + Contents, returning numbered verbatim passages.
- `validate_evidence_match` — Deterministic monotonic validator for five-dimension scope checks and verbatim source passages.
- `compute_evidence_confidence` — Deterministic `ec-2.2.0` report confidence scoring.

### 3. TypeScript / JavaScript SDK

```ts
import {
  auditSingleReference,
  runCitationCheck,
  auditPaperIntegrity,
  auditJournal,
  auditStatisticalReporting,
  checkGrim,
  groundClaimWithExa,
  validateEvidenceMatch,
  computeEvidenceConfidence,
} from "bintex-verify";

// 1. Audit a single reference (catches wrong year/DOI + proposes canonical fix)
const ref = await auditSingleReference({
  id: "ref-1",
  rawText: "[1] Vaswani, A. (2019). Attention Is All You Need. NeurIPS. https://doi.org/10.5555/3295222.3295349",
});
console.log(ref.status, ref.discrepancies, ref.suggestedCitation);

// 2. Run a deterministic Paper Integrity Dossier + Journal Health Profile
const dossier = await auditPaperIntegrity("10.1016/S0140-6736(20)31180-6");
console.log(dossier.overallAttention, dossier.referenceAudit.retractedReferences);

const journal = await auditJournal("0028-0836");
console.log(journal.source?.displayName, journal.retractions.retractionRatePer1000);

// 3. Pure-math statistical forensics (Statcheck + GRIM)
console.log(auditStatisticalReporting("Group difference: t(42) = 1.15, p = .012."));
console.log(checkGrim("3.45", 12));

// 4. Two-tier audit of a full manuscript (automatically uses EXA_API_KEY when set)
const report = await runCitationCheck({ text: markdownDraft, checkClaims: true });
console.log(report.summary);

// 5. Live web & research grounding via native Exa Search + Contents
const grounded = await groundClaimWithExa(
  "AlphaFold predicts protein structures with atomic accuracy",
  { category: "research paper", numResults: 5 }
);
console.log(grounded.sources[0].passages);
```

### 4. Reusable GitHub Action (CI Citation Linter for Papers & Docs)

Drop `bintex-verify` into any paper, research, or documentation repo to fail PRs on fabricated DOIs, broken links, or orphan citations:

```yaml
name: Citation Audit
on: [pull_request]

jobs:
  verify-citations:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ahrufcodes/bintex-verify@v0.2.1
        with:
          file: paper/main.tex
          bib: paper/references.bib
          exa-api-key: ${{ secrets.EXA_API_KEY }}
          fail-on-major: "true"
          fail-on-orphan: "true"
          max-refs: "50"
```

---

## Native Web Search Provider: Exa

`bintex-verify` uses **[Exa](https://exa.ai)** (`POST /search` and `POST /contents`) as its default web grounding and content extraction provider when `EXA_API_KEY` is configured — see the full **[Exa Integration Guide](./docs/EXA_INTEGRATION.md)**:
- Hydrates clean verbatim page text for cited web URLs and bot-protected pages so Tier 2 verification has real source text to check against.
- Powers `auditPaperIntegrity` post-publication scrutiny across `pubpeer.com`, `retractionwatch.com`, and `forbetterscience.com`, plus optional open-access full-text hydration for Statcheck and fingerprint scans.
- Powers `groundClaimWithExa` / `bintex-verify ground` / MCP `ground_claim` with extractive highlights and numbered source passages.
- Scholarly metadata checks (CrossRef, OpenAlex, PubMed) and direct HTTP URL checks continue to work with zero API keys when `EXA_API_KEY` is unset.

---

## Diagnostic Benchmark (`bintex-citation-audit-bench-v1`)

Measured live against CrossRef, OpenAlex, and NCBI PubMed (`npm run bench:live`, 9.87 s total across 20 cases — full details in [`benchmarks/README.md`](./benchmarks/README.md)):

| Category | Passed | Total | What it tests |
| --- | ---: | ---: | --- |
| `clean_real` | 6 | 6 | Landmark arXiv, PubMed, and CrossRef citations (0 false positives) |
| `minor_drift` | 3 | 3 | Year ±1, reordered first author, wrong venue |
| `major_corruption` | 5 | 5 | Broken DOIs with canonical recovery, year off ≥2, wrong authors, DOI→wrong-paper swap |
| `fabricated` | 6 | 6 | Plausible LLM-hallucinated papers, fake DOIs/PMIDs/arXiv IDs |

### Multi-Agent Deep-Research Leaderboard

Compare citation fabrication, metadata drift, and orphan-citation rates across research agents (ChatGPT Deep Research, Perplexity, Gemini Deep Research, Claude Research, BINTEX, and open agents) on the same 10 standardized prompts:

- Prompts & protocol: [`benchmarks/deep-research-leaderboard/LEADERBOARD.md`](./benchmarks/deep-research-leaderboard/LEADERBOARD.md)
- Test the scoring pipeline locally: `npm run leaderboard:demo`
- Audit real saved reports (with optional `EXA_API_KEY`): `npm run leaderboard -- --write --print-summary`

---

## Modules

| File | Responsibility |
| --- | --- |
| `src/bibliographic-audit.ts` | Two-stage CrossRef + OpenAlex + PubMed + Exa Contents reference audit & canonical repair |
| `src/citation-checker.ts` | Two-tier manuscript audit (bibliography parsing, orphan detection, verbatim quote enforcement) |
| `src/paper-integrity.ts` | 5-layer Paper Integrity Dossier (retractions, retracted citations, venue context, Exa PubPeer/RW, stats/fingerprints) |
| `src/journal-audit.ts` | OpenAlex Journal Health Profile (retraction rate per 1,000 works, volume spike detection, DOAJ status) |
| `src/statistical-forensics.ts` | Pure-TS special functions, rounding-aware Statcheck (`t`, `F`, `chi2`, `r`, `z`), and GRIM granularity test |
| `src/integrity-fingerprints.ts` | Deterministic curated tortured-phrase and verbatim LLM-interface phrase scanner |
| `src/exa.ts` | Native Exa Search & Contents API client + live claim grounding |
| `src/citation-verifier.ts` | Batched PubMed eSummary, DOI handle registry, HTTP 403 scholarly title→DOI rescue, Exa rescue |
| `src/citation-audit.ts` | Post-hoc inline `[N]` / `(N)` citation range and section-scope checks |
| `src/evidence-match.ts` | Monotonic provenance, assertion-span, counterquote-uncertainty & relationship-review validators |
| `src/verification-schema.ts` | JSON Schema builders and deterministic completion helpers for structured LLM reviews |
| `src/evidence-confidence.ts` | Scale-invariant centrality-weighted `ec-2.2.0` confidence scorer |
| `src/document-parsers.ts` | BibTeX (`.bib`) and LaTeX (`.tex`) manuscript normalizers |
| `src/llm-judge.ts` | Optional OpenAI-compatible entailment judge (OpenAI, DeepSeek, Ollama, OpenRouter, etc.) |
| `src/leaderboard.ts` | Multi-agent citation integrity scoring, ranking, and Markdown leaderboard generator |
| `src/cli.ts` / `src/mcp-server.ts` | Zero-dependency CLI and stdio JSON-RPC 2.0 MCP server |

---

## Related Projects

- **[BINTEX](https://bintex.life)** — The hosted AI research and writing workspace where these verification routines run in production.
- **[open-pcv](https://github.com/ahrufcodes/open-pcv)** — Standalone proof-carrying certificate (`pcv-cert-v1`) validator and monotonic draft repair benchmark.

## License

Apache License, Version 2.0 — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
