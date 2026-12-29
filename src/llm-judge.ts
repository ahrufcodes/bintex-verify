/**
 * Optional zero-dependency OpenAI-compatible entailment judge.
 * Works with OpenAI, DeepSeek, Ollama, Together, OpenRouter, or any `/chat/completions` API.
 *
 * Every returned quote is STILL verified deterministically by `verifyVerbatimQuote`
 * inside `citation-checker.ts`, so an LLM judge can never slip a fabricated quote into output.
 */

import type {
  ClaimAuditVerdict,
  EntailmentJudgeFn,
  EntailmentJudgmentInput,
  EntailmentJudgmentOutput,
} from "./citation-checker.js";

export interface OpenAICompatibleJudgeOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-4o-mini";

export function createOpenAICompatibleJudge(
  options: OpenAICompatibleJudgeOptions = {}
): EntailmentJudgeFn {
  const apiKey =
    options.apiKey ??
    (typeof process !== "undefined"
      ? process.env?.LLM_API_KEY || process.env?.OPENAI_API_KEY
      : undefined);
  const baseUrl = (
    options.baseUrl ??
    (typeof process !== "undefined" ? process.env?.LLM_BASE_URL : undefined) ??
    DEFAULT_BASE_URL
  ).replace(/\/+$/, "");
  const model =
    options.model ??
    (typeof process !== "undefined" ? process.env?.LLM_MODEL : undefined) ??
    DEFAULT_MODEL;
  const timeoutMs = options.timeoutMs ?? 25_000;
  const fetchImpl = options.fetchFn ?? fetch;

  return async (batch: EntailmentJudgmentInput[]): Promise<EntailmentJudgmentOutput[]> => {
    if (batch.length === 0) return [];
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const systemPrompt = [
      "You are a strict academic citation entailment auditor.",
      "For each input claim, judge ONLY against the supplied source excerpts.",
      "Return ONLY valid JSON: {\"results\":[{\"id\":\"...\",\"verdict\":\"supported|partial|unsupported|inconclusive\",\"reason\":\"...\",\"sourceRefId\":\"...\",\"quote\":\"EXACT verbatim substring (25-240 chars) copied from the supplied source excerpt\"}]}.",
      "Rules:",
      "- supported: the supplied excerpt clearly establishes the material claim.",
      "- partial: some parts are established, but a key qualifier, number, or scope is missing.",
      "- unsupported: the supplied excerpt contradicts the claim or does not support it at all.",
      "- inconclusive: the excerpt is too incomplete to judge.",
      "- Never paraphrase `quote`; copy an exact contiguous substring verbatim from the excerpt.",
    ].join("\n");

    const userPrompt = JSON.stringify({ claims: batch }, null, 2);

    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`LLM entailment judge failed (${res.status})`);
    }

    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content;
    if (!content) return [];

    const cleaned = content
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    const parsed = JSON.parse(cleaned) as { results?: Array<Record<string, unknown>> };
    const validVerdicts = new Set<ClaimAuditVerdict>([
      "supported",
      "partial",
      "unsupported",
      "inconclusive",
    ]);

    return (parsed.results ?? [])
      .filter((row): row is Record<string, unknown> => Boolean(row && typeof row.id === "string"))
      .map((row) => ({
        id: String(row.id),
        verdict: validVerdicts.has(row.verdict as ClaimAuditVerdict)
          ? (row.verdict as ClaimAuditVerdict)
          : "inconclusive",
        reason:
          typeof row.reason === "string" && row.reason.trim()
            ? row.reason.trim()
            : "Automated entailment check completed.",
        sourceRefId: typeof row.sourceRefId === "string" ? row.sourceRefId : undefined,
        quote: typeof row.quote === "string" ? row.quote : undefined,
      }));
  };
}
