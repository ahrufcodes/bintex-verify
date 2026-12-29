# Citation Audit Benchmark (`bintex-citation-audit-bench-v1`)

A reproducible 20-case diagnostic benchmark testing bibliographic verification across four real-world failure categories:

1. **`clean_real` (6 cases):** Real landmark AI & biomedical papers via arXiv IDs, PubMed PMIDs, and CrossRef DOIs — tests false-positive rate (must classify as `verified`).
2. **`minor_drift` (3 cases):** Subtle metadata drift — year ±1, reordered first author, and wrong venue (must classify as `minor_inconsistency` and flag the exact field).
3. **`major_corruption` (5 cases):** Non-existent DOIs attached to real papers (testing title-search canonical recovery), year off by ≥2, fabricated author lists, and valid DOIs pointing to a completely different paper (must classify as `major_inconsistency` with canonical recovery).
4. **`fabricated` (6 cases):** Plausible-sounding LLM-hallucinated papers across AI, biomedicine, economics, clinical trials, and systems (including fake DOIs, fake PMIDs, and fake arXiv IDs — must classify as `major_inconsistency` with `canonical: null`).

## Reproducing

```bash
# Fast deterministic offline replay (CI default, ~20ms)
npm run bench

# Live run against CrossRef, OpenAlex, and NCBI PubMed (~10s)
npm run bench:live
```

## Latest Measured Live Run (2026-12-29)

Saved in [`citation-audit-bench/latest-live-results.json`](./citation-audit-bench/latest-live-results.json) (wall time: `9.87 s` across 20 live lookups at concurrency 3):

| Category | Passed | Total |
| --- | ---: | ---: |
| `clean_real` | 6 | 6 |
| `minor_drift` | 3 | 3 |
| `major_corruption` | 5 | 5 |
| `fabricated` | 6 | 6 |

- **Exact status accuracy:** `20/20`
- **Canonical recovery match:** `20/20`
- **Discrepancy field accuracy:** `8/8`

> Note: This is a small diagnostic sanity suite, not a comprehensive academic benchmark. Contributions expanding coverage (non-English papers, preprints-to-published pairs, legal citations, and live web-claim grounding via Exa) are welcome.
