/**
 * bintex-verify — Open-source citation, bibliographic, and claim-grounding verification engine.
 */

export { PACKAGE_VERSION, DEFAULT_USER_AGENT } from "./version.js";
export * from "./net-safety.js";
export * from "./types.js";
export * from "./bibliographic-audit.js";
export * from "./citation-checker.js";
export * from "./citation-verifier.js";
export * from "./citation-audit.js";
export * from "./evidence-match.js";
export * from "./verification-schema.js";
export * from "./evidence-confidence.js";
export * from "./source-excerpts.js";
export * from "./source-provenance.js";
export * from "./document-parsers.js";
export * from "./exa.js";
export * from "./llm-judge.js";
export * from "./leaderboard.js";
export * from "./statistical-forensics.js";
export * from "./integrity-fingerprints.js";
export * from "./journal-audit.js";
export * from "./paper-integrity.js";
export {
  formatReportMarkdown,
  formatPaperDossierMarkdown,
  formatJournalAuditMarkdown,
} from "./cli.js";
