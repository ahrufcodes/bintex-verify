/**
 * Objective Paper-Mill & Copy-Paste Artifact Fingerprints
 *
 * Strictly deterministic verbatim phrase matching — never uses black-box
 * perplexity or "AI-writing probability" classifiers (which suffer severe
 * false positives on non-native English researchers).
 *
 * Covers:
 *   1. Curated "tortured phrases" documented by Cabanac, Labbé & Magazinov
 *      (Problematic Paper Screener) caused by synonym-spinning software,
 *      with domain-context guards to suppress legitimate cross-field prose.
 *   2. Literal verbatim phrases commonly emitted by LLM chat interfaces.
 */

export type FingerprintCategory = "tortured_phrase" | "llm_copy_paste_artifact";

export type FingerprintConfidenceTier = "high" | "contextual";

export interface IntegrityFingerprintHit {
  category: FingerprintCategory;
  matchedPhrase: string;
  expectedTerm?: string;
  excerpt: string;
  offset: number;
  /** Total matched occurrences of this phrase/pattern in the inspected text. */
  count?: number;
  /** Character offsets of matched occurrences (capped at 50 entries; `count` is exact). */
  offsets?: number[];
  /** Precision tier for tortured phrases ("high" vs domain-guarded "contextual"). */
  confidenceTier?: FingerprintConfidenceTier;
  /** True when every matched occurrence appears inside quotation marks or a Markdown blockquote. */
  inQuotes?: boolean;
}

export interface TorturedPhraseEntry {
  phrase: string;
  expected: string;
  tier?: FingerprintConfidenceTier;
  allowPlural?: boolean;
  excludeBefore?: RegExp;
  excludeAfter?: RegExp;
  requireContext?: RegExp;
}

export const TORTURED_PHRASES: ReadonlyArray<TorturedPhraseEntry> = [
  // High-specificity phrases with near-zero legitimate scientific usage
  { phrase: "counterfeit consciousness", expected: "artificial intelligence", tier: "high" },
  { phrase: "counterfeit neural", expected: "artificial neural", tier: "high" },
  { phrase: "bosom peril", expected: "breast cancer", tier: "high" },
  { phrase: "bosom malignancy", expected: "breast cancer", tier: "high", allowPlural: true },
  { phrase: "bosom disease", expected: "breast cancer", tier: "high", allowPlural: true },
  { phrase: "arbitrary woodland", expected: "random forest", tier: "high", allowPlural: true },
  { phrase: "profound neural organization", expected: "deep neural network", tier: "high", allowPlural: true },
  { phrase: "convolutional neural organization", expected: "convolutional neural network", tier: "high", allowPlural: true },
  { phrase: "intermittent neural organization", expected: "recurrent neural network", tier: "high", allowPlural: true },
  { phrase: "bolster vector machine", expected: "support vector machine", tier: "high", allowPlural: true },
  { phrase: "backing vector machine", expected: "support vector machine", tier: "high", allowPlural: true },
  { phrase: "help vector machine", expected: "support vector machine", tier: "high", allowPlural: true },
  { phrase: "innocent bayes", expected: "naive Bayes", tier: "high" },
  { phrase: "guileless bayes", expected: "naive Bayes", tier: "high" },
  { phrase: "k-implies bunching", expected: "k-means clustering", tier: "high" },
  { phrase: "fluffy rationale", expected: "fuzzy logic", tier: "high" },
  { phrase: "hereditary calculation", expected: "genetic algorithm", tier: "high", allowPlural: true },
  {
    phrase: "subterranean insect colony",
    expected: "ant colony optimization",
    tier: "high",
    allowPlural: true,
    requireContext: /\b(?:optimi[sz](?:ation|ing|ed|e)?|algorithm|heuristic|metaheuristic|routing|pheromone|swarm|aco|tsp|scheduling|shortest\s+path)\b/i,
  },
  { phrase: "flag to clamor", expected: "signal to noise", tier: "high" },
  { phrase: "mean squared blunder", expected: "mean squared error", tier: "high", allowPlural: true },
  { phrase: "root mean square blunder", expected: "root mean square error", tier: "high", allowPlural: true },
  { phrase: "cloud figuring", expected: "cloud computing", tier: "high" },
  { phrase: "parkinson's infection", expected: "Parkinson's disease", tier: "high" },
  {
    phrase: "alzheimer's infection",
    expected: "Alzheimer's disease",
    tier: "high",
    excludeAfter: /^\s+(?:hypothesis|hypotheses|theory|theories|model|models|pathway|etiology|aetiology)\b/i,
  },
  { phrase: "tossed around controlled preliminary", expected: "randomized controlled trial", tier: "high", allowPlural: true },
  { phrase: "arbitrary controlled preliminary", expected: "randomized controlled trial", tier: "high", allowPlural: true },
  { phrase: "vitality utilization", expected: "energy consumption", tier: "high" },
  { phrase: "parcel conveyance proportion", expected: "packet delivery ratio", tier: "high", allowPlural: true },

  // Contextual phrases requiring domain guards to avoid cross-discipline false positives
  {
    phrase: "profound learning",
    expected: "deep learning",
    tier: "contextual",
    excludeBefore: /\b(?:severe\s+and|multiple\s+and|have|with|exhibit(?:ed|ing)?|show(?:ed|ing|n)?|caused|causes|induce[ds]?|suffer(?:ed|ing)?\s+from)\s*$/i,
    excludeAfter: /^\s+(?:disabilit(?:y|ies)|difficult(?:y|ies)|deficit(?:s)?|impairment(?:s)?|disorder(?:s)?|experience(?:s)?|challenge(?:s)?|and\s+memory|effect(?:s)?|impact|opportunit(?:y|ies)|journey|transformation|insight|gains?|outcomes?|environment)\b/i,
    requireContext: /\b(?:neural|network|classifier|classification|convolutional|architecture|algorithm|dataset|training|prediction|detection|recognition|segmentation|cnn|rnn|lstm|transformer|backpropagation|feature|epoch|hyperparameter|accuracy|precision|recall|f1|auc|model|models|framework|imaging|radiograph|mri)\b/i,
  },
  {
    phrase: "irregular woodland",
    expected: "random forest",
    tier: "contextual",
    allowPlural: true,
    excludeBefore: /\b(?:uneven-aged|continuous-cover|broadleaf|deciduous|coniferous|ancient|semi-natural|mixed|fragmented|managed)\s*$/i,
    excludeAfter: /^\s+(?:structure|edge|edges|patch|patches|canopy|management|silviculture|stand|stands|habitat|ecosystem|clearing|clearings|area|areas|landscape|cover|regeneration|flora|fauna|parcel|parcels|boundary|boundaries|forest|plot|plots)\b/i,
  },
  {
    phrase: "enormous information",
    expected: "big data",
    tier: "contextual",
    excludeBefore: /\b(?:provides?|carries|carry|contains?|holds?|yields?|offers?|possess(?:es)?|generate[ds]?|requires?|creates?)\s*$/i,
    excludeAfter: /^\s+(?:capacity|density|content|asymmetry|asymmetries|cost|costs|overload|gain|gains|flow|value|potential|gap|gaps|barrier|barriers|advantage|advantages|bandwidth|storage|about|regarding|on|for|into|concerning)\b/i,
    requireContext: /\b(?:analytics|hadoop|spark|mapreduce|nosql|cloud|iot|dataset|mining|warehouse|pipeline|streaming|petabyte|terabyte|scalab|distributed|cluster|processing|algorithm|computing)\b/i,
  },
  {
    phrase: "machine realizing",
    expected: "machine learning",
    tier: "contextual",
    excludeBefore: /\b(?:state|finite-state|finite\s+state|mealy|moore|turing|pushdown|abstract|virtual|quantum|register|deterministic|nondeterministic|minimal|automaton)\s*$/i,
    excludeAfter: /^\s+(?:the|a|an|this|that|any|every|function|behavior|behaviour|specification|language|relation|map|mapping|operator|transformation|circuit|protocol)\b/i,
  },
  {
    phrase: "cardiovascular breakdown",
    expected: "heart failure",
    tier: "contextual",
    allowPlural: true,
    excludeBefore: /\b(?:septic|hemodynamic|haemodynamic|acute|systemic|progressive|terminal|circulatory|metabolic|sudden|catastrophic)\s*$/i,
    requireContext: /\b(?:ejection\s+fraction|nyha|bnp|nt-probnp|cardiomyopathy|congestive|chronic|ventricular|myocardial|diastolic|systolic|echocardiograph|lvad|coronary|hypertension|atrial|arrhythmia|prediction|classifier|dataset|patients?\s+with)\b/i,
  },
  {
    phrase: "remaining vitality",
    expected: "residual energy",
    tier: "contextual",
    excludeBefore: /\b(?:pulp|tooth|dental|tree|seed|tissue|cell|cellular|patient(?:['’]s|s['’])?|patients['’]|emotional|physical|mental|preserv(?:e|es|ed|ing)|assess(?:es|ed|ing)?|evaluat(?:e|es|ed|ing)|measur(?:e|es|ed|ing)|limited|reduced|loss\s+of)\s*$/i,
    excludeAfter: /^\s+(?:of|in)\s+(?:[a-z-]+\s+){0,3}(?:dental|pulp|tooth|teeth|root|roots|tree|trees|seed|seeds|tissue|tissues|cell|cells|plant|plants|embryo|follicle|graft|skin|bone|patient|patients|elderly|older|forest|woodland)\b/i,
    requireContext: /\b(?:wireless\s+sensor|sensor\s+nodes?|wsn|cluster\s+head|leach|packet\s+(?:delivery|routing|conveyance)|battery|base\s+station|energy\s+dissipation|joules?|vitality\s+utilization|routing\s+protocol|sensor\s+network|node\s+lifetime|transmission\s+power)\b/i,
  },
  {
    phrase: "colorectal malignant growth",
    expected: "colorectal cancer",
    tier: "contextual",
    allowPlural: true,
    excludeBefore: /\b(?:a|an|this|the|primary|secondary|solitary|suspicious)\s*$/i,
  },
  {
    phrase: "prostate malignant growth",
    expected: "prostate cancer",
    tier: "contextual",
    allowPlural: true,
    excludeBefore: /\b(?:a|an|this|the|primary|secondary|solitary|suspicious)\s*$/i,
  },
  {
    phrase: "lung malignant growth",
    expected: "lung cancer",
    tier: "contextual",
    allowPlural: true,
    excludeBefore: /\b(?:a|an|this|the|primary|secondary|solitary|suspicious)\s*$/i,
  },
  {
    phrase: "focal sensory system",
    expected: "central nervous system",
    tier: "contextual",
    excludeAfter: /^\s+(?:impairment|dysfunction|deficit|seizure|neuropathy)\b/i,
  },
  { phrase: "oxidative tension", expected: "oxidative stress", tier: "contextual" },
  {
    phrase: "glucose resilience",
    expected: "glucose tolerance",
    tier: "contextual",
    excludeBefore: /\b(?:glycemic|glycaemic|metabolic|postprandial|high-|yeast|bacterial|microbial)\s*$/i,
  },
  {
    phrase: "worldwide positioning framework",
    expected: "global positioning system",
    tier: "contextual",
    requireContext: /\b(?:gps|satellite|navigation|receiver|antenna|signal|coordinates?|latitude|longitude|location|tracking|localization|vehicle|uav|drone|sensor|mobile)\b/i,
  },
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
    regex: /\b(?:certainly|sure)[,!.:—–-]?\s+here(?:['’‘ʼ]s| is)\s+(?:the|a|your)\s+(?:revised|rewritten|paraphrased|updated|summarized|polished|summary)\b/gi,
  },
  {
    label: "Knowledge cutoff disclaimer",
    regex: /\bmy (?:knowledge|training data) cutoff\b/gi,
  },
  {
    label: "I don't have access to real-time information",
    regex: /\bi (?:do not|don['’‘ʼ]t) have access to real[\s\-–—‑]?time\b/gi,
  },
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile a Unicode-aware, offset-preserving regex for a tortured phrase.
 * Matches directly against original text (avoiding `.toLowerCase()` length-shift
 * bugs such as Turkish `İ` -> `i\u0307`), tolerates line breaks, soft hyphens,
 * hyphenated compounds (`flag-to-clamor`), and straight/curly apostrophes.
 */
function compileTorturedPhraseRegex(entry: TorturedPhraseEntry): RegExp {
  const tokens = entry.phrase.split(/[\s-]+/).filter(Boolean);
  const compiledTokens = tokens.map((tok, idx) => {
    const isLast = idx === tokens.length - 1;
    let part = escapeRegex(tok).replace(/'/g, "['’‘ʼ]");
    // Allow "root mean squared blunder" in addition to "root mean square blunder"
    if (tok === "square" && tokens[idx + 1] === "blunder") {
      part = "squared?";
    }
    if (isLast && entry.allowPlural) {
      if (/[^aeiou]y$/i.test(tok)) {
        part = `${part.slice(0, -1)}(?:y|ies)`;
      } else if (/(?:s|x|z|ch|sh)$/i.test(tok)) {
        part = `${part}(?:es)?`;
      } else {
        part = `${part}s?`;
      }
    }
    return part;
  });

  const connector = "(?:[\\s\\u00AD]+|\\s*[-–—‑]\\s*)";
  const body = compiledTokens.join(connector);
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "giu");
}

const COMPILED_TORTURED_PHRASES: ReadonlyArray<{
  entry: TorturedPhraseEntry;
  source: string;
  flags: string;
}> = TORTURED_PHRASES.map((entry) => {
  const re = compileTorturedPhraseRegex(entry);
  return { entry, source: re.source, flags: re.flags };
});

function snippetAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 70);
  const end = Math.min(text.length, index + length + 90);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

/** Detect whether a match sits inside quotation marks or a Markdown blockquote. */
function isLikelyQuoted(text: string, offset: number, length: number): boolean {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  if (/^\s*>/.test(text.slice(lineStart, offset))) return true;

  const prevPara = text.lastIndexOf("\n\n", offset);
  const nextPara = text.indexOf("\n\n", offset + length);
  const paraStart = Math.max(prevPara === -1 ? 0 : prevPara + 2, offset - 220);
  const paraEnd = Math.min(nextPara === -1 ? text.length : nextPara, offset + length + 220);

  const before = text.slice(paraStart, offset);
  const after = text.slice(offset + length, paraEnd);

  // Curly double quotes “ ... ”
  const lastOpenCurlyDouble = before.lastIndexOf("“");
  const lastCloseCurlyDouble = before.lastIndexOf("”");
  if (lastOpenCurlyDouble > lastCloseCurlyDouble && after.includes("”")) return true;

  // Straight double quotes " ... "
  const straightDoubleBefore = (before.match(/"/g) ?? []).length;
  if (straightDoubleBefore % 2 === 1 && after.includes('"')) return true;

  // Curly single quotes ‘ ... ’ (ignore word-internal apostrophes such as don’t / Parkinson’s)
  const lastOpenCurlySingle = before.lastIndexOf("‘");
  const closeCurlySingleMatches = Array.from(before.matchAll(/’(?![\p{L}])/gu));
  const lastCloseCurlySingle =
    closeCurlySingleMatches.length > 0
      ? (closeCurlySingleMatches[closeCurlySingleMatches.length - 1].index ?? -1)
      : -1;
  if (
    lastOpenCurlySingle !== -1 &&
    lastOpenCurlySingle > lastCloseCurlySingle &&
    /’(?![\p{L}])/u.test(after)
  ) {
    return true;
  }

  // Straight single quotes '...' (ignore contractions/possessives)
  const standaloneSingleBefore = (before.match(/(?:^|[\s([{:—–-])'(?=[\p{L}\p{N}])/gu) ?? []).length;
  const standaloneSingleClosedBefore = (before.match(/(?<=[\p{L}\p{N}.!?,])'(?:$|[\s)\]},.!?;:])/gu) ?? []).length;
  if (
    standaloneSingleBefore > standaloneSingleClosedBefore &&
    /(?:^|[\p{L}\p{N}.!?,])'(?:$|[\s)\]},.!?;:])/u.test(after)
  ) {
    return true;
  }

  // Backticks ` ... `
  const backticksBefore = (before.match(/`/g) ?? []).length;
  if (backticksBefore % 2 === 1 && after.includes("`")) return true;

  return false;
}

/**
 * Deterministically scan text for curated tortured phrases and literal LLM
 * interface phrases. Every hit includes an exact verbatim excerpt, exact UTF-16
 * offset, total occurrence count, and quote-context flag.
 */
export function scanIntegrityFingerprints(text: string): IntegrityFingerprintHit[] {
  if (!text || text.length < 10) return [];
  const hits: IntegrityFingerprintHit[] = [];

  for (const compiled of COMPILED_TORTURED_PHRASES) {
    const { entry, source, flags } = compiled;
    const re = new RegExp(source, flags);
    let firstMatchText: string | null = null;
    let firstOffset = -1;
    let count = 0;
    const offsets: number[] = [];
    let allQuoted = true;

    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const idx = match.index;
      const matched = match[0];
      const beforeWin = text.slice(Math.max(0, idx - 80), idx);
      const afterWin = text.slice(idx + matched.length, Math.min(text.length, idx + matched.length + 80));

      if (entry.excludeBefore?.test(beforeWin)) continue;
      if (entry.excludeAfter?.test(afterWin)) continue;
      if (entry.requireContext) {
        const ctxWin = text.slice(
          Math.max(0, idx - 1500),
          Math.min(text.length, idx + matched.length + 1500)
        );
        if (!entry.requireContext.test(ctxWin)) continue;
      }

      count++;
      if (offsets.length < 50) offsets.push(idx);
      const quoted = isLikelyQuoted(text, idx, matched.length);
      if (!quoted) allQuoted = false;
      if (firstMatchText === null) {
        firstMatchText = matched;
        firstOffset = idx;
      }
    }

    if (firstMatchText !== null && count > 0) {
      hits.push({
        category: "tortured_phrase",
        matchedPhrase: firstMatchText,
        expectedTerm: entry.expected,
        excerpt: snippetAround(text, firstOffset, firstMatchText.length),
        offset: firstOffset,
        count,
        offsets,
        confidenceTier: entry.tier ?? "high",
        inQuotes: allQuoted,
      });
    }
  }

  for (const pattern of LLM_ARTIFACT_PATTERNS) {
    // Always construct a fresh RegExp instance so exported constants never share mutable lastIndex state
    const re = new RegExp(pattern.regex.source, pattern.regex.flags);
    let firstMatchText: string | null = null;
    let firstOffset = -1;
    let count = 0;
    const offsets: number[] = [];
    let allQuoted = true;

    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const idx = match.index;
      const matched = match[0];
      count++;
      if (offsets.length < 50) offsets.push(idx);
      if (!isLikelyQuoted(text, idx, matched.length)) allQuoted = false;
      if (firstMatchText === null) {
        firstMatchText = matched;
        firstOffset = idx;
      }
    }

    if (firstMatchText !== null && count > 0) {
      hits.push({
        category: "llm_copy_paste_artifact",
        matchedPhrase: firstMatchText,
        excerpt: snippetAround(text, firstOffset, firstMatchText.length),
        offset: firstOffset,
        count,
        offsets,
        inQuotes: allQuoted,
      });
    }
  }

  return hits.sort((a, b) => a.offset - b.offset);
}
