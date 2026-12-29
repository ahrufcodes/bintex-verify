# Leaderboard Submissions

Place unmodified agent research reports here grouped by agent slug:

```text
submissions/
└── my-agent-2026-12/
    ├── agent.json
    ├── ai-01-kv-cache-compression.md
    ├── ai-02-rag-hallucination-benchmarks.md
    └── ...
```

### `agent.json` format

```json
{
  "displayName": "Agent Name (Model / Date)",
  "runDate": "2026-12-29",
  "notes": "Default deep-research mode, no manual edits."
}
```

Then run:

```bash
EXA_API_KEY=your_key node benchmarks/deep-research-leaderboard/run-leaderboard.mjs --write --print-summary
```
