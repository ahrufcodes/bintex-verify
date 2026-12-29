# Security Policy

## Reporting a Vulnerability

Please report security issues privately by emailing `support@bintex.life` with `[SECURITY] bintex-verify` in the subject line. Do not open a public GitHub issue for undisclosed vulnerabilities.

## Handling API Keys

- Never commit `EXA_API_KEY`, `OPENAI_API_KEY`, `LLM_API_KEY`, or `OPENALEX_API_KEY` into repositories or CI logs.
- Use GitHub Actions secrets when running `bintex-verify` in CI with `--exa` or LLM entailment enabled.
- All outbound HTTP lookups enforce explicit `AbortSignal.timeout` caps and only permit `http:` / `https:` URLs.
