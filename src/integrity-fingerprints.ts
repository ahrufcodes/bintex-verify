/**
 * Objective Paper-Mill & Copy-Paste Artifact Fingerprints
 *
 * Strictly deterministic verbatim phrase matching — never uses black-box
 * perplexity or "AI-writing probability" classifiers (which suffer severe
 * false positives on non-native English researchers).
 *
 * Covers:
 *   1. Curated "tortured phrases" documented by Cabanac, Labbé & Magazinov
 *      (Problematic Paper Screener) caused by synonym-spinning software.
 *   2. Literal undisclosed LLM copy-paste artifacts left inside published text.
 */

export type FingerprintCategory = "tortured_phrase" | "llm_copy_paste_artifact";

export interface IntegrityFingerprintHit {
  category: FingerprintCategory;
  matchedPhrase: string;
  expectedTerm?: string;
  excerpt: string;
  offset: number;
}

export const TORTURED_PHRASES: ReadonlyArray<{ phrase: string; expected: string }> = [
  { phrase: "counterfeit consciousness", expected: "artificial intelligence" },
  { phrase: "counterfeit neural", expected: "artificial neural" },
  { phrase: "bosom peril", expected: "breast cancer" },
  { phrase: "bosom malignancy", expected: "breast cancer" },
  { phrase: "bosom disease", expected: "breast cancer" },
  { phrase: "colorectal malignant growth", expected: "colorectal cancer" },
  { phrase: "prostate malignant growth", expected: "prostate cancer" },
  { phrase: "lung malignant growth", expected: "lung cancer" },
  { phrase: "irregular woodland", expected: "random forest" },
  { phrase: "arbitrary woodland", expected: "random forest" },
  { phrase: "profound neural organization", expected: "deep neural network" },
  { phrase: "profound learning", expected: "deep learning" },
  { phrase: "convolutional neural organization", expected: "convolutional neural network" },
  { phrase: "intermittent neural organization", expected: "recurrent neural network" },
  { phrase: "bolster vector machine", expected: "support vector machine" },
  { phrase: "backing vector machine", expected: "support vector machine" },
  { phrase: "help vector machine", expected: "support vector machine" },
  { phrase: "innocent bayes", expected: "naive Bayes" },
  { phrase: "guileless bayes", expected: "naive Bayes" },
  { phrase: "k-implies bunching", expected: "k-means clustering" },
  { phrase: "fluffy rationale", expected: "fuzzy logic" },
  { phrase: "hereditary calculation", expected: "genetic algorithm" },
  { phrase: "subterranean insect colony", expected: "ant colony" },
  { phrase: "flag to clamor", expected: "signal to noise" },
  { phrase: "mean squared blunder", expected: "mean squared error" },
  { phrase: "root mean square blunder", expected: "root mean square error" },
  { phrase: "worldwide positioning framework", expected: "global positioning system" },
  { phrase: "cloud figuring", expected: "cloud computing" },
  { phrase: "enormous information", expected: "big data" },
  { phrase: "machine realizing", expected: "machine learning" },
  { phrase: "internet of things (iot) hub", expected: "IoT node" },
  { phrase: "focal sensory system", expected: "central nervous system" },
  { phrase: "oxidative tension", expected: "oxidative stress" },
  { phrase: "glucose resilience", expected: "glucose tolerance" },
  { phrase: "parkinson's infection", expected: "Parkinson's disease" },
  { phrase: "alzheimer's infection", expected: "Alzheimer's disease" },
  { phrase: "cardiovascular breakdown", expected: "heart failure" },
  { phrase: "tossed around controlled preliminary", expected: "randomized controlled trial" },
  { phrase: "arbitrary controlled preliminary", expected: "randomized controlled trial" },
  { phrase: "vitality utilization", expected: "energy consumption" },
  { phrase: "parcel conveyance proportion", expected: "packet delivery ratio" },
  { phrase: "remaining vitality", expected: "residual energy" },
];

export const LLM_ARTIFACT_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  {
    label: "As an AI language model",
    regex: /\bas an (?:ai|artificial intelligence) (?:language )?model\b/gi,
  },
  {
    label: "Regenerate response",
    regex: /\bregenerate response\b/gi,
  },
  {
    label: "Certainly, here is a rewritten/revised version",
    regex: /\b(?:certainly|sure)[,!]?\s+here(?:'s| is)\s+(?:the|a)\s+(?:revised|rewritten|paraphrased|updated|summarized|polished)\b/gi,
  },
  {
    label: "Knowledge cutoff disclaimer",
    regex: /\bmy (?:knowledge|training data) cutoff\b/gi,
  },
  {
    label: "I don't have access to real-time information",
    regex: /\bi (?:do not|don't) have access to real-time\b/gi,
  },
];

function snippetAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 70);
  const end = Math.min(text.length, index + length + 90);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

/**
 * Deterministically scan text for curated tortured phrases and literal LLM
 * copy-paste leftovers. Every hit includes an exact verbatim excerpt and offset.
 */
export function scanIntegrityFingerprints(text: string): IntegrityFingerprintHit[] {
  if (!text || text.length < 10) return [];
  const hits: IntegrityFingerprintHit[] = [];
  const lower = text.toLowerCase();

  for (const entry of TORTURED_PHRASES) {
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(entry.phrase, from);
      if (idx === -1) break;
      const before = idx > 0 ? lower[idx - 1] : " ";
      const after = idx + entry.phrase.length < lower.length ? lower[idx + entry.phrase.length] : " ";
      if (!/[a-z0-9]/i.test(before) && !/[a-z0-9]/i.test(after)) {
        hits.push({
          category: "tortured_phrase",
          matchedPhrase: text.slice(idx, idx + entry.phrase.length),
          expectedTerm: entry.expected,
          excerpt: snippetAround(text, idx, entry.phrase.length),
          offset: idx,
        });
        break; // Record first occurrence per distinct tortured phrase to avoid noise
      }
      from = idx + entry.phrase.length;
    }
  }

  for (const pattern of LLM_ARTIFACT_PATTERNS) {
    pattern.regex.lastIndex = 0;
    const match = pattern.regex.exec(text);
    if (match) {
      hits.push({
        category: "llm_copy_paste_artifact",
        matchedPhrase: match[0],
        excerpt: snippetAround(text, match.index, match[0].length),
        offset: match.index,
      });
    }
  }

  return hits.sort((a, b) => a.offset - b.offset);
}
