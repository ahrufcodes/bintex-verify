# Contributing to bintex-verify

Thank you for helping make AI-assisted research and academic writing more verifiable.

## Principles

1. **Zero runtime dependencies.** The core engine, CLI, and MCP server rely solely on Node.js 20+ built-ins (`fetch`, `node:fs`, `node:readline`, etc.). Keep runtime dependencies at zero unless there is an extraordinary reason.
2. **Fail closed, never fabricate.** Upstream outages produce `"unverifiable"` or `"inconclusive"` rather than false accusations. Quotes must be verified verbatim substrings of source text; validation may downgrade a verdict but never upgrade it.
3. **Every behavior change needs a test.** Add or update unit tests under `test/` using `node:test` and mocked `fetch` so `npm test` stays fast and completely offline.

## Local Development

```bash
npm install
npm test
npm run demo
```

## Good First Contributions

- Additional citation-format parsers (RIS, EndNote XML, CSL-JSON, Org-mode)
- Additional open scholarly registries (EuropePMC, arXiv metadata, ClinicalTrials.gov, Semantic Scholar)
- Benchmark evaluation scripts comparing citation hallucination rates across research agents
- Editor / workflow integrations (Overleaf, Zotero, Obsidian, VS Code)

## Licensing

By submitting a pull request, you agree that your contributions are licensed under the Apache License, Version 2.0 (see [LICENSE](./LICENSE)).
