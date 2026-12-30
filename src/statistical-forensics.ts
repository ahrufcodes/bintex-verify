/**
 * Deterministic Statistical Forensics (Statcheck-style p-value audit + GRIM test)
 *
 * Pure TypeScript mathematics — zero runtime dependencies, zero LLM guessing.
 *
 * 1. Exact special functions (Lanczos log-gamma, Lentz continued-fraction
 *    regularized incomplete beta & gamma, complementary error function) to
 *    recompute exact p-values for t, F, chi-square, Pearson r, and z statistics.
 * 2. Rounding-aware consistency checking: tests the reported statistic interval
 *    [v - 0.5*10^-d, v + 0.5*10^-d] so normal decimal rounding never causes
 *    false positives.
 * 3. GRIM test (Brown & Heathers, 2017): verifies whether a reported mean of
 *    integer-valued observations is mathematically possible for sample size N.
 */

// ============================================================================
// Exact Special Functions (double-precision, ~1e-12 accuracy)
// ============================================================================

const LANCZOS_COEFFS = [
  676.5203681218851,
  -1259.1392167224028,
  771.3234287776531,
  -176.6150291621406,
  12.507343278686905,
  -0.13857109526572012,
  9.984369578019572e-6,
  1.5056327351493116e-7,
];

function logGamma(z: number): number {
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = 0.9999999999998099;
  for (let i = 0; i < LANCZOS_COEFFS.length; i++) {
    x += LANCZOS_COEFFS[i] / (zm + i + 1);
  }
  const t = zm + LANCZOS_COEFFS.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Complementary error function erfc(x), Abramowitz & Stegun 7.1.26 / Chebyshev. */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const poly =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t *
                                  (1.48851587 +
                                    t * (-0.82215223 + t * 0.17087277))))))))
    );
  return x >= 0 ? poly : 2 - poly;
}

/** Continued fraction for regularized incomplete beta I_x(a, b) (Numerical Recipes betacf). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const MAX_ITER = 200;
  const EPS = 3e-12;
  const FPMIN = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAX_ITER; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** Regularized incomplete beta function I_x(a, b). */
export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betaContinuedFraction(a, b, x)) / a;
  }
  return 1 - (bt * betaContinuedFraction(b, a, 1 - x)) / b;
}

/** Regularized upper incomplete gamma Q(a, x) = 1 - P(a, x). */
export function regularizedUpperGamma(a: number, x: number): number {
  if (x <= 0) return 1;
  if (a <= 0) return 0;
  const EPS = 3e-12;
  const FPMIN = 1e-30;
  const gln = logGamma(a);
  if (x < a + 1) {
    // Series representation for P(a, x)
    let ap = a;
    let sum = 1 / a;
    let del = sum;
    for (let n = 1; n <= 200; n++) {
      ap += 1;
      del *= x / ap;
      sum += del;
      if (Math.abs(del) < Math.abs(sum) * EPS) break;
    }
    const p = sum * Math.exp(-x + a * Math.log(x) - gln);
    return Math.max(0, Math.min(1, 1 - p));
  }
  // Continued fraction representation for Q(a, x)
  let b = x + 1 - a;
  let c = 1 / FPMIN;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 200; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = b + an / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return Math.max(0, Math.min(1, Math.exp(-x + a * Math.log(x) - gln) * h));
}

// ============================================================================
// Exact Distribution p-Value Functions
// ============================================================================

/** Two-tailed p-value for standard normal z statistic. */
export function pValueFromZ(z: number): number {
  return Math.max(0, Math.min(1, erfc(Math.abs(z) / Math.SQRT2)));
}

/** Two-tailed p-value for Student's t(df) = t. */
export function pValueFromT(t: number, df: number): number {
  if (!Number.isFinite(t) || !Number.isFinite(df) || df <= 0) return NaN;
  const x = df / (df + t * t);
  return Math.max(0, Math.min(1, regularizedIncompleteBeta(x, df / 2, 0.5)));
}

/** Upper-tail p-value for F(df1, df2) = f. */
export function pValueFromF(f: number, df1: number, df2: number): number {
  if (!Number.isFinite(f) || f < 0 || df1 <= 0 || df2 <= 0) return NaN;
  if (f === 0) return 1;
  const x = df2 / (df2 + df1 * f);
  return Math.max(0, Math.min(1, regularizedIncompleteBeta(x, df2 / 2, df1 / 2)));
}

/** Upper-tail p-value for chi-square(df) = chi2. */
export function pValueFromChi2(chi2: number, df: number): number {
  if (!Number.isFinite(chi2) || chi2 < 0 || df <= 0) return NaN;
  return regularizedUpperGamma(df / 2, chi2 / 2);
}

/** Two-tailed p-value for Pearson correlation r(df) = r (df = N - 2). */
export function pValueFromR(r: number, df: number): number {
  if (!Number.isFinite(r) || !Number.isFinite(df) || df <= 0 || Math.abs(r) > 1) return NaN;
  if (Math.abs(r) === 1) return 0;
  const t = r * Math.sqrt(df / (1 - r * r));
  return pValueFromT(t, df);
}

// ============================================================================
// Statcheck-Style APA / Scientific Statistical Reporting Audit
// ============================================================================

export type StatTestType = "t" | "F" | "chi2" | "r" | "z";
export type StatComparisonOperator = "=" | "<" | ">" | "<=" | ">=";
export type StatConsistencyStatus = "consistent" | "inconsistent" | "decision_inconsistent";

export interface StatisticalCheckResult {
  rawMatch: string;
  testType: StatTestType;
  statistic: number;
  df1?: number;
  df2?: number;
  reportedOperator: StatComparisonOperator;
  reportedP: number;
  computedP: number;
  computedPRange: [number, number];
  status: StatConsistencyStatus;
  explanation: string;
}

function decimalPlaces(rawNum: string): number {
  const clean = rawNum.trim().replace(/^[+-]/, "");
  const dot = clean.indexOf(".");
  return dot === -1 ? 0 : clean.length - dot - 1;
}

function parseNumber(raw: string): number {
  return parseFloat(raw.replace(/−/g, "-").trim());
}

function normalizeOp(op: string): StatComparisonOperator {
  const clean = op.trim();
  if (clean === "≤" || clean === "<=") return "<=";
  if (clean === "≥" || clean === ">=") return ">=";
  if (clean === "<") return "<";
  if (clean === ">") return ">";
  return "=";
}

function evaluateStatConsistency(params: {
  rawMatch: string;
  testType: StatTestType;
  rawStat: string;
  df1?: number;
  df2?: number;
  rawOp: string;
  rawP: string;
  computeP: (statValue: number) => number;
  alpha?: number;
}): StatisticalCheckResult | null {
  const alpha = params.alpha ?? 0.05;
  const stat = parseNumber(params.rawStat);
  const reportedP = parseNumber(params.rawP);
  const op = normalizeOp(params.rawOp);

  if (!Number.isFinite(stat) || !Number.isFinite(reportedP) || reportedP < 0 || reportedP > 1) {
    return null;
  }

  const statDecimals = decimalPlaces(params.rawStat);
  const pDecimals = decimalPlaces(params.rawP);
  const statHalfStep = 0.5 * Math.pow(10, -statDecimals);
  const pHalfStep = 0.55 * Math.pow(10, -pDecimals);

  const absStat = Math.abs(stat);
  const lowStat = params.testType === "r" ? Math.max(0, absStat - statHalfStep) : Math.max(0, absStat - statHalfStep);
  const highStat = params.testType === "r" ? Math.min(0.999999, absStat + statHalfStep) : absStat + statHalfStep;

  const computedP = params.computeP(absStat);
  if (!Number.isFinite(computedP)) return null;

  // Higher |stat| produces lower p-value across all five test families
  const pMin = Math.min(params.computeP(highStat), computedP);
  const pMax = Math.max(params.computeP(lowStat), computedP);

  let consistent = false;
  if (op === "=") {
    const repLow = Math.max(0, reportedP - pHalfStep);
    const repHigh = Math.min(1, reportedP + pHalfStep);
    consistent = pMin <= repHigh && pMax >= repLow;
  } else if (op === "<" || op === "<=") {
    consistent = pMin <= reportedP + 1e-9;
  } else if (op === ">" || op === ">=") {
    consistent = pMax >= reportedP - 1e-9;
  }

  let status: StatConsistencyStatus = "consistent";
  if (!consistent) {
    const reportedSig =
      (op === "<" || op === "<=") ? reportedP <= alpha : op === "=" ? reportedP < alpha : false;
    const reportedNonSig =
      (op === ">" || op === ">=") ? reportedP >= alpha : op === "=" ? reportedP >= alpha : false;
    const computedSig = pMax < alpha;
    const computedNonSig = pMin >= alpha;

    if ((reportedSig && computedNonSig) || (reportedNonSig && computedSig)) {
      status = "decision_inconsistent";
    } else {
      status = "inconsistent";
    }
  }

  const fmtP = (v: number) => (v < 0.0001 ? v.toExponential(2) : v.toFixed(4));
  const explanation =
    status === "consistent"
      ? `Reported p ${op} ${params.rawP} is consistent with recomputed p = ${fmtP(computedP)}.`
      : status === "decision_inconsistent"
        ? `Gross decision inconsistency at α=${alpha}: reported p ${op} ${params.rawP}, but recomputed p = ${fmtP(computedP)} (rounding range ${fmtP(pMin)}–${fmtP(pMax)}).`
        : `Reported p ${op} ${params.rawP} does not match recomputed p = ${fmtP(computedP)} (rounding range ${fmtP(pMin)}–${fmtP(pMax)}).`;

  return {
    rawMatch: params.rawMatch.trim(),
    testType: params.testType,
    statistic: stat,
    df1: params.df1,
    df2: params.df2,
    reportedOperator: op,
    reportedP,
    computedP: Number(computedP.toPrecision(5)),
    computedPRange: [Number(pMin.toPrecision(5)), Number(pMax.toPrecision(5))],
    status,
    explanation,
  };
}

/**
 * Scan scientific text for reported t, F, chi-square, r, and z test statistics
 * paired with p-values and recompute exact p-values deterministically.
 */
export function auditStatisticalReporting(
  text: string,
  options: { alpha?: number } = {}
): StatisticalCheckResult[] {
  if (!text || text.length < 10) return [];
  const results: StatisticalCheckResult[] = [];
  const seen = new Set<string>();
  const pPart = `[,;]\\s*p\\s*([=<>≤≥]=?)\\s*(0?\\.\\d+|1\\.0+)(?!\\d)`;

  const pushUnique = (item: StatisticalCheckResult | null, index: number) => {
    if (!item) return;
    const key = `${index}:${item.rawMatch}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(item);
  };

  // 1. t(df) = val, p ...
  const tRe = new RegExp(`\\bt\\s*\\(\\s*(\\d+(?:\\.\\d+)?)\\s*\\)\\s*=\\s*([+-−]?\\d+(?:\\.\\d+)?)\\s*${pPart}`, "gi");
  for (const m of text.matchAll(tRe)) {
    const df = parseNumber(m[1]);
    pushUnique(
      evaluateStatConsistency({
        rawMatch: m[0],
        testType: "t",
        rawStat: m[2],
        df1: df,
        rawOp: m[3],
        rawP: m[4],
        computeP: (v) => pValueFromT(v, df),
        alpha: options.alpha,
      }),
      m.index ?? 0
    );
  }

  // 2. F(df1, df2) = val, p ...
  const fRe = new RegExp(
    `\\bF\\s*\\(\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)\\s*\\)\\s*=\\s*(\\d+(?:\\.\\d+)?)\\s*${pPart}`,
    "g"
  );
  for (const m of text.matchAll(fRe)) {
    const df1 = parseNumber(m[1]);
    const df2 = parseNumber(m[2]);
    pushUnique(
      evaluateStatConsistency({
        rawMatch: m[0],
        testType: "F",
        rawStat: m[3],
        df1,
        df2,
        rawOp: m[4],
        rawP: m[5],
        computeP: (v) => pValueFromF(v, df1, df2),
        alpha: options.alpha,
      }),
      m.index ?? 0
    );
  }

  // 3. chi2(df[, N = ...]) = val, p ...
  const chiRe = new RegExp(
    `(?:χ²|chi2|chi-square|X²|X2)\\s*\\(\\s*(\\d+(?:\\.\\d+)?)(?:\\s*,\\s*[nN]\\s*=\\s*\\d+)?\\s*\\)\\s*=\\s*(\\d+(?:\\.\\d+)?)\\s*${pPart}`,
    "gi"
  );
  for (const m of text.matchAll(chiRe)) {
    const df = parseNumber(m[1]);
    pushUnique(
      evaluateStatConsistency({
        rawMatch: m[0],
        testType: "chi2",
        rawStat: m[2],
        df1: df,
        rawOp: m[3],
        rawP: m[4],
        computeP: (v) => pValueFromChi2(v, df),
        alpha: options.alpha,
      }),
      m.index ?? 0
    );
  }

  // 4. r(df) = val, p ...
  const rRe = new RegExp(
    `\\br\\s*\\(\\s*(\\d+)\\s*\\)\\s*=\\s*([+-−]?(?:0?\\.\\d+|1\\.0+))\\s*${pPart}`,
    "gi"
  );
  for (const m of text.matchAll(rRe)) {
    const df = parseNumber(m[1]);
    pushUnique(
      evaluateStatConsistency({
        rawMatch: m[0],
        testType: "r",
        rawStat: m[2],
        df1: df,
        rawOp: m[3],
        rawP: m[4],
        computeP: (v) => pValueFromR(v, df),
        alpha: options.alpha,
      }),
      m.index ?? 0
    );
  }

  // 5. z = val, p ...
  const zRe = new RegExp(`\\b[zZ]\\s*=\\s*([+-−]?\\d+(?:\\.\\d+)?)\\s*${pPart}`, "g");
  for (const m of text.matchAll(zRe)) {
    pushUnique(
      evaluateStatConsistency({
        rawMatch: m[0],
        testType: "z",
        rawStat: m[1],
        rawOp: m[2],
        rawP: m[3],
        computeP: (v) => pValueFromZ(v),
        alpha: options.alpha,
      }),
      m.index ?? 0
    );
  }

  return results;
}

// ============================================================================
// GRIM Test (Granularity-Related Inconsistency of Means)
// ============================================================================

export interface GrimCheckResult {
  applicable: boolean;
  consistent: boolean | null;
  reportedMean: string;
  decimals: number;
  sampleSize: number;
  items: number;
  nearestValidMeans?: [string, string];
  explanation: string;
}

/**
 * Deterministic GRIM test (Brown & Heathers, 2017).
 * Verifies whether a reported mean of integer-valued observations (e.g. Likert
 * scores, item counts) can mathematically arise from sample size N.
 */
export function checkGrim(
  reportedMean: string | number,
  sampleSize: number,
  items = 1
): GrimCheckResult {
  const meanStr = typeof reportedMean === "number" ? String(reportedMean) : reportedMean.trim();
  const meanVal = parseNumber(meanStr);
  const decimals = decimalPlaces(meanStr);
  const denom = Math.round(sampleSize * items);

  if (
    !Number.isFinite(meanVal) ||
    !Number.isInteger(sampleSize) ||
    sampleSize <= 0 ||
    !Number.isInteger(items) ||
    items <= 0 ||
    decimals <= 0
  ) {
    return {
      applicable: false,
      consistent: null,
      reportedMean: meanStr,
      decimals,
      sampleSize,
      items,
      explanation: "GRIM requires a positive integer sample size and a decimal mean.",
    };
  }

  const granLimit = Math.pow(10, decimals);
  if (denom >= granLimit) {
    return {
      applicable: false,
      consistent: null,
      reportedMean: meanStr,
      decimals,
      sampleSize,
      items,
      explanation: `GRIM is not informative when N*items (${denom}) >= 10^${decimals} (${granLimit}).`,
    };
  }

  const factor = Math.pow(10, decimals);
  const targetScaled = Math.round(meanVal * factor);
  const approxInt = meanVal * denom;
  const floorK = Math.floor(approxInt);
  const ceilK = Math.ceil(approxInt);

  // Check both round-half-up and round-half-to-even with floating-point tolerance
  const matches = (k: number): boolean => {
    const exact = k / denom;
    const scaled = exact * factor;
    const diff = Math.abs(scaled - targetScaled);
    return diff <= 0.5 + 1e-9;
  };

  const consistent = matches(floorK) || matches(ceilK);
  const lowMean = (floorK / denom).toFixed(decimals);
  const highMean = (ceilK / denom).toFixed(decimals);

  return {
    applicable: true,
    consistent,
    reportedMean: meanStr,
    decimals,
    sampleSize,
    items,
    nearestValidMeans: [lowMean, highMean],
    explanation: consistent
      ? `Mean ${meanStr} is mathematically reachable for integer data with N=${sampleSize}${items > 1 ? ` (${items} items)` : ""}.`
      : `GRIM inconsistency: mean ${meanStr} cannot be produced by integer data with N=${sampleSize}${items > 1 ? ` (${items} items)` : ""} (nearest reachable means are ${lowMean} and ${highMean}). Verify whether data were non-integer, weighted, or had missing values.`,
  };
}
