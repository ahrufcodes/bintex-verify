/**
 * Deterministic Statistical Forensics (Statcheck-style p-value audit + GRIM test)
 *
 * Pure TypeScript mathematics — zero runtime dependencies, zero LLM guessing.
 *
 * 1. High-precision special functions (Lanczos log-gamma, Stirling-delta
 *    cancellation-free prefactors, 2-panel 18-point Gauss-Legendre quadrature
 *    for large parameters, and Lentz continued fractions) achieving ~1e-12 to
 *    1e-14 accuracy across extreme tails and large degrees of freedom (up to 1e8).
 * 2. Rounding-aware consistency checking: tests the reported statistic interval
 *    [v - 0.5*10^-d, v + 0.5*10^-d] (and fractional df rounding intervals for
 *    Welch t / Greenhouse-Geisser F), scientific notation p-values, and
 *    one-tailed context detection so normal reporting never causes false positives.
 * 3. Exact BigInt GRIM test (Brown & Heathers, 2017): verifies whether a reported
 *    mean of integer-valued observations is mathematically possible for sample size N.
 */

// ============================================================================
// High-Precision Special Functions (double-precision, ~1e-12+ accuracy)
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

// 18-point Gauss-Legendre nodes and weights mapped to [0, 1]
const GL18_Y = [
  0.0042174157895344955,
  0.022088025214301144,
  0.053698766751222093,
  0.098147520513738429,
  0.15415647846982339,
  0.22011458446302623,
  0.29412441926857869,
  0.37405688715424723,
  0.45761249347913235,
  0.54238750652086765,
  0.62594311284575277,
  0.70587558073142131,
  0.77988541553697377,
  0.84584352153017661,
  0.90185247948626157,
  0.94630123324877791,
  0.9779119747856988,
  0.9957825842104655,
];

const GL18_W = [
  0.010808006763241711,
  0.024857274447485429,
  0.038212865127444401,
  0.050471022053143667,
  0.061277603355739119,
  0.070321457335325244,
  0.077342337563132552,
  0.082138241872916171,
  0.084571191481571703,
  0.084571191481571703,
  0.082138241872916171,
  0.077342337563132552,
  0.070321457335325244,
  0.061277603355739119,
  0.050471022053143667,
  0.038212865127444401,
  0.024857274447485429,
  0.010808006763241711,
];

const LOG_TWO_PI = Math.log(2 * Math.PI);

function logGamma(z: number): number {
  if (!Number.isFinite(z)) return NaN;
  if (z <= 0 && Number.isInteger(z)) return Infinity;
  if (z < 0.5) {
    return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * z))) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = 0.9999999999998099;
  for (let i = 0; i < LANCZOS_COEFFS.length; i++) {
    x += LANCZOS_COEFFS[i] / (zm + i + 1);
  }
  const t = zm + LANCZOS_COEFFS.length - 0.5;
  return 0.5 * LOG_TWO_PI + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Computes ln(1 + u) - u without catastrophic cancellation near u = 0. */
function log1pMinusU(u: number): number {
  if (Math.abs(u) < 1e-4) {
    const u2 = u * u;
    return -u2 * (0.5 - u * (1 / 3 - u * (0.25 - u * (0.2 - u / 6))));
  }
  return Math.log1p(u) - u;
}

/**
 * Stirling remainder delta(z) = ln(Gamma(z)) - ((z - 0.5)*ln(z) - z + 0.5*ln(2*pi)).
 * Accurate to <1e-16 for z >= 10.
 */
function stirlingDelta(z: number): number {
  const iz = 1 / z;
  const iz2 = iz * iz;
  return (
    iz *
    (1 / 12 +
      iz2 *
        (-1 / 360 +
          iz2 * (1 / 1260 + iz2 * (-1 / 1680 + iz2 * (1 / 1188 - (iz2 * 691) / 360360)))))
  );
}

/** Cancellation-free computation of -x + a*ln(x) - ln(Gamma(a)). */
function logGammaPrefactor(a: number, x: number): number {
  if (a >= 10) {
    const u = (x - a) / a;
    const term = Math.abs(u) < 0.5 ? log1pMinusU(u) : Math.log(x / a) - u;
    return 0.5 * Math.log(a / (2 * Math.PI)) + a * term - stirlingDelta(a);
  }
  return -x + a * Math.log(x) - logGamma(a);
}

/** Cancellation-free computation of ln(Gamma(a+b)) - ln(Gamma(a)) - ln(Gamma(b)) + a*ln(x) + b*ln(1-x). */
function logBetaPrefactor(x: number, oneMinusX: number, a: number, b: number): number {
  const ab = a + b;
  if (a >= 10 && b >= 10) {
    const p = a / ab;
    const q = b / ab;
    const u = (x - p) / p;
    const v = (oneMinusX - q) / q;
    const termA = Math.abs(u) < 0.5 ? log1pMinusU(u) : Math.log(x / p) - u;
    const termB = Math.abs(v) < 0.5 ? log1pMinusU(v) : Math.log(oneMinusX / q) - v;
    return (
      0.5 * Math.log((a * b) / (2 * Math.PI * ab)) +
      stirlingDelta(ab) -
      stirlingDelta(a) -
      stirlingDelta(b) +
      a * termA +
      b * termB
    );
  }
  let logBetaInv: number;
  if (a >= 10) {
    // ln(Gamma(a+b)) - ln(Gamma(a)) without cancellation for large a, small b
    const r = b / a;
    const lgDiff =
      b * Math.log(ab) +
      a * (r < 0.5 ? log1pMinusU(r) : Math.log1p(r) - r) -
      0.5 * Math.log1p(r) +
      stirlingDelta(ab) -
      stirlingDelta(a);
    logBetaInv = lgDiff - logGamma(b);
  } else if (b >= 10) {
    const r = a / b;
    const lgDiff =
      a * Math.log(ab) +
      b * (r < 0.5 ? log1pMinusU(r) : Math.log1p(r) - r) -
      0.5 * Math.log1p(r) +
      stirlingDelta(ab) -
      stirlingDelta(b);
    logBetaInv = lgDiff - logGamma(a);
  } else {
    logBetaInv = logGamma(ab) - logGamma(a) - logGamma(b);
  }
  const logX = x >= 0.5 ? Math.log1p(-oneMinusX) : Math.log(x);
  const log1mX = oneMinusX >= 0.5 ? Math.log1p(-x) : Math.log(oneMinusX);
  return logBetaInv + a * logX + b * log1mX;
}

function glIntegrate(fn: (t: number) => number, lo: number, hi: number, panels = 2): number {
  const step = (hi - lo) / panels;
  let total = 0;
  for (let p = 0; p < panels; p++) {
    const a0 = lo + p * step;
    let sum = 0;
    for (let i = 0; i < GL18_Y.length; i++) {
      sum += GL18_W[i] * fn(a0 + step * GL18_Y[i]);
    }
    total += sum * step;
  }
  return total;
}

/** Complementary error function erfc(x) via exact relation erfc(|x|) = Q(1/2, x^2). */
function erfc(x: number): number {
  if (Number.isNaN(x)) return NaN;
  if (x === Infinity) return 0;
  if (x === -Infinity) return 2;
  if (x === 0) return 1;
  const q = regularizedUpperGamma(0.5, x * x);
  return x >= 0 ? q : 2 - q;
}

/** Continued fraction for regularized incomplete beta I_x(a, b) (modified Lentz). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const MAX_ITER = 1000;
  const EPS = 1e-15;
  const FPMIN = 1e-300;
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
    let aa = (m / (qam + m2)) * ((b - m) / (a + m2)) * x;
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = -((a + m) / (a + m2)) * ((qab + m) / (qap + m2)) * x;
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

/** 2-panel 18-point Gauss-Legendre quadrature for I_x(a, b) when a, b >= 100 near the peak. */
function regularizedIncompleteBetaQuad(x: number, a: number, b: number): number {
  const a1 = a - 1;
  const b1 = b - 1;
  const ab = a + b;
  const ab1 = a1 + b1;
  const mu = a / ab;
  const sig = Math.sqrt((a * b) / (ab * ab * (ab + 1)));
  const p = a1 / ab1;
  const q = b1 / ab1;
  const p0 = a / ab;
  const q0 = b / ab;
  const logModePdf =
    0.5 * Math.log((a * b) / (2 * Math.PI * ab)) +
    stirlingDelta(ab) -
    stirlingDelta(a) -
    stirlingDelta(b) +
    a1 * (Math.log1p(-1 / a) - Math.log1p(-2 / ab)) +
    b1 * (Math.log1p(-1 / b) - Math.log1p(-2 / ab)) -
    Math.log(p0 * q0);

  const pdf = (t: number): number => {
    if (t <= 0 || t >= 1) return 0;
    const u = (t - p) / p;
    const v = (1 - t - q) / q;
    return Math.exp(a1 * log1pMinusU(u) + b1 * log1pMinusU(v) + logModePdf);
  };

  if (x <= mu) {
    const lo = Math.max(0, Math.min(mu - 10 * sig, x - 8 * sig));
    if (x <= lo) return 0;
    return Math.max(0, Math.min(1, glIntegrate(pdf, lo, x, 2)));
  }
  const hi = Math.min(1, Math.max(mu + 10 * sig, x + 8 * sig));
  if (hi <= x) return 1;
  return Math.max(0, Math.min(1, 1 - glIntegrate(pdf, x, hi, 2)));
}

/**
 * Internal core for I_x(a, b) accepting both x and oneMinusX = 1 - x to avoid
 * precision loss when x is very close to 1.
 */
function regularizedIncompleteBetaCore(
  x: number,
  oneMinusX: number,
  a: number,
  b: number
): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0 || Number.isNaN(x) || Number.isNaN(oneMinusX)) {
    return NaN;
  }
  if (x <= 0) return 0;
  if (oneMinusX <= 0) return 1;

  if (a >= 100 && b >= 100) {
    const ab = a + b;
    const mu = a / ab;
    const sig = Math.sqrt((a * b) / (ab * ab * (ab + 1)));
    if (Math.abs(x - mu) <= 10 * sig) {
      return regularizedIncompleteBetaQuad(x, a, b);
    }
  }

  const useLower = x * (b + 1) < oneMinusX * (a + 1);
  const bt = Math.exp(logBetaPrefactor(x, oneMinusX, a, b));
  if (bt === 0) return useLower ? 0 : 1;
  // Symmetry criterion: x < (a + 1) / (a + b + 2)  <=>  x*(b + 1) < (1 - x)*(a + 1)
  if (useLower) {
    return Math.max(0, Math.min(1, (bt * betaContinuedFraction(a, b, x)) / a));
  }
  return Math.max(0, Math.min(1, 1 - (bt * betaContinuedFraction(b, a, oneMinusX)) / b));
}

/** Regularized incomplete beta function I_x(a, b). */
export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0 || Number.isNaN(x)) {
    return NaN;
  }
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return regularizedIncompleteBetaCore(x, 1 - x, a, b);
}

/** 2-panel 18-point Gauss-Legendre quadrature for Q(a, x) when a >= 100 near the peak. */
function regularizedUpperGammaQuad(a: number, x: number): number {
  const a1 = a - 1;
  const sqa1 = Math.sqrt(a1);
  const normLog = -0.5 * Math.log(2 * Math.PI * a1) - stirlingDelta(a1);
  const pdf = (t: number): number => {
    if (t <= 0) return 0;
    const u = (t - a1) / a1;
    return Math.exp(a1 * log1pMinusU(u) + normLog);
  };

  if (x > a1) {
    const xu = Math.max(a1 + 10 * sqa1, x + 8 * sqa1);
    return Math.max(0, Math.min(1, glIntegrate(pdf, x, xu, 2)));
  }
  const xu = Math.max(0, Math.min(a1 - 10 * sqa1, x - 8 * sqa1));
  if (x <= xu) return 1;
  return Math.max(0, Math.min(1, 1 - glIntegrate(pdf, xu, x, 2)));
}

/** Regularized upper incomplete gamma Q(a, x) = 1 - P(a, x). */
export function regularizedUpperGamma(a: number, x: number): number {
  if (!Number.isFinite(a) || a <= 0 || Number.isNaN(x)) return NaN;
  if (x <= 0) return 1;
  if (x === Infinity) return 0;

  if (a >= 100 && Math.abs(x - (a - 1)) <= 10 * Math.sqrt(a)) {
    return regularizedUpperGammaQuad(a, x);
  }

  const EPS = 1e-15;
  const FPMIN = 1e-300;
  const pref = logGammaPrefactor(a, x);

  if (x < a + 1) {
    // Series representation for P(a, x)
    let ap = a;
    let sum = 1 / a;
    let del = sum;
    const maxIter = Math.max(1000, Math.ceil(10 * Math.sqrt(a)) + 500);
    for (let n = 1; n <= maxIter; n++) {
      ap += 1;
      del *= x / ap;
      sum += del;
      if (Math.abs(del) < Math.abs(sum) * EPS) break;
    }
    const p = sum * Math.exp(pref);
    return Math.max(0, Math.min(1, 1 - p));
  }

  // Continued fraction representation for Q(a, x)
  let b = x + 1 - a;
  let c = 1 / FPMIN;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 1000; i++) {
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
  return Math.max(0, Math.min(1, Math.exp(pref) * h));
}

// ============================================================================
// Exact Distribution p-Value Functions
// ============================================================================

/** Two-tailed p-value for standard normal z statistic. */
export function pValueFromZ(z: number): number {
  if (!Number.isFinite(z)) return NaN;
  const az = Math.abs(z);
  if (az === 0) return 1;
  return Math.max(0, Math.min(1, erfc(az / Math.SQRT2)));
}

/** Two-tailed p-value for Student's t(df) = t. */
export function pValueFromT(t: number, df: number): number {
  if (!Number.isFinite(t) || !Number.isFinite(df) || df <= 0) return NaN;
  if (t === 0) return 1;
  const t2 = t * t;
  if (!Number.isFinite(t2)) return 0;
  const denom = df + t2;
  const x = df / denom;
  const oneMinusX = t2 / denom;
  return Math.max(0, Math.min(1, regularizedIncompleteBetaCore(x, oneMinusX, df / 2, 0.5)));
}

/** Upper-tail p-value for F(df1, df2) = f. */
export function pValueFromF(f: number, df1: number, df2: number): number {
  if (!Number.isFinite(f) || !Number.isFinite(df1) || !Number.isFinite(df2) || f < 0 || df1 <= 0 || df2 <= 0) {
    return NaN;
  }
  if (f === 0) return 1;
  const num = df1 * f;
  if (!Number.isFinite(num)) return 0;
  const denom = df2 + num;
  const x = df2 / denom;
  const oneMinusX = num / denom;
  return Math.max(0, Math.min(1, regularizedIncompleteBetaCore(x, oneMinusX, df2 / 2, df1 / 2)));
}

/** Upper-tail p-value for chi-square(df) = chi2. */
export function pValueFromChi2(chi2: number, df: number): number {
  if (!Number.isFinite(chi2) || !Number.isFinite(df) || chi2 < 0 || df <= 0) return NaN;
  return regularizedUpperGamma(df / 2, chi2 / 2);
}

/** Two-tailed p-value for Pearson correlation r(df) = r (df = N - 2). */
export function pValueFromR(r: number, df: number): number {
  if (!Number.isFinite(r) || !Number.isFinite(df) || df <= 0 || Math.abs(r) > 1) return NaN;
  const ar = Math.abs(r);
  if (ar === 0) return 1;
  if (ar === 1) return 0;
  // Direct identity: df / (df + t^2) = 1 - r^2 = (1 - |r|)*(1 + |r|), avoiding overflow of df/(1-r^2)
  const x = (1 - ar) * (1 + ar);
  const oneMinusX = ar * ar;
  return Math.max(0, Math.min(1, regularizedIncompleteBetaCore(x, oneMinusX, df / 2, 0.5)));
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
  oneTailedDetected?: boolean;
}

const UNICODE_MINUS_RE = /[−–‐‑‒]/g;

const SUPERSCRIPT_MAP: Record<string, string> = {
  "⁰": "0",
  "¹": "1",
  "²": "2",
  "³": "3",
  "⁴": "4",
  "⁵": "5",
  "⁶": "6",
  "⁷": "7",
  "⁸": "8",
  "⁹": "9",
  "⁻": "-",
  "⁺": "+",
};

function normalizeMinus(raw: string): string {
  return raw.replace(UNICODE_MINUS_RE, "-").trim();
}

function decimalPlaces(rawNum: string): number {
  const clean = normalizeMinus(rawNum).replace(/^[+-]/, "").replace(/,/g, "");
  const dot = clean.indexOf(".");
  return dot === -1 ? 0 : clean.length - dot - 1;
}

function parseNumber(raw: string): number {
  return parseFloat(normalizeMinus(raw).replace(/,/g, ""));
}

function normalizeOp(op: string): StatComparisonOperator | null {
  const clean = op.trim();
  if (clean === "≤" || clean === "<=") return "<=";
  if (clean === "≥" || clean === ">=") return ">=";
  if (clean === "<") return "<";
  if (clean === ">") return ">";
  if (clean === "=") return "=";
  return null;
}

function parseReportedP(rawP: string): { value: number; halfStep: number } | null {
  let norm = normalizeMinus(rawP);
  // Convert Unicode superscript exponents (e.g. 10⁻⁵ -> 10^-5)
  norm = norm.replace(/([⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)/g, (sup) => {
    const ascii = sup
      .split("")
      .map((ch) => SUPERSCRIPT_MAP[ch] ?? ch)
      .join("");
    return `^${ascii}`;
  });

  // 1. Scientific notation with e/E (e.g. 1.2e-4, 1.0E-05, .8e-4)
  const eMatch = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*[eE]\s*([+-]?\d+)$/.exec(norm);
  if (eMatch) {
    const mantissa = eMatch[1];
    const exp = parseInt(eMatch[2], 10);
    const value = Number(`${mantissa}e${exp}`);
    if (!Number.isFinite(value) || value < 0 || value > 1) return null;
    const mDec = decimalPlaces(mantissa);
    const halfStep = 0.5 * Math.pow(10, exp - mDec);
    return { value, halfStep };
  }

  // 2. Scientific notation with × 10^e (e.g. 2.3 × 10^-5, 1.00 x 10^{-5}, 2.3 * 10⁻⁵)
  const x10Match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*[×xX*·]\s*10\s*\^\s*\{?\s*([+-]?\d+)\s*\}?$/.exec(norm);
  if (x10Match) {
    const mantissa = x10Match[1];
    const exp = parseInt(x10Match[2], 10);
    const value = Number(`${mantissa}e${exp}`);
    if (!Number.isFinite(value) || value < 0 || value > 1) return null;
    const mDec = decimalPlaces(mantissa);
    const halfStep = 0.5 * Math.pow(10, exp - mDec);
    return { value, halfStep };
  }

  // 3. Bare power of 10 (e.g. 10^-5, 10^{-4}, 10⁻⁶)
  const pow10Match = /^10\s*\^\s*\{?\s*([+-]?\d+)\s*\}?$/.exec(norm);
  if (pow10Match) {
    const exp = parseInt(pow10Match[1], 10);
    const value = Math.pow(10, exp);
    if (!Number.isFinite(value) || value < 0 || value > 1) return null;
    const halfStep = 0.5 * Math.pow(10, exp);
    return { value, halfStep };
  }

  // 4. Plain decimal or integer 0 / 1
  if (!/^(?:0?\.\d+|1(?:\.0+)?|0)$/.test(norm)) return null;
  const value = parseFloat(norm);
  if (!Number.isFinite(value) || value < 0 || value > 1) return null;
  const dec = decimalPlaces(norm);
  // Bare "p = 0" in statistical output denotes underflow (< 0.0005), not [0, 0.5]
  const halfStep = dec === 0 ? (value === 0 ? 0.0005 : 0.5) : 0.5 * Math.pow(10, -dec);
  return { value, halfStep };
}

function dfInterval(rawDf: string | undefined, dfVal: number | undefined): [number, number] | null {
  if (dfVal === undefined || !Number.isFinite(dfVal) || dfVal <= 0) return null;
  if (!rawDf) return [dfVal, dfVal];
  const dec = decimalPlaces(rawDf);
  if (dec <= 0) return [dfVal, dfVal];
  const half = 0.5 * Math.pow(10, -dec);
  return [Math.max(1e-6, dfVal - half), dfVal + half];
}

function checkIntervalConsistency(
  op: StatComparisonOperator,
  reportedP: number,
  pHalfStep: number,
  pMin: number,
  pMax: number
): boolean {
  if (op === "=") {
    const tol = pHalfStep + 1e-12 * Math.max(1, reportedP);
    const repLow = Math.max(0, reportedP - tol);
    const repHigh = Math.min(1, reportedP + tol);
    return pMin <= repHigh && pMax >= repLow;
  }
  if (op === "<") {
    if (reportedP <= 0) return false;
    return pMin < reportedP * (1 + 1e-12);
  }
  if (op === "<=") {
    return pMin <= reportedP * (1 + 1e-12);
  }
  if (op === ">") {
    if (reportedP >= 1) return false;
    return pMax > reportedP * (1 - 1e-12);
  }
  // op === ">="
  return pMax >= reportedP * (1 - 1e-12);
}

const ONE_TAILED_CONTEXT_RE = /\b(?:one[-\s]?tailed|one[-\s]?sided|directional\s+(?:test|hypothesis|p[-\s]?value))\b/i;

const NON_STAT_Z_BEFORE_RE =
  /(?:\by\s*=\s*[-+−–‐]?(?:\d+(?:\.\d+)?|\.\d+)\s*[,;]\s*$|\b(?:latent|dim(?:ension)?|redshift|coord(?:inate)?s?|depth|height|altitude|position|axis|layer|atomic\s+number|impedance|partition|charge|channel|vector|embed(?:ding)?|slice|index|level|zoom|plane|variable|parameter|hyperparameter)\s*$)/i;

const NON_STAT_Z_AFTER_RE =
  /^\s*(?:dropout|atm|bar|kpa|mpa|pa|mmhg|torr|psi|mev|gev|kev|ev|nm|mm|cm|km|hz|khz|mhz|ghz|mol|kg|mg|mw|kw|mv|ma|ohm|Ω|%|percent|of\s+(?:galaxies|stars|samples|nodes|tokens|edges|pixels|points)|threshold)\b/i;

function evaluateStatConsistency(params: {
  rawMatch: string;
  testType: StatTestType;
  rawStat: string;
  rawDf1?: string;
  rawDf2?: string;
  df1?: number;
  df2?: number;
  rawOp: string;
  rawP: string;
  computeP: (statValue: number, df1?: number, df2?: number) => number;
  alpha?: number;
  oneTailedContext?: boolean;
}): StatisticalCheckResult | null {
  const alpha = params.alpha ?? 0.05;
  const stat = parseNumber(params.rawStat);
  const parsedP = parseReportedP(params.rawP);
  const op = normalizeOp(params.rawOp);

  if (!Number.isFinite(stat) || !parsedP || !op) {
    return null;
  }

  const { value: reportedP, halfStep: pHalfStep } = parsedP;
  const statDecimals = decimalPlaces(params.rawStat);
  const statHalfStep = 0.5 * Math.pow(10, -statDecimals);

  const absStat = Math.abs(stat);
  const lowStat = Math.max(0, absStat - statHalfStep);
  const highStat = params.testType === "r" ? Math.min(1, absStat + statHalfStep) : absStat + statHalfStep;

  const computedP = params.computeP(absStat, params.df1, params.df2);
  if (!Number.isFinite(computedP)) return null;

  const df1Range = dfInterval(params.rawDf1, params.df1);
  const df2Range = dfInterval(params.rawDf2, params.df2);
  const statVals = lowStat === highStat ? [absStat] : [lowStat, highStat];
  const df1Vals = df1Range ? (df1Range[0] === df1Range[1] ? [df1Range[0]] : df1Range) : [undefined];
  const df2Vals = df2Range ? (df2Range[0] === df2Range[1] ? [df2Range[0]] : df2Range) : [undefined];

  let pMin = computedP;
  let pMax = computedP;
  for (const sv of statVals) {
    for (const d1 of df1Vals) {
      for (const d2 of df2Vals) {
        const pv = params.computeP(sv, d1, d2);
        if (Number.isFinite(pv)) {
          if (pv < pMin) pMin = pv;
          if (pv > pMax) pMax = pv;
        }
      }
    }
  }

  const twoTailedFamily = params.testType === "t" || params.testType === "r" || params.testType === "z";
  const canBeOneTailed = twoTailedFamily || (params.testType === "F" && params.df1 === 1);
  let consistent = checkIntervalConsistency(op, reportedP, pHalfStep, pMin, pMax);
  let usedOneTailed = false;

  if (!consistent && params.oneTailedContext && canBeOneTailed) {
    const pMin1 = pMin / 2;
    const pMax1 = pMax / 2;
    if (checkIntervalConsistency(op, reportedP, pHalfStep, pMin1, pMax1)) {
      consistent = true;
      usedOneTailed = true;
    }
  }

  const finalComputedP = usedOneTailed ? computedP / 2 : computedP;
  const finalPMin = usedOneTailed ? pMin / 2 : pMin;
  const finalPMax = usedOneTailed ? pMax / 2 : pMax;

  let status: StatConsistencyStatus = "consistent";
  if (!consistent) {
    const reportedSig =
      op === "<" || op === "<=" ? reportedP <= alpha : op === "=" ? reportedP < alpha : false;
    const reportedNonSig =
      op === ">" || op === ">=" ? reportedP >= alpha : op === "=" ? reportedP >= alpha : false;
    const computedSig = finalPMax < alpha;
    const computedNonSig = finalPMin >= alpha;

    if ((reportedSig && computedNonSig) || (reportedNonSig && computedSig)) {
      status = "decision_inconsistent";
    } else {
      status = "inconsistent";
    }
  }

  const fmtP = (v: number) => (v > 0 && v < 0.0001 ? v.toExponential(2) : v.toFixed(4));
  const tailLabel = twoTailedFamily ? "two-tailed" : "upper-tail";
  const caveat = twoTailedFamily
    ? "Assumes two-tailed, unadjusted parametric test; verify one-tailed tests, multiplicity corrections (Bonferroni/FDR), or exact/continuity-corrected variants."
    : "Assumes unadjusted parametric test; verify multiplicity corrections (Bonferroni/FDR) or exact/continuity-corrected variants.";

  let explanation: string;
  if (status === "consistent") {
    explanation = usedOneTailed
      ? `Reported p ${op} ${params.rawP} is consistent with one-tailed recomputed p = ${fmtP(finalComputedP)} (two-tailed p = ${fmtP(computedP)}; one-tailed context detected).`
      : `Reported p ${op} ${params.rawP} is consistent with recomputed ${tailLabel} p = ${fmtP(finalComputedP)}.`;
  } else if (status === "decision_inconsistent") {
    explanation = `Decision-boundary inconsistency at α=${alpha}: reported p ${op} ${params.rawP}, but recomputed ${tailLabel} p = ${fmtP(finalComputedP)} (rounding range ${fmtP(finalPMin)}–${fmtP(finalPMax)}). ${caveat}`;
  } else {
    explanation = `Reported p ${op} ${params.rawP} differs from recomputed ${tailLabel} p = ${fmtP(finalComputedP)} (rounding range ${fmtP(finalPMin)}–${fmtP(finalPMax)}). ${caveat}`;
  }

  const result: StatisticalCheckResult = {
    rawMatch: params.rawMatch.trim(),
    testType: params.testType,
    statistic: stat,
    df1: params.df1,
    df2: params.df2,
    reportedOperator: op,
    reportedP,
    computedP: Number(finalComputedP.toPrecision(5)),
    computedPRange: [Number(finalPMin.toPrecision(5)), Number(finalPMax.toPrecision(5))],
    status,
    explanation,
  };
  if (usedOneTailed) {
    result.oneTailedDetected = true;
  }
  return result;
}

/**
 * Scan scientific text for reported t, F, chi-square, r, and z test statistics
 * paired with p-values and recompute exact p-values deterministically.
 */
export function auditStatisticalReporting(
  text: string,
  options: { alpha?: number; oneTailed?: boolean } = {}
): StatisticalCheckResult[] {
  if (!text || text.length < 10) return [];
  const collected: Array<{ index: number; item: StatisticalCheckResult }> = [];
  const seen = new Set<string>();

  const signClass = `[-+−–‐]`;
  const signedStat = `${signClass}?(?:\\d+(?:\\.\\d+)?|\\.\\d+)`;
  const unsignedStat = `(?:\\d+(?:\\.\\d+)?|\\.\\d+)`;
  const dfNum = `(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?`;
  const dfInt = `(?:\\d{1,3}(?:,\\d{3})+|\\d+)`;

  const effectClause = `(?:[,;]\\s*(?:(?:Cohen'?s\\s+)?[dgbβφωV]|MSE|SE|SD|OR|HR|RR|η(?:_?p)?²|η(?:_?p)?\\^2|eta\\^2|R²|R\\^2|r²|r\\^2)\\s*=\\s*${signedStat}|[,;]\\s*\\d{2}%\\s*CI\\s*[\\[(][^\\])\\n]{1,40}[\\])])`;
  const pLead = `\\s*(?:(?:${effectClause}\\s*){0,2}[,;]|\\()`;
  const expPart = `(?:\\^\\s*(?:\\{\\s*${signClass}?\\d+\\s*\\}|${signClass}?\\d+)|[⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)`;
  const pSci = `(?:(?:\\d+(?:\\.\\d+)?|\\.\\d+)\\s*(?:[eE]\\s*${signClass}?\\d+|[×xX*·]\\s*10\\s*${expPart})|10\\s*${expPart})`;
  const pPlain = `(?:0?\\.\\d+|1(?:\\.0+)?|0)`;
  const pTailGuard = `(?!(?:\\d|\\.\\d|\\s*[eE]${signClass}?\\d|\\s*[×xX*·]\\s*10))`;
  const pPart = `${pLead}\\s*[pP]\\s*(<=|>=|[=<>≤≥])\\s*(${pSci}|${pPlain})${pTailGuard}`;

  const hasOneTailedContext = (index: number, length: number): boolean => {
    if (options.oneTailed) return true;
    const start = Math.max(0, index - 80);
    const end = Math.min(text.length, index + length + 60);
    return ONE_TAILED_CONTEXT_RE.test(text.slice(start, end));
  };

  const formatRawMatch = (matchText: string, index: number): string => {
    let raw = matchText.trim();
    const openParens = (raw.match(/\(/g) || []).length;
    const closeParens = (raw.match(/\)/g) || []).length;
    if (openParens > closeParens && text[index + matchText.length] === ")") {
      raw += ")";
    }
    return raw;
  };

  const pushUnique = (item: StatisticalCheckResult | null, index: number) => {
    if (!item) return;
    const key = `${index}:${item.rawMatch}`;
    if (seen.has(key)) return;
    seen.add(key);
    collected.push({ index, item });
  };

  // 1. t(df) = val, p ... (lowercase t only; avoids Wilcoxon T and Temperature T)
  const tRe = new RegExp(`\\bt\\s*\\(\\s*(${dfNum})\\s*\\)\\s*=\\s*(${signedStat})${pPart}`, "g");
  for (const m of text.matchAll(tRe)) {
    const idx = m.index ?? 0;
    const df = parseNumber(m[1]);
    pushUnique(
      evaluateStatConsistency({
        rawMatch: formatRawMatch(m[0], idx),
        testType: "t",
        rawStat: m[2],
        rawDf1: m[1],
        df1: df,
        rawOp: m[3],
        rawP: m[4],
        computeP: (v, d1) => pValueFromT(v, d1 ?? df),
        alpha: options.alpha,
        oneTailedContext: hasOneTailedContext(idx, m[0].length),
      }),
      idx
    );
  }

  // 2. F(df1, df2) = val, p ...
  const fRe = new RegExp(
    `\\bF\\s*\\(\\s*(${dfNum})\\s*,\\s*(${dfNum})\\s*\\)\\s*=\\s*(${unsignedStat})${pPart}`,
    "g"
  );
  for (const m of text.matchAll(fRe)) {
    const idx = m.index ?? 0;
    const df1 = parseNumber(m[1]);
    const df2 = parseNumber(m[2]);
    pushUnique(
      evaluateStatConsistency({
        rawMatch: formatRawMatch(m[0], idx),
        testType: "F",
        rawStat: m[3],
        rawDf1: m[1],
        rawDf2: m[2],
        df1,
        df2,
        rawOp: m[4],
        rawP: m[5],
        computeP: (v, d1, d2) => pValueFromF(v, d1 ?? df1, d2 ?? df2),
        alpha: options.alpha,
        oneTailedContext: hasOneTailedContext(idx, m[0].length),
      }),
      idx
    );
  }

  // 3. chi2(df[, N = ...]) = val, p ... (with identifier boundary + LaTeX \chi^2 support)
  const chiRe = new RegExp(
    `(?<![A-Za-z0-9_])(?:χ²|χ\\s*\\^\\s*(?:\\{2\\}|2)|\\\\chi\\s*\\^\\s*(?:\\{2\\}|2)|[Cc]hi2|[Cc]hi\\s*\\^\\s*(?:\\{2\\}|2)|[Cc]hi-squared?|[Xx]²|[Xx]\\s*\\^\\s*(?:\\{2\\}|2)|X2)\\s*\\(\\s*(${dfNum})(?:\\s*,\\s*[nN]\\s*=\\s*${dfInt})?\\s*\\)\\s*=\\s*(${unsignedStat})${pPart}`,
    "g"
  );
  for (const m of text.matchAll(chiRe)) {
    const idx = m.index ?? 0;
    const df = parseNumber(m[1]);
    pushUnique(
      evaluateStatConsistency({
        rawMatch: formatRawMatch(m[0], idx),
        testType: "chi2",
        rawStat: m[2],
        rawDf1: m[1],
        df1: df,
        rawOp: m[3],
        rawP: m[4],
        computeP: (v, d1) => pValueFromChi2(v, d1 ?? df),
        alpha: options.alpha,
      }),
      idx
    );
  }

  // 4. r(df) = val, p ... (lowercase r only; avoids multiple regression R and Recall R)
  const rRe = new RegExp(
    `\\br\\s*\\(\\s*(${dfInt})\\s*\\)\\s*=\\s*(${signClass}?(?:0?\\.\\d+|1(?:\\.0+)?|0))${pPart}`,
    "g"
  );
  for (const m of text.matchAll(rRe)) {
    const idx = m.index ?? 0;
    const df = parseNumber(m[1]);
    pushUnique(
      evaluateStatConsistency({
        rawMatch: formatRawMatch(m[0], idx),
        testType: "r",
        rawStat: m[2],
        rawDf1: m[1],
        df1: df,
        rawOp: m[3],
        rawP: m[4],
        computeP: (v, d1) => pValueFromR(v, d1 ?? df),
        alpha: options.alpha,
        oneTailedContext: hasOneTailedContext(idx, m[0].length),
      }),
      idx
    );
  }

  // 5. z = val, p ... (filtered against non-statistical coordinate/ML/physics prose)
  const zRe = new RegExp(`\\b[zZ]\\s*=\\s*(${signedStat})${pPart}`, "g");
  for (const m of text.matchAll(zRe)) {
    const idx = m.index ?? 0;
    const before = text.slice(Math.max(0, idx - 45), idx);
    const after = text.slice(idx + m[0].length, Math.min(text.length, idx + m[0].length + 35));
    if (NON_STAT_Z_BEFORE_RE.test(before) || NON_STAT_Z_AFTER_RE.test(after)) {
      continue;
    }
    pushUnique(
      evaluateStatConsistency({
        rawMatch: formatRawMatch(m[0], idx),
        testType: "z",
        rawStat: m[1],
        rawOp: m[2],
        rawP: m[3],
        computeP: (v) => pValueFromZ(v),
        alpha: options.alpha,
        oneTailedContext: hasOneTailedContext(idx, m[0].length),
      }),
      idx
    );
  }

  collected.sort((a, b) => a.index - b.index);
  return collected.map((entry) => entry.item);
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

const MAX_GRIM_DECIMALS = 100;

function floorDivBigInt(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  return r !== 0n && (r < 0n) !== (b < 0n) ? q - 1n : q;
}

function absBigInt(v: bigint): bigint {
  return v < 0n ? -v : v;
}

function formatRationalBigInt(k: bigint, denom: bigint, decimals: number): string {
  const negative = k < 0n;
  const ak = negative ? -k : k;
  const scale = 10n ** BigInt(decimals);
  // Round half away from zero: floor((2*|k|*10^d + denom) / (2*denom))
  const scaled = (2n * ak * scale + denom) / (2n * denom);
  const intPart = scaled / scale;
  const fracPart = (scaled % scale).toString().padStart(decimals, "0");
  const prefix = negative && scaled !== 0n ? "-" : "";
  return `${prefix}${intPart.toString()}.${fracPart}`;
}

/**
 * Deterministic GRIM test (Brown & Heathers, 2017) using exact BigInt arithmetic.
 * Verifies whether a reported mean of integer-valued observations (e.g. Likert
 * scores, item counts) can mathematically arise from sample size N.
 *
 * Pass `reportedMean` as a string (e.g. `"3.50"`) or supply `options.decimals`
 * when passing a number so trailing zeros are preserved.
 */
export function checkGrim(
  reportedMean: string | number,
  sampleSize: number,
  items = 1,
  options?: { decimals?: number }
): GrimCheckResult {
  const invalidResult = (meanStr: string, decimals: number, explanation: string): GrimCheckResult => ({
    applicable: false,
    consistent: null,
    reportedMean: meanStr,
    decimals,
    sampleSize,
    items,
    explanation,
  });

  if (options?.decimals !== undefined) {
    if (!Number.isInteger(options.decimals) || options.decimals < 0 || options.decimals > MAX_GRIM_DECIMALS) {
      return invalidResult(
        String(reportedMean).trim(),
        0,
        `GRIM requires options.decimals to be an integer between 0 and ${MAX_GRIM_DECIMALS}.`
      );
    }
  }

  let meanStr: string;
  if (typeof reportedMean === "number") {
    if (!Number.isFinite(reportedMean)) {
      return invalidResult(String(reportedMean), 0, "GRIM requires a finite decimal mean.");
    }
    meanStr =
      options?.decimals !== undefined ? reportedMean.toFixed(options.decimals) : String(reportedMean);
  } else {
    meanStr = reportedMean.trim();
  }

  const normalized = normalizeMinus(meanStr);
  const decMatch = /^([+-])?(\d*)\.(\d+)$/.exec(normalized);

  if (
    !Number.isSafeInteger(sampleSize) ||
    sampleSize <= 0 ||
    !Number.isSafeInteger(items) ||
    items <= 0
  ) {
    const dec = decMatch ? decMatch[3].length : 0;
    return invalidResult(meanStr, dec, "GRIM requires a positive integer sample size and a decimal mean.");
  }

  if (!decMatch) {
    const hint =
      typeof reportedMean === "number" && options?.decimals === undefined
        ? ' Numeric inputs drop trailing zeros; pass a string (e.g. "3.50") or options.decimals.'
        : "";
    return invalidResult(
      meanStr,
      0,
      `GRIM requires a positive integer sample size and a decimal mean.${hint}`
    );
  }

  const sign = decMatch[1] === "-" ? -1n : 1n;
  const intDigits = decMatch[2] || "0";
  const fracDigits = decMatch[3];
  const decimals = fracDigits.length;

  if (decimals > MAX_GRIM_DECIMALS) {
    return invalidResult(
      meanStr,
      decimals,
      `GRIM supports up to ${MAX_GRIM_DECIMALS} decimal places (received ${decimals}).`
    );
  }

  const denom = BigInt(sampleSize) * BigInt(items);
  const factor = 10n ** BigInt(decimals);
  if (denom >= factor) {
    return invalidResult(
      meanStr,
      decimals,
      `GRIM is not informative when N*items (${denom.toString()}) >= 10^${decimals} (${factor.toString()}).`
    );
  }

  const targetScaled = sign * BigInt(intDigits + fracDigits);
  const numerator = targetScaled * denom;
  const rem = numerator % factor;
  const floorK = floorDivBigInt(numerator, factor);
  const ceilK = rem === 0n ? floorK : floorK + 1n;

  // Exact rational check accepting both round-half-up and round-half-to-even:
  // |k/denom - targetScaled/factor| <= 1/(2*factor)  <=>  |2*k*factor - 2*targetScaled*denom| <= denom
  const matches = (k: bigint): boolean =>
    absBigInt(2n * k * factor - 2n * targetScaled * denom) <= denom;

  const consistent = matches(floorK) || matches(ceilK);

  if (consistent) {
    return {
      applicable: true,
      consistent: true,
      reportedMean: meanStr,
      decimals,
      sampleSize,
      items,
      explanation: `Mean ${meanStr} is mathematically reachable for integer data with N=${sampleSize}${items > 1 ? ` (${items} items)` : ""}.`,
    };
  }

  const lowMean = formatRationalBigInt(floorK, denom, decimals);
  const highMean = formatRationalBigInt(ceilK, denom, decimals);

  return {
    applicable: true,
    consistent: false,
    reportedMean: meanStr,
    decimals,
    sampleSize,
    items,
    nearestValidMeans: [lowMean, highMean],
    explanation: `GRIM inconsistency: mean ${meanStr} cannot be produced by integer data with N=${sampleSize}${items > 1 ? ` (${items} items)` : ""} (nearest reachable means are ${lowMean} and ${highMean}). Verify whether data were non-integer, weighted, or had missing values.`,
  };
}
