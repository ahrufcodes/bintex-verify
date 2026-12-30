import test from "node:test";
import assert from "node:assert/strict";
import {
  regularizedIncompleteBeta,
  regularizedUpperGamma,
  pValueFromZ,
  pValueFromT,
  pValueFromF,
  pValueFromChi2,
  pValueFromR,
  auditStatisticalReporting,
  checkGrim,
} from "../dist/statistical-forensics.js";

test("exact distribution p-values match standard textbook critical values", () => {
  assert.ok(Math.abs(pValueFromZ(0) - 1) < 1e-14);
  assert.ok(Math.abs(pValueFromZ(1.959963984540054) - 0.05) < 1e-12);
  assert.ok(Math.abs(pValueFromZ(2.5758293035489004) - 0.01) < 1e-12);
  assert.ok(Math.abs(pValueFromZ(-1.96) - pValueFromZ(1.96)) < 1e-14);

  assert.ok(Math.abs(pValueFromT(0, 20) - 1) < 1e-14);
  assert.ok(Math.abs(pValueFromT(2.0859634472658364, 20) - 0.05) < 1e-12);
  assert.ok(Math.abs(pValueFromT(2.845339709776814, 20) - 0.01) < 1e-12);

  assert.ok(Math.abs(pValueFromF(0, 2, 27) - 1) < 1e-14);
  assert.ok(Math.abs(pValueFromF(3.354131, 2, 27) - 0.05) < 1e-5);
  assert.ok(Math.abs(pValueFromF(5.488118, 2, 27) - 0.01) < 1e-5);

  assert.ok(Math.abs(pValueFromChi2(0, 1) - 1) < 1e-14);
  assert.ok(Math.abs(pValueFromChi2(3.841458820694124, 1) - 0.05) < 1e-12);
  assert.ok(Math.abs(pValueFromChi2(5.991464547107979, 2) - 0.05) < 1e-12);
  assert.ok(Math.abs(pValueFromChi2(13.276704135987622, 4) - 0.01) < 1e-12);

  assert.ok(Math.abs(pValueFromR(0.361007, 28) - 0.05) < 1e-5);
  assert.equal(pValueFromR(0, 28), 1);
  assert.equal(pValueFromR(1, 28), 0);
  assert.equal(pValueFromR(-1, 28), 0);
  assert.ok(Number.isNaN(pValueFromR(1.2, 28)));
});

test("special functions satisfy analytical identities, extreme tails, large df, and near-zero precision", () => {
  // Cauchy identity: t(1) -> (2/pi) * atan(1 / |t|)
  for (const t of [0.5, 1, 12.706204736432095, 1e5, 1e10]) {
    const exact = (2 / Math.PI) * Math.atan(1 / t);
    const rel = Math.abs(pValueFromT(t, 1) - exact) / exact;
    assert.ok(rel < 1e-12, `Cauchy t(1)=${t} rel err ${rel}`);
  }

  // Exponential identity: chi2(2) = exp(-x/2) down to extreme tails
  for (const x of [1, 10, 100, 500, 1000, 1400]) {
    const exact = Math.exp(-x / 2);
    const rel = Math.abs(pValueFromChi2(x, 2) - exact) / exact;
    assert.ok(rel < 1e-12, `chi2(2)=${x} rel err ${rel}`);
  }

  // F(1, df) == t(df)^2 identity (including fractional df)
  for (const [t, df] of [
    [2.5, 12.34],
    [1.96, 10000],
    [5, 100000],
  ]) {
    const pF = pValueFromF(t * t, 1, df);
    const pT = pValueFromT(t, df);
    assert.ok(Math.abs(pF - pT) / pT < 1e-12);
  }

  // Extreme normal tails accurate to ~1e-12 (not 1e-7)
  assert.ok(Math.abs(pValueFromZ(10) - 1.523970604832105e-23) / 1.523970604832105e-23 < 1e-12);
  assert.ok(Math.abs(pValueFromZ(30) - 9.813427854296374e-198) / 9.813427854296374e-198 < 1e-12);

  // Large-df chi2 convergence & continuity across x = df + 2 (a + 1 branch boundary)
  assert.ok(Math.abs(pValueFromChi2(10000, 10000) - 0.49811936596618267) < 1e-11);
  assert.ok(Math.abs(pValueFromChi2(50000, 50000) - 0.4991589556391113) < 1e-11);
  assert.ok(Math.abs(pValueFromChi2(1000000, 1000000) - 0.4998119368033928) < 1e-10);
  const below = pValueFromChi2(1000001.99, 1000000);
  const above = pValueFromChi2(1000002.01, 1000000);
  assert.ok(below > above && below - above < 1e-4, `Discontinuity across a+1: ${below} vs ${above}`);

  // Huge equal-df F near F=1
  assert.ok(Math.abs(pValueFromF(1, 1000000, 1000000) - 0.5) < 1e-10);
  assert.ok(Math.abs(pValueFromF(1, 10000000, 10000000) - 0.5) < 1e-10);

  // Complement 1 - x cancellation fix near t = 0 / f = 0
  assert.ok(Math.abs(pValueFromT(1e-8, 20) - 0.9999999921202283) < 1e-14);
  assert.ok(Math.abs(pValueFromT(1e-4, 1e8) - 0.9999202115442521) < 1e-12);
  assert.ok(Math.abs(pValueFromF(1e-12, 1, 1e5) - 0.9999992021174339) < 1e-12);

  // Extreme r and overflow guard on huge df
  assert.ok(pValueFromR(0.9999, 28) > 0 && pValueFromR(0.9999, 28) < 1e-45);
  assert.equal(pValueFromR(0.9999, 1e305), 0);
});

test("exported distribution and special functions reject NaN, Infinity, and out-of-domain parameters", () => {
  assert.ok(Number.isNaN(pValueFromZ(NaN)));
  assert.ok(Number.isNaN(pValueFromZ(Infinity)));
  assert.ok(Number.isNaN(pValueFromZ(-Infinity)));

  assert.ok(Number.isNaN(pValueFromT(NaN, 10)));
  assert.ok(Number.isNaN(pValueFromT(2, NaN)));
  assert.ok(Number.isNaN(pValueFromT(2, 0)));
  assert.ok(Number.isNaN(pValueFromT(Infinity, 10)));

  assert.ok(Number.isNaN(pValueFromF(0, NaN, 10)));
  assert.ok(Number.isNaN(pValueFromF(0, 2, NaN)));
  assert.ok(Number.isNaN(pValueFromF(3, Infinity, 10)));
  assert.ok(Number.isNaN(pValueFromF(3, 2, Infinity)));
  assert.ok(Number.isNaN(pValueFromF(-1, 2, 10)));

  assert.ok(Number.isNaN(pValueFromChi2(0, NaN)));
  assert.ok(Number.isNaN(pValueFromChi2(0, Infinity)));
  assert.ok(Number.isNaN(pValueFromChi2(-1, 2)));
  assert.ok(Number.isNaN(pValueFromChi2(5, 0)));

  assert.ok(Number.isNaN(pValueFromR(0.5, Infinity)));
  assert.ok(Number.isNaN(pValueFromR(NaN, 10)));

  assert.ok(Number.isNaN(regularizedIncompleteBeta(0.5, 0, 1)));
  assert.ok(Number.isNaN(regularizedIncompleteBeta(-0.5, -1, NaN)));
  assert.ok(Number.isNaN(regularizedIncompleteBeta(NaN, 1, 1)));

  assert.ok(Number.isNaN(regularizedUpperGamma(-1, 0)));
  assert.ok(Number.isNaN(regularizedUpperGamma(NaN, 0)));
  assert.ok(Number.isNaN(regularizedUpperGamma(0, NaN)));
  assert.equal(regularizedUpperGamma(1, Infinity), 0);
});

test("auditStatisticalReporting respects decimal rounding intervals to prevent false positives", () => {
  const cleanText = `
    Participants differed modestly, t(20) = 2.09, p = .049.
    Omnibus ANOVA was borderline, F(2, 27) = 3.35, p = .050.
    The contingency check yielded χ²(1, N = 100) = 3.84, p = .05.
    Correlation was r(28) = .36, p = .051, and z = 1.96, p = .05.
    Large effect t(100) = 6.50, p < .001.
  `;
  const checks = auditStatisticalReporting(cleanText);
  assert.equal(checks.length, 6);
  for (const c of checks) {
    assert.equal(c.status, "consistent", `Expected consistent for "${c.rawMatch}", got: ${c.explanation}`);
  }
});

test("auditStatisticalReporting separates decision_inconsistent from same-side inconsistent", () => {
  const flawedText = `
    Study 1 claimed significance with t(42) = 1.15, p = .012.
    Study 2 also failed the threshold: F(1, 30) = 1.02, p < .05.
    Study 3 misreported a significant effect as non-significant: t(40) = 3.10, p > .05.
    Study 4 was significant either way but reported the wrong magnitude: t(40) = 2.40, p = .001.
  `;
  const checks = auditStatisticalReporting(flawedText);
  assert.equal(checks.length, 4);

  const byMatch = (needle) => checks.find((c) => c.rawMatch.includes(needle));
  assert.equal(byMatch("1.15")?.status, "decision_inconsistent");
  assert.equal(byMatch("1.02")?.status, "decision_inconsistent");
  assert.equal(byMatch("3.10")?.status, "decision_inconsistent");
  assert.equal(byMatch("2.40")?.status, "inconsistent");

  // Neutral, non-accusatory wording with two-tailed/unadjusted caveat
  assert.ok(byMatch("1.15")?.explanation.includes("Decision-boundary inconsistency"));
  assert.ok(!byMatch("1.15")?.explanation.includes("Gross"));
  assert.ok(byMatch("1.15")?.explanation.includes("Assumes two-tailed, unadjusted"));
});

test("auditStatisticalReporting handles scientific notation, Unicode dashes, APA/medical/LaTeX formats, and fractional df", () => {
  const sciValid = [
    "t(100) = 4.66, p = 1.0e-5.",
    "t(100) = 4.00, p = 1.2e-4.",
    "t(100) = 4.45, p = 2.3 × 10^-5.",
    "t(100) = 4.45, p = 2.3 × 10⁻⁵.",
    "t(100) = 4.45, p = 2.3 x 10^{-5}.",
    "t(100) = 4.10, p = 0.8e-4.",
    "t(100) = 5.00, p < 1e-4.",
    "t(100) = 5.00, p < 10^-5.",
  ];
  for (const s of sciValid) {
    const res = auditStatisticalReporting(s);
    assert.equal(res.length, 1, `Expected 1 match for: ${s}`);
    assert.equal(res[0].status, "consistent", `Expected consistent for: ${s} (${res[0].explanation})`);
  }

  // Scientific notation fabrication must not truncate to p < 1.0
  const sciFraud = auditStatisticalReporting("t(100) = 0.50, p < 1.0e-5");
  assert.equal(sciFraud.length, 1);
  assert.equal(sciFraud[0].reportedP, 1e-5);
  assert.equal(sciFraud[0].status, "decision_inconsistent");

  // Unicode dashes, omitted leading zero, uppercase P, LaTeX chi^2, thousands commas, effect sizes, parens, fractional df, large df
  const realWorldValid = [
    "t(20) = −2.09, p = .049",
    "t(20) = –2.09, p = .049",
    "t(20) = ‐2.09, p = .049",
    "t(20) = -.50, p = .62",
    "t(20) = −.50, p = .62",
    "r(28) = –.36, p = .051",
    "r(28) = 0, p = 1.00",
    "r(28) = 1, p < .001",
    "z = –1.96, P = .05",
    "Z = 2.58, P = .01",
    "F(2, 27) = 3.35, P = .050",
    "F(2, 27) = .45, p = .64",
    "F(1,200) = 3.89, p = .050",
    "F(1, 1,200) = 3.85, p = .050",
    "t(1,200) = 1.96, p = .05",
    "\\chi^2(1) = 3.84, p = .05",
    "\\chi^{2}(1) = 3.84, p = .05",
    "χ^2(1) = 3.84, p = .05",
    "χ²(1, N = 1,200) = 3.84, p = .05",
    "χ²(20000) = 20000.0, p = .50",
    "t(20) = 2.09, d = 0.65, p = .049",
    "t(20) = 2.09, 95% CI [0.01, 1.23], p = .049",
    "t(20) = 2.09 (p = .049)",
    "t(1.2) = 5.00, p = .094",
    "F(1.2, 12.0) = 4.50, p = .049",
    "t(20) = 0.00, p = 1.",
    "t(100) = 6.50, p = 0",
  ];
  for (const s of realWorldValid) {
    const res = auditStatisticalReporting(s);
    assert.equal(res.length, 1, `Expected 1 match for: ${s}`);
    assert.equal(res[0].status, "consistent", `Expected consistent for: ${s} (${res[0].explanation})`);
  }
});

test("auditStatisticalReporting avoids non-stat false positives, detects one-tailed context, and enforces strict bounds", () => {
  // Non-stat prose & wrong-distribution uppercase symbols must not match
  const nonStatStrings = [
    "We train a VAE with latent dimension z = 64, p = 0.1 dropout.",
    "At redshift z = 0.5, p = 0.25 of galaxies show emission.",
    "Coordinates (x = 1, y = 2, z = 3, p = 0.5) define the plane.",
    "Initial temperature T(1) = 300, p = 1.00 atm.",
    "Wilcoxon signed-rank test gave T(20) = 15, p = .03.",
    "Multiple regression yielded R(20) = .50, p = .08.",
    "Recall R(5) = .85, p = .50 threshold.",
    "Setting max2(1) = 3.84, p = .50 gave best accuracy.",
    "The index2(2) = 1.50, p = .01 parameter.",
    "Malformed double dot t(20) = .50.1, p = .62.",
    "Malformed operators t(40) = 2.09, p == .043 and t(40) = 2.09, p ≤= .05.",
  ];
  for (const s of nonStatStrings) {
    const res = auditStatisticalReporting(s);
    assert.equal(res.length, 0, `Expected 0 matches for non-stat string: ${s}, got: ${JSON.stringify(res)}`);
  }

  // One-tailed context prevents false decision_inconsistent
  const oneTailedOk = auditStatisticalReporting("A one-tailed t-test was significant, t(20) = 1.75, p = .048 (one-tailed).");
  assert.equal(oneTailedOk.length, 1);
  assert.equal(oneTailedOk[0].status, "consistent");
  assert.equal(oneTailedOk[0].oneTailedDetected, true);

  const oneTailedBad = auditStatisticalReporting("A one-tailed test gave t(20) = 0.50, p = .048 (one-tailed).");
  assert.equal(oneTailedBad.length, 1);
  assert.equal(oneTailedBad[0].status, "decision_inconsistent");

  // Impossible inequalities & tight rounding bounds
  assert.equal(auditStatisticalReporting("t(100) = 10.00, p < .000")[0]?.status, "inconsistent");
  assert.equal(auditStatisticalReporting("t(20) = 0.00, p > 1.00")[0]?.status, "inconsistent");
  assert.equal(auditStatisticalReporting("t(100) = 6.80, p < .0000000001")[0]?.status, "inconsistent");
  assert.equal(auditStatisticalReporting("t(40) = 2.07, p = .1")[0]?.status, "decision_inconsistent");
  assert.equal(auditStatisticalReporting("t(40) = 2.065, p = .04")[0]?.status, "inconsistent");
  assert.equal(auditStatisticalReporting("t(20) = 1.00, p = 0")[0]?.status, "decision_inconsistent");
  assert.equal(auditStatisticalReporting("t(20) = 2.50, p = 1")[0]?.status, "decision_inconsistent");

  // Linear-time ReDoS check on adversarial whitespace
  const t0 = performance.now();
  assert.equal(auditStatisticalReporting(`t(20) = 1.5${" ".repeat(50000)}x`).length, 0);
  assert.equal(auditStatisticalReporting(`t(20) = 1.5, p = 2 × 10^${" ".repeat(50000)}x`).length, 0);
  assert.ok(performance.now() - t0 < 500, "Regex matching must remain linear on adversarial whitespace");
});

test("checkGrim validates integer granularity, exact BigInt arithmetic, negative/boundary cases, and strict inputs", () => {
  const bad = checkGrim("3.45", 12);
  assert.equal(bad.applicable, true);
  assert.equal(bad.consistent, false);
  assert.deepEqual(bad.nearestValidMeans, ["3.42", "3.50"]);

  // Exact reachable means do not emit duplicate nearestValidMeans
  const okExact = checkGrim("3.50", 12);
  assert.equal(okExact.applicable, true);
  assert.equal(okExact.consistent, true);
  assert.equal(okExact.nearestValidMeans, undefined);

  const okZero = checkGrim("0.00", 12);
  assert.equal(okZero.applicable, true);
  assert.equal(okZero.consistent, true);
  assert.equal(okZero.nearestValidMeans, undefined);

  const okRounded = checkGrim("3.42", 12);
  assert.equal(okRounded.applicable, true);
  assert.equal(okRounded.consistent, true);

  // Negative means & Unicode dashes
  const negBad = checkGrim("-3.45", 12);
  assert.equal(negBad.applicable, true);
  assert.equal(negBad.consistent, false);
  assert.deepEqual(negBad.nearestValidMeans, ["-3.50", "-3.42"]);

  const endashBad = checkGrim("–3.45", 12);
  assert.equal(endashBad.applicable, true);
  assert.equal(endashBad.consistent, false);
  assert.deepEqual(endashBad.nearestValidMeans, ["-3.50", "-3.42"]);

  // Round-half-up and round-half-to-even boundaries (1/8 = 0.125, 1/40 = 0.025)
  assert.equal(checkGrim("0.12", 8).consistent, true);
  assert.equal(checkGrim("0.13", 8).consistent, true);
  assert.equal(checkGrim("0.02", 40).consistent, true);
  assert.equal(checkGrim("0.03", 40).consistent, true);
  assert.equal(checkGrim("0.50", 99).consistent, false);
  assert.equal(checkGrim("0.50", 100).applicable, false);

  // N = 1 and multi-item scales
  assert.equal(checkGrim("3.50", 1).consistent, false);
  assert.deepEqual(checkGrim("3.50", 1).nearestValidMeans, ["3.00", "4.00"]);
  assert.equal(checkGrim("3.00", 1).consistent, true);
  assert.equal(checkGrim("3.45", 10, 3).consistent, false);
  assert.deepEqual(checkGrim("3.45", 10, 3).nearestValidMeans, ["3.43", "3.47"]);
  assert.equal(checkGrim("3.45", 20, 5).applicable, false);

  // Numeric inputs with explicit options.decimals preserve trailing zeros
  assert.equal(checkGrim(3.40, 8, 1, { decimals: 2 }).consistent, false);
  assert.deepEqual(checkGrim(3.40, 8, 1, { decimals: 2 }).nearestValidMeans, ["3.38", "3.50"]);
  assert.equal(checkGrim(3.50, 12, 1, { decimals: 2 }).consistent, true);

  // Three decimals and applicability limits
  assert.equal(checkGrim("3.45", 120).applicable, false);
  assert.equal(checkGrim("3.450", 120).consistent, true);
  assert.equal(checkGrim("3.452", 120).consistent, false);

  // Exact BigInt precision beyond 1e-9 float tolerance and MAX_SAFE_INTEGER
  const tightEdge = checkGrim("0.0000000005", 1818181818);
  assert.equal(tightEdge.applicable, true);
  assert.equal(tightEdge.consistent, false);
  assert.deepEqual(tightEdge.nearestValidMeans, ["0.0000000000", "0.0000000006"]);
  assert.equal(checkGrim("900719925474099.45", 12).consistent, false);

  // Malformed strings and >100 decimals fail gracefully without throwing
  for (const badStr of ["3.45abc", "3.45%", "1.2e-2", "3.45.6", "3.", "", `0.${"0".repeat(101)}`]) {
    const r = checkGrim(badStr, 12);
    assert.equal(r.applicable, false, `Expected inapplicable for "${badStr.slice(0, 20)}"`);
    assert.equal(r.consistent, null);
  }
});
