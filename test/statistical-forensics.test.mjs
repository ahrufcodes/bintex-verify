import test from "node:test";
import assert from "node:assert/strict";
import {
  pValueFromZ,
  pValueFromT,
  pValueFromF,
  pValueFromChi2,
  pValueFromR,
  auditStatisticalReporting,
  checkGrim,
} from "../dist/statistical-forensics.js";

test("exact distribution p-values match standard textbook critical values", () => {
  assert.ok(Math.abs(pValueFromZ(0) - 1) < 1e-10);
  assert.ok(Math.abs(pValueFromZ(1.95996398454) - 0.05) < 1e-6);
  assert.ok(Math.abs(pValueFromZ(2.5758293) - 0.01) < 1e-6);
  assert.ok(Math.abs(pValueFromZ(-1.96) - pValueFromZ(1.96)) < 1e-12);

  assert.ok(Math.abs(pValueFromT(0, 20) - 1) < 1e-10);
  assert.ok(Math.abs(pValueFromT(2.085963, 20) - 0.05) < 1e-5);
  assert.ok(Math.abs(pValueFromT(2.84534, 20) - 0.01) < 1e-5);

  assert.ok(Math.abs(pValueFromF(0, 2, 27) - 1) < 1e-10);
  assert.ok(Math.abs(pValueFromF(3.354131, 2, 27) - 0.05) < 1e-5);
  assert.ok(Math.abs(pValueFromF(5.488118, 2, 27) - 0.01) < 1e-5);

  assert.ok(Math.abs(pValueFromChi2(0, 1) - 1) < 1e-10);
  assert.ok(Math.abs(pValueFromChi2(3.841459, 1) - 0.05) < 1e-5);
  assert.ok(Math.abs(pValueFromChi2(5.991465, 2) - 0.05) < 1e-5);
  assert.ok(Math.abs(pValueFromChi2(13.2767, 4) - 0.01) < 1e-5);

  assert.ok(Math.abs(pValueFromR(0.361007, 28) - 0.05) < 1e-5);
  assert.equal(pValueFromR(1, 28), 0);
  assert.ok(Number.isNaN(pValueFromR(1.2, 28)));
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
});

test("checkGrim validates integer granularity and applicability limits accurately", () => {
  const bad = checkGrim("3.45", 12);
  assert.equal(bad.applicable, true);
  assert.equal(bad.consistent, false);
  assert.deepEqual(bad.nearestValidMeans, ["3.42", "3.50"]);

  const okExact = checkGrim("3.50", 12);
  assert.equal(okExact.applicable, true);
  assert.equal(okExact.consistent, true);

  const okRounded = checkGrim("3.42", 12);
  assert.equal(okRounded.applicable, true);
  assert.equal(okRounded.consistent, true);

  const tooLargeN = checkGrim("3.45", 120);
  assert.equal(tooLargeN.applicable, false);
  assert.equal(tooLargeN.consistent, null);

  const multiItemInapplicable = checkGrim("3.45", 20, 5);
  assert.equal(multiItemInapplicable.applicable, false);

  const threeDecimalsValid = checkGrim("3.450", 120);
  assert.equal(threeDecimalsValid.applicable, true);
  assert.equal(threeDecimalsValid.consistent, true);

  const threeDecimalsInvalid = checkGrim("3.452", 120);
  assert.equal(threeDecimalsInvalid.applicable, true);
  assert.equal(threeDecimalsInvalid.consistent, false);
});
