# Native Exa Integration Guide

`bintex-verify` uses **[Exa](https://exa.ai)** (`POST /search` and `POST /contents`) as its default web grounding and content extraction backend.

## Setup

Set your Exa API key as an environment variable:

```bash
export EXA_API_KEY="your_exa_api_key"
```

When `EXA_API_KEY` is set, `bintex-verify` automatically uses Exa across all four interfaces (SDK, CLI, MCP server, and GitHub Action). When `EXA_API_KEY` is unset, scholarly registry verification (CrossRef, OpenAlex, PubMed) and direct HTTP URL probing still run cleanly with zero API keys.

---

## Where Exa Runs

| Surface | Endpoint | Role |
| --- | --- | --- |
| `auditSingleReference` / `auditBibliographicReferences` | `POST /contents` | Verifies web citations and extracts clean verbatim page text into `canonical.abstract` (`matchedBy: "exa"`). |
| `runCitationCheck` (Tier 2) | `POST /contents` | Hydrates clean source text for web citations and scholarly links missing open abstracts so deterministic verbatim quote checking can run. |
| `verifyReferences` | `POST /contents` | Rescues bot-protected (HTTP 401/403/406) web references that reject raw `HEAD`/`GET` probes. |
| `groundClaimWithExa` / `bintex-verify ground` / MCP `ground_claim` | `POST /search` | Grounds any factual or research claim against the live web and research papers with extractive `highlights` and numbered verbatim `passages`. |
| `auditPaperIntegrity` / `bintex-verify paper` / MCP `audit_paper_integrity` | `POST /search` + `POST /contents` | Searches `pubpeer.com`, `retractionwatch.com`, and `forbetterscience.com` for post-publication scrutiny notices and optionally hydrates open-access full text for deterministic Statcheck & tortured-phrase scanning. |

---

## Examples

### 1. Live Claim Grounding (CLI)

```bash
EXA_API_KEY=your_key node bin/bintex-verify.mjs ground \
  "AlphaFold predicts 3D protein structures with atomic accuracy" \
  --category "research paper" \
  --limit 5
```

### 2. SDK Usage

```ts
import { exaSearch, exaGetContents, groundClaimWithExa, runCitationCheck } from "bintex-verify";

// Direct claim grounding with numbered verbatim passages
const grounded = await groundClaimWithExa(
  "Transformers dispense with recurrence and convolutions entirely",
  { category: "research paper", numResults: 5 }
);

// Manuscript audit using Exa Contents automatically for web citations
const report = await runCitationCheck({
  text: markdownDraft,
  checkClaims: true,
  exa: { apiKey: process.env.EXA_API_KEY },
});
```

### 3. MCP Server with Exa

```json
{
  "mcpServers": {
    "bintex-verify": {
      "command": "node",
      "args": ["/path/to/bintex-verify/bin/bintex-verify-mcp.mjs"],
      "env": {
        "EXA_API_KEY": "your_exa_api_key"
      }
    }
  }
}
```

### 4. GitHub Action with Exa

```yaml
- uses: ahrufcodes/bintex-verify@v0.2.1
  with:
    file: paper/main.tex
    bib: paper/references.bib
    exa-api-key: ${{ secrets.EXA_API_KEY }}
```

---

## Disabling Exa Explicitly

- CLI: pass `--no-exa`
- SDK: pass `{ useExa: false }`
- MCP: pass `"useExa": false` in `audit_reference`, `verify_document`, or `audit_paper_integrity` arguments
