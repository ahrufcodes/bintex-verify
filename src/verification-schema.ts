/**
 * Structured review JSON Schema builders and deterministic completion helpers.
 * Derives redundant bookkeeping fields from explicit assertion decisions without
 * ever inventing passages, verdicts, or assertions.
 */

type Schema = Record<string, unknown>;
const text: Schema = { type: "string" };
const object = (
  properties: Record<string, Schema>,
  required = Object.keys(properties)
): Schema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const array = (items: Schema): Schema => ({ type: "array", items });
const enumeration = (values: string[]): Schema => ({
  type: "string",
  enum: [...new Set(values)],
});

export interface ReviewSchemaItem {
  id: string;
  reportAbsence?: boolean;
  sources: Array<{ number: number; passages?: Array<{ id: string }> }>;
}

export function claimScopeSchema(items: Array<{ id: string }>): Schema {
  const ids = items.map((item) => item.id).filter(Boolean);
  return object({
    claims: array(
      object({
        id: ids.length ? enumeration(ids) : text,
        centrality: enumeration(["critical", "important", "supplementary", "synthesis"]),
        reportAbsence: { type: "boolean" },
        assertions: array(text),
      })
    ),
  });
}

export function verificationSchema(items: ReviewSchemaItem[], relationship = false): Schema {
  return object({
    claims: object(
      Object.fromEntries(
        items.map((item) => {
          const ids = item.sources.flatMap(
            (source) => source.passages?.map((p) => p.id) || []
          );
          const passageId = ids.length ? enumeration(ids) : text;
          const uniqueNumbers = [...new Set(item.sources.map((s) => s.number))];
          const citationNumber: Schema = uniqueNumbers.length
            ? { type: "integer", enum: uniqueNumbers }
            : { type: "integer" };
          const counterQuote = object({ passageId, quote: text });
          const relation = enumeration(["entailed", "contradicted", "unknown"]);
          const absenceScan: Record<string, Schema> = item.reportAbsence
            ? {
                absenceScan: array(
                  object({
                    sourceNumber: citationNumber,
                    assessment: enumeration([
                      "counterexample",
                      "no_counterexample",
                      "unrelated",
                    ]),
                    explanation: text,
                  })
                ),
              }
            : {};
          if (relationship) {
            return [
              item.id,
              object({
                ...absenceScan,
                relationships: array(
                  object(
                    {
                      sourceRelationship: text,
                      scopeRestrictions: array(
                        object({
                          condition: text,
                          passageId,
                          reportQuote: { anyOf: [text, { type: "null" }] },
                        })
                      ),
                      relation,
                      counterQuote,
                      passages: array(passageId),
                    },
                    ["sourceRelationship", "scopeRestrictions", "relation", "passages"]
                  )
                ),
              }),
            ];
          }
          const check = object({
            status: enumeration(["matched", "mismatched", "unknown", "not_applicable"]),
            claimScope: text,
            sourceScope: text,
          });
          return [
            item.id,
            object({
              ...absenceScan,
              evidenceMatch: object({
                checks: object({
                  subject: check,
                  authority: check,
                  time: check,
                  population: check,
                  conditions: check,
                }),
                assertions: array(
                  object(
                    {
                      text,
                      relation,
                      claimType: enumeration(["source_description", "world_fact"]),
                      basis: enumeration([
                        "statement",
                        "measurement",
                        "calculation",
                        "example",
                        "unmeasured",
                        "unreported",
                      ]),
                      explanation: text,
                      passages: array(passageId),
                      counterQuote,
                    },
                    ["text", "relation", "claimType", "basis", "explanation", "passages"]
                  )
                ),
              }),
            }),
          ];
        })
      )
    ),
  });
}

function passage(value: unknown): unknown {
  return typeof value === "string"
    ? {
        citationNumber: /^\d+:\d+$/.test(value) ? Number(value.split(":")[0]) : null,
        passageId: value,
      }
    : value;
}

function counter(value: unknown): unknown {
  if (!value || typeof value !== "object" || !("passageId" in value) || "citationNumber" in value) {
    return value;
  }
  const rec = value as Record<string, unknown>;
  return { ...(passage(rec.passageId) as object), ...rec };
}

/**
 * Derive redundant verdict/passage bookkeeping from explicit assertion decisions.
 * Never invents passages, relations, or assertions; malformed proofs fail closed.
 */
export function completeStructuredReview(
  parsed: Record<string, unknown>
): Record<string, unknown> {
  const keyed = Boolean(
    parsed.claims && typeof parsed.claims === "object" && !Array.isArray(parsed.claims)
  );
  const rows = keyed
    ? Object.entries(parsed.claims as Record<string, unknown>).map(([id, value]) =>
        value && typeof value === "object" ? { ...(value as Record<string, unknown>), id } : { id }
      )
    : parsed.claims;
  if (!Array.isArray(rows)) return parsed;
  return {
    ...parsed,
    claims: rows.map((rawRow) => {
      if (!rawRow || typeof rawRow !== "object") return rawRow;
      const row = rawRow as Record<string, unknown>;
      if (keyed && Array.isArray(row.relationships)) {
        return {
          ...row,
          relationships: row.relationships.map((rawLink) => {
            if (!rawLink || typeof rawLink !== "object") return rawLink;
            const link = rawLink as Record<string, unknown>;
            return {
              ...link,
              claimReference: row.id,
              passages: Array.isArray(link.passages)
                ? link.passages.map(passage)
                : link.passages,
              scopeRestrictions: Array.isArray(link.scopeRestrictions)
                ? link.scopeRestrictions.map(counter)
                : link.scopeRestrictions,
              ...(link.counterQuote ? { counterQuote: counter(link.counterQuote) } : {}),
            };
          }),
        };
      }
      if (!keyed && (row.verdict !== undefined || row.status !== undefined)) return row;
      const evidenceMatch = row.evidenceMatch as Record<string, unknown> | undefined;
      const rawAssertions = evidenceMatch?.assertions;
      if (
        !Array.isArray(rawAssertions) ||
        !rawAssertions.length ||
        rawAssertions.some(
          (a) =>
            !a ||
            typeof a !== "object" ||
            !["entailed", "contradicted", "unknown"].includes(
              String((a as Record<string, unknown>).relation)
            ) ||
            !Array.isArray((a as Record<string, unknown>).passages)
        )
      ) {
        return row;
      }
      const assertions: Array<Record<string, unknown>> = rawAssertions.map((rawA) => {
        const a = rawA as Record<string, unknown>;
        return {
          ...a,
          passages: (a.passages as unknown[]).map(passage),
          ...(a.counterQuote ? { counterQuote: counter(a.counterQuote) } : {}),
        };
      });
      const allPassages = assertions.flatMap((a) => a.passages as Array<Record<string, unknown>>);
      const passages = [
        ...new Map(allPassages.map((p) => [JSON.stringify(p), p])).values(),
      ];
      const verdict = assertions.some((a) => a.relation === "contradicted")
        ? "REFUTED"
        : assertions.every((a) => a.relation === "entailed")
          ? "SUPPORTED"
          : "NOT_ENOUGH_EVIDENCE";
      return {
        ...row,
        verdict,
        confidence: 0,
        reason: assertions
          .map((a) => (typeof a.explanation === "string" ? a.explanation : ""))
          .join(" ")
          .slice(0, 500),
        evidenceMatch: { ...evidenceMatch, assertions, passages },
        supportingQuotes:
          verdict === "SUPPORTED"
            ? passages.slice(0, 5).map((p) => ({
                sourceNumber: p?.citationNumber,
                passageId: p?.passageId,
              }))
            : [],
      };
    }),
  };
}
