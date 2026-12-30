/**
 * Deterministic Claim-Evidence Provenance & Relationship Validation
 *
 * Enforces inspectable, contiguous verbatim source passages, exact ordered
 * claim assertion spans, and explicit five-dimension scope checks
 * (subject, authority, time, population, conditions).
 *
 * Validation is strictly monotonic: an invalid proof can only downgrade a
 * model verdict to NOT_ENOUGH_EVIDENCE; it can never upgrade a judgment.
 */

import type {
  ClaimEvidenceMatch,
  ClaimVerdict,
  EvidenceMatchCheck,
  EvidenceMatchDimension,
} from "./types.js";

const MAX_PROOF_PASSAGES = 32;
const DIMENSIONS: EvidenceMatchDimension[] = [
  "subject",
  "authority",
  "time",
  "population",
  "conditions",
];
const STATUSES = new Set(["matched", "mismatched", "unknown", "not_applicable"]);
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
const OMISSION_MARKER = /\[\s*(?:\.{3}|…)(?:\s+source text omitted\s+(?:\.{3}|…))?\s*\]/g;
const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const scope = (value: unknown) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 500
    ? value.trim()
    : null;

const assertionText = (text: string) =>
  normalize(
    text
      .replace(/\\([\\`*_[\]<>|#])/g, "$1")
      .replace(/([.!?]["')\]]?)\s*;/g, "$1")
      .replace(/\[\d+(?:\s*,\s*\d+)*\]/g, "")
      .replace(/\*\*|`/g, "")
  )
    .replace(/[.!?。！？।؟]+$/, "")
    .trim();

const compactAssertion = (text: string) => assertionText(text).replace(/\s+/g, "");
export const sameAssertionText = (a: string, b: string) =>
  compactAssertion(a) === compactAssertion(b);

export function claimAssertionSpans(raw: unknown, claim: string): string[] | undefined {
  if (
    !Array.isArray(raw) ||
    raw.length < 1 ||
    raw.length > 12 ||
    raw.some((text) => typeof text !== "string" || !text.trim() || text.length > claim.length)
  ) {
    return undefined;
  }
  return compactAssertion(raw.join(" ")) === compactAssertion(claim)
    ? raw.map((text) => text.trim())
    : undefined;
}

function counterquoteOnlyStatesUncertainty(quote: string, claim: string): boolean {
  if (
    /\b(?:confirm(?:ed|s)?|resolv(?:ed|es)|reconcil(?:ed|es)|establish(?:ed|es)|pro(?:ven|ved)|know(?:n|s)?|certain|authoritative|unanimous(?:ly)?|agree(?:d|s|ment)?|report(?:ed|s)?|record(?:ed|s)?)\b/i.test(
      claim
    )
  ) {
    return false;
  }
  const clauses = normalize(quote)
    .split(/[.;!?]+|\s+(?:and|but)\s+/i)
    .map((s) => s.trim().replace(/,$/, ""))
    .filter(Boolean);
  return (
    clauses.length > 0 &&
    clauses.every(
      (clause) =>
        /^(?:the\s+)?[\w\s,'’()-]{1,100}\s+(?:is|are|was|were|remains?|remained)\s+(?:still\s+)?(?:unknown|unresolved|uncertain|unconfirmed|undetermined|in dispute)$/i.test(
          clause
        ) ||
        /^(?:the\s+)?[\w\s,'’()-]{1,100}\s+(?:has|have|had)\s+not\s+been\s+(?:resolved|reconciled|confirmed|established|determined)$/i.test(
          clause
        ) ||
        /^neither\s+(?:record|report|observation|measurement|estimate|source)\s+is\s+authoritative$/i.test(
          clause
        )
    )
  );
}

function counterquoteOnlyLimitsEvidenceText(
  quote: string,
  claimText: string,
  claimType?: "source_description" | "world_fact"
): boolean {
  if (counterquoteOnlyStatesUncertainty(quote, claimText)) return true;
  const missingObservation =
    /\b(?:not|never)\s+(?:\w+\s+){0,2}(?:measured|measure|collected|collect|tracked|track|reported|report|tested|test|inspected|inspect)\b/i.test(
      quote
    ) ||
    /\bno\s+(?:[\w-]+\s+){0,6}(?:data|outcomes?|measurements?)\s+(?:\w+\s+){0,3}(?:collected|measured|recorded|reported|tracked)\b/i.test(
      quote
    );
  const assertsMeasurement =
    /\b(?:measured|collected|recorded|reported|tracked|tested|inspected)\b/i.test(claimText) &&
    !/\b(?:not|never|no)\b/i.test(claimText);
  if (missingObservation && !assertsMeasurement) return true;
  return (
    claimType === "world_fact" &&
    /\b(?:simulat(?:e|ed|es|ion|ing)|illustrative|hypothetical)\b/i.test(quote) &&
    !/\b(?:simulat(?:e|ed|es|ion|ing)|illustrative|hypothetical)\b/i.test(claimText)
  );
}

function counterquoteOnlyLimitsEvidence(
  a: NonNullable<ClaimEvidenceMatch["assertions"]>[number]
): boolean {
  return counterquoteOnlyLimitsEvidenceText(a.counterQuote?.quote || "", a.text, a.claimType);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isMeaningfulRestrictionQuote(quote: string): boolean {
  const norm = assertionText(quote);
  if (norm.length < 4) return false;
  if (norm.length >= 8) return true;
  const words = norm.split(/\s+/).filter(Boolean);
  return words.length >= 2 || /\d/.test(norm);
}

function containsNormalizedRestriction(haystack: string, needle: string): boolean {
  const normHaystack = assertionText(haystack).toLowerCase();
  const normNeedle = assertionText(needle).toLowerCase();
  if (!normHaystack || !normNeedle) return false;
  const startsWord = /^[a-z0-9]/.test(normNeedle);
  const endsWord = /[a-z0-9]$/.test(normNeedle);
  const pattern = `${startsWord ? "(?<![a-z0-9])" : ""}${escapeRegExp(normNeedle)}${
    endsWord ? "(?![a-z0-9])" : ""
  }`;
  return new RegExp(pattern, "i").test(normHaystack);
}

/** Number contiguous source spans before review so models select by ID instead of retyping text. */
export function sourcePassages(
  number: number,
  excerpt: string
): Array<{ id: string; quote: string }> {
  const text = normalize(excerpt);
  const passages: Array<{ id: string; quote: string }> = [];
  const segments: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const marker of text.matchAll(OMISSION_MARKER)) {
    segments.push({ start: cursor, end: marker.index });
    cursor = marker.index + marker[0].length;
  }
  segments.push({ start: cursor, end: text.length });
  for (const segment of segments) {
    const base = segment.start;
    const limit = segment.end;
    for (let start = base; start < limit; ) {
      let end = Math.min(limit, start + 1000);
      if (end < limit) {
        const boundary = text.lastIndexOf(" ", end);
        if (boundary > start + 500) end = boundary;
      }
      const quote = text.slice(start, end).trim();
      if (quote.length >= 20) {
        passages.push({ id: `${number}:${start}`, quote });
      }
      if (end === limit) break;
      const boundary = text.indexOf(" ", end - 180);
      start = boundary >= 0 && boundary < end ? boundary + 1 : end;
    }
  }
  return passages;
}

export interface EvidenceSourceInput {
  number: number;
  excerpt: string;
  titleOnly?: boolean;
  passages?: Array<{ id: string; quote: string }>;
}

/**
 * Enforce an inspectable evidence match before accepting a material verdict.
 * Validates provenance and explicit scope checks; can only downgrade.
 */
export function validateEvidenceMatch(
  raw: unknown,
  verdict: ClaimVerdict,
  sources: EvidenceSourceInput[],
  claim?: string,
  expectedAssertions?: string[]
): {
  verdict: ClaimVerdict;
  evidenceMatch?: ClaimEvidenceMatch;
  failure?: string;
} {
  const fail = (failure: string) => ({ verdict: "NOT_ENOUGH_EVIDENCE" as const, failure });
  const input = object(raw);
  const checksInput = object(input?.checks);
  if (!checksInput || !Array.isArray(input?.passages)) {
    return fail("The review did not supply source passages and applicability checks.");
  }
  const checks = {} as ClaimEvidenceMatch["checks"];
  for (const dimension of DIMENSIONS) {
    const check = object(checksInput[dimension]);
    const claimScope =
      scope(check?.claimScope) ||
      (check?.status === "not_applicable" ? "Not applicable" : null);
    const sourceScope =
      scope(check?.sourceScope) ||
      (check?.status === "not_applicable" ? "Not applicable" : null);
    if (!check || !STATUSES.has(String(check.status)) || !claimScope || !sourceScope) {
      return fail(`The ${dimension} comparison was missing or malformed.`);
    }
    if (
      (dimension === "subject" || dimension === "authority") &&
      check.status === "not_applicable"
    ) {
      return fail(`The ${dimension} comparison cannot be skipped.`);
    }
    checks[dimension] = {
      status: check.status as EvidenceMatchCheck["status"],
      claimScope,
      sourceScope,
    };
  }
  if (input.passages.length > MAX_PROOF_PASSAGES) {
    return fail("The review supplied too many evidence passages.");
  }
  const passages: ClaimEvidenceMatch["passages"] = [];
  for (const value of input.passages) {
    const passage = object(value);
    if (!passage || !Number.isInteger(passage.citationNumber)) {
      return fail("An evidence passage had no valid citation or text.");
    }
    const source = sources.find(
      (item) => item.number === passage.citationNumber && !item.titleOnly
    );
    const selected =
      typeof passage.passageId === "string"
        ? source?.passages?.find((p) => p.id === passage.passageId)?.quote
        : passage.quote;
    if (typeof selected !== "string") {
      return fail("The selected evidence passage does not belong to this claim's cited source.");
    }
    const quote = normalize(selected);
    if (
      !source ||
      quote.length < 20 ||
      quote.length > 1200 ||
      !normalize(source.excerpt)
        .split(OMISSION_MARKER)
        .some((segment) => segment.includes(quote))
    ) {
      return fail("An evidence passage could not be located intact in this claim's cited source.");
    }
    if (
      !passages.some(
        (item) => item.citationNumber === passage.citationNumber && item.quote === quote
      )
    ) {
      passages.push({ citationNumber: passage.citationNumber as number, quote });
    }
  }
  const evidenceMatch: ClaimEvidenceMatch = { version: 1, checks, passages };

  if (claim !== undefined) {
    if (
      !Array.isArray(input.assertions) ||
      input.assertions.length < 1 ||
      input.assertions.length > 12
    ) {
      return fail("The review did not supply a bounded assertion-by-assertion proof.");
    }
    const assertions: NonNullable<ClaimEvidenceMatch["assertions"]> = [];
    for (const rawAssertion of input.assertions) {
      const a = object(rawAssertion);
      if (
        !a ||
        typeof a.text !== "string" ||
        !a.text.trim() ||
        a.text.length > claim.length ||
        !["entailed", "contradicted", "unknown"].includes(String(a.relation)) ||
        !["source_description", "world_fact"].includes(String(a.claimType)) ||
        ![
          "statement",
          "measurement",
          "calculation",
          "example",
          "unmeasured",
          "unreported",
        ].includes(String(a.basis)) ||
        !scope(a.explanation)
      ) {
        return fail("An assertion assessment was missing or malformed.");
      }
      const located = validateEvidenceMatch(
        { checks: checksInput, passages: a.passages },
        "NOT_ENOUGH_EVIDENCE",
        sources
      );
      if (!located.evidenceMatch) {
        return fail(located.failure || "An assertion selected invalid evidence.");
      }
      if (a.relation !== "unknown" && !located.evidenceMatch.passages.length) {
        return fail("A decisive assertion has no inspectable evidence.");
      }
      for (const p of located.evidenceMatch.passages) {
        if (
          !passages.some(
            (selected) => selected.citationNumber === p.citationNumber && selected.quote === p.quote
          )
        ) {
          passages.push(p);
        }
      }
      if (passages.length > MAX_PROOF_PASSAGES) {
        return fail("The review supplied too many evidence passages.");
      }
      const assertion: NonNullable<ClaimEvidenceMatch["assertions"]>[number] = {
        text: a.text.trim(),
        relation: a.relation as "entailed" | "contradicted" | "unknown",
        claimType: a.claimType as "source_description" | "world_fact",
        basis: a.basis as NonNullable<ClaimEvidenceMatch["assertions"]>[number]["basis"],
        explanation: scope(a.explanation)!,
        passages: located.evidenceMatch.passages,
      };
      if (a.relation === "contradicted") {
        const counter = object(a.counterQuote);
        const quote = typeof counter?.quote === "string" ? normalize(counter.quote) : "";
        if (
          !counter ||
          quote.length < 12 ||
          quote.length > 400 ||
          !assertion.passages.some(
            (p) => p.citationNumber === counter.citationNumber && p.quote.includes(quote)
          )
        ) {
          return fail(
            "A contradiction requires an exact counterquote from that assertion's selected evidence."
          );
        }
        assertion.counterQuote = {
          citationNumber: counter.citationNumber as number,
          quote,
        };
      }
      assertions.push(assertion);
    }
    if (
      !claimAssertionSpans(
        assertions.map((a) => a.text),
        claim
      ) ||
      (expectedAssertions &&
        (expectedAssertions.length !== assertions.length ||
          assertions.some((a, i) => !sameAssertionText(a.text, expectedAssertions[i]))))
    ) {
      return fail("The assertion spans do not cover the complete original claim in order.");
    }
    evidenceMatch.assertions = assertions;
    const decisive = (a: (typeof assertions)[number]) =>
      ((a.basis !== "unmeasured" && a.basis !== "unreported") ||
        (a.claimType === "source_description" && a.relation === "entailed")) &&
      !(a.basis === "example" && a.claimType === "world_fact");
    if (
      verdict === "SUPPORTED" &&
      assertions.some((a) => a.relation !== "entailed" || !decisive(a))
    ) {
      return {
        ...fail("Not every material assertion is established by applicable evidence."),
        evidenceMatch,
      };
    }
    if (
      verdict === "REFUTED" &&
      !assertions.some(
        (a) =>
          a.relation === "contradicted" &&
          decisive(a) &&
          !counterquoteOnlyLimitsEvidence(a)
      )
    ) {
      return {
        ...fail(
          "No material assertion has direct conflicting evidence; missing observations or unresolved values are not a refutation."
        ),
        evidenceMatch,
      };
    }
  }

  if (verdict === "NOT_ENOUGH_EVIDENCE") return { verdict, evidenceMatch };
  if (!passages.length) {
    return { ...fail("No inspectable source passage establishes this claim."), evidenceMatch };
  }
  const failed = DIMENSIONS.filter((dimension) => {
    const status = checks[dimension].status;
    return (
      status === "unknown" ||
      (status === "mismatched" && (verdict === "SUPPORTED" || dimension !== "conditions"))
    );
  });
  if (failed.length) {
    return {
      ...fail(`The evidence does not establish matching ${failed.join(", ")} for the claim.`),
      evidenceMatch,
    };
  }
  return { verdict, evidenceMatch };
}

/** Validate an independent whole-claim relationship review. Only downgrades are permitted. */
export function validateRelationshipReview(
  raw: unknown,
  claim: string,
  sources: EvidenceSourceInput[],
  paragraphContext = "",
  claimId?: string
): {
  checked: boolean;
  supported: boolean;
  refuted: boolean;
  reason: string;
  review?: NonNullable<ClaimEvidenceMatch["relationshipReview"]>;
} {
  const fail = (reason: string) => ({
    checked: false,
    supported: false,
    refuted: false,
    reason,
  });
  const input = object(raw);
  if (
    !input ||
    !Array.isArray(input.relationships) ||
    input.relationships.length < 1 ||
    input.relationships.length > 12 ||
    (input.claim !== undefined
      ? typeof input.claim !== "string" || normalize(input.claim) !== normalize(claim)
      : !claimId ||
        input.id !== claimId ||
        !input.relationships.every((link) => object(link)?.claimReference === claimId))
  ) {
    return fail("The independent relationship review did not cover this exact claim.");
  }
  const relationships: NonNullable<ClaimEvidenceMatch["relationshipReview"]>["relationships"] = [];
  const links = input.relationships.map((item) => {
    const link = object(item);
    if (!link || !("claimReference" in link)) return link;
    if (
      !claimId ||
      link.claimReference !== claimId ||
      (link.claimRelationship !== undefined && link.claimRelationship !== claim)
    ) {
      return null;
    }
    return { ...link, claimRelationship: claim };
  });
  if (
    links.some((link) => !link) ||
    !claimAssertionSpans([...new Set(links.map((link) => link?.claimRelationship))], claim)
  ) {
    return fail(
      "The relationship spans must cover the exact original claim without adding, removing or rewriting qualifications."
    );
  }
  const checks = Object.fromEntries(
    DIMENSIONS.map((key) => [
      key,
      {
        status: "matched",
        claimScope: "Passage provenance only",
        sourceScope: "Passage provenance only",
      },
    ])
  );
  for (const rawLink of links) {
    const link = object(rawLink);
    const explanation =
      typeof link?.sourceRelationship === "string" ? link.sourceRelationship.trim() : "";
    if (explanation.length > 2000) {
      return fail(
        `The sourceRelationship explanation is too long (${explanation.length} characters).`
      );
    }
    if (
      !link ||
      typeof link.claimRelationship !== "string" ||
      !link.claimRelationship.trim() ||
      link.claimRelationship.length > 1200 ||
      !explanation ||
      !["entailed", "contradicted", "unknown"].includes(String(link.relation))
    ) {
      return fail("A relationship assessment was missing or malformed.");
    }
    const located = validateEvidenceMatch(
      { checks, passages: link.passages },
      "NOT_ENOUGH_EVIDENCE",
      sources
    );
    if (
      !located.evidenceMatch ||
      (link.relation !== "unknown" && !located.evidenceMatch.passages.length)
    ) {
      return fail(located.failure || "A decisive relationship has no inspectable source passage.");
    }
    if (!Array.isArray(link.scopeRestrictions) || link.scopeRestrictions.length > 8) {
      return fail("The independent review did not assess source scope restrictions.");
    }
    const scopeRestrictions: Array<{
      sourceQuote: string;
      reportQuote: string | null;
      condition?: string;
    }> = [];
    for (const rawRestriction of link.scopeRestrictions) {
      const restriction = object(rawRestriction);
      let sourceQuote = scope(restriction?.sourceQuote);
      const condition = scope(restriction?.condition);
      if (restriction && "passageId" in restriction) {
        if (!condition) {
          return fail(
            "A selected scope passage must name its necessary condition separately from background details."
          );
        }
        const selected = validateEvidenceMatch(
          {
            checks,
            passages: [
              {
                citationNumber: restriction.citationNumber,
                passageId: restriction.passageId,
              },
            ],
          },
          "NOT_ENOUGH_EVIDENCE",
          sources
        );
        const passage = selected.evidenceMatch?.passages[0];
        if (
          !passage ||
          (restriction.sourceQuote !== undefined && restriction.sourceQuote !== passage.quote)
        ) {
          return fail(
            "A scope restriction selected an invalid source passage or tried to override its text."
          );
        }
        sourceQuote = passage.quote;
        if (
          !located.evidenceMatch.passages.some(
            (p) => p.citationNumber === passage.citationNumber && p.quote === passage.quote
          )
        ) {
          located.evidenceMatch.passages.push(passage);
          if (located.evidenceMatch.passages.length > MAX_PROOF_PASSAGES) {
            return fail(
              "The relationship supplied too many source passages including its scope restrictions."
            );
          }
        }
      }
      const reportQuote =
        restriction?.reportQuote === null ? null : scope(restriction?.reportQuote);
      if (
        !sourceQuote ||
        normalize(sourceQuote).length < 4 ||
        reportQuote === undefined ||
        (restriction?.reportQuote !== null && !reportQuote) ||
        !located.evidenceMatch.passages.some((p) =>
          normalize(p.quote).includes(normalize(sourceQuote!))
        )
      ) {
        return fail(
          `A source scope restriction was missing or not located in the selected evidence.`
        );
      }
      if (
        reportQuote &&
        (!isMeaningfulRestrictionQuote(reportQuote) ||
          ![claim, paragraphContext].some((text) =>
            containsNormalizedRestriction(text, reportQuote)
          ))
      ) {
        return fail(
          `The stated report restriction was not found in the original claim or paragraphContext.`
        );
      }
      scopeRestrictions.push({
        sourceQuote,
        reportQuote: reportQuote || null,
        ...(condition ? { condition } : {}),
      });
    }
    const missingRestriction = scopeRestrictions.some(
      (restriction) => restriction.reportQuote === null
    );
    let counterQuote: { citationNumber: number; quote: string } | undefined;
    let uncertaintyOnly = false;
    if (link.relation === "contradicted") {
      const counter = object(link.counterQuote);
      const quote = typeof counter?.quote === "string" ? normalize(counter.quote) : "";
      if (
        !counter ||
        quote.length < 12 ||
        quote.length > 400 ||
        !located.evidenceMatch.passages.some(
          (p) => p.citationNumber === counter.citationNumber && p.quote.includes(quote)
        )
      ) {
        return fail("A conflicting relationship requires an exact counterquote.");
      }
      counterQuote = { citationNumber: counter.citationNumber as number, quote };
      uncertaintyOnly = counterquoteOnlyLimitsEvidenceText(quote, claim);
    }
    const blocksEntailment = missingRestriction && link.relation === "entailed";
    relationships.push({
      claimRelationship: (link.claimRelationship as string).trim(),
      sourceRelationship: blocksEntailment
        ? `Required source restriction absent from report: ${scopeRestrictions
            .filter((r) => !r.reportQuote)
            .map((r) => r.condition || r.sourceQuote)
            .join("; ")}. ${explanation}`.slice(0, 2000)
        : explanation,
      relation:
        blocksEntailment || uncertaintyOnly
          ? "unknown"
          : (link.relation as "entailed" | "contradicted" | "unknown"),
      scopeRestrictions,
      counterQuote,
      passages: located.evidenceMatch.passages,
    });
  }
  const missing = relationships.find((link) => link.relation !== "entailed");
  return {
    checked: true,
    supported: !missing,
    refuted: relationships.some((link) => link.relation === "contradicted"),
    review: { claim, relationships },
    reason: missing
      ? `The claimed relationship is not established: ${missing.claimRelationship}. ${missing.sourceRelationship}`.slice(
          0,
          500
        )
      : "The independent review established the complete claim and its relationships.",
  };
}
