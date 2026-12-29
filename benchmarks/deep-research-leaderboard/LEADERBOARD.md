# Deep-Research Citation Audit Leaderboard

An open, reproducible benchmark measuring **citation integrity** across deep-research AI agents (ChatGPT Deep Research, Perplexity Deep Research, Gemini Deep Research, Claude Research, BINTEX, and open-source research agents) on the same 10 citation-intensive prompts ([`prompts.json`](./prompts.json)).

Every score on this leaderboard is computed deterministically by `bintex-verify` against live **CrossRef**, **OpenAlex**, **NCBI PubMed**, and **[Exa](https://exa.ai) Contents** (for web citations) — never self-reported by an LLM.

## Current Standings

_Status: Open for initial verified submissions (`v1.0.0`). No unverified or synthetic scores are published in the main table._

| Rank | Agent | Reports | Refs Audited | Verified | Fabricated | Metadata Drift | Orphans | Source Text |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| — | *Awaiting first timestamped submissions* | 0 | 0 | — | — | — | — | — |

## How to Submit a Real Agent Run

1. Run the 10 prompts in [`prompts.json`](./prompts.json) verbatim in the research agent you want to evaluate.
2. Save each unmodified Markdown (or LaTeX) output — including its `References` section — under:
   ```text
   benchmarks/deep-research-leaderboard/submissions/<agent-slug>/
   ├── agent.json                        # { "displayName": "Agent Name (Model / Date)", "runDate": "2026-12-29" }
   ├── ai-01-kv-cache-compression.md
   ├── ai-02-rag-hallucination-benchmarks.md
   └── ...
   ```
3. Run the deterministic audit and update the table:
   ```bash
   EXA_API_KEY=your_exa_key node benchmarks/deep-research-leaderboard/run-leaderboard.mjs --write --print-summary
   ```
4. Open a PR including the raw saved reports and updated `LEADERBOARD.md` + `results.json` so anyone can independently re-verify every number.

## Test the Runner Offline (Synthetic Fixtures)

```bash
npm run leaderboard:demo
```
