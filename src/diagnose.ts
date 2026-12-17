import type { DiagnosisVerdict } from "./types.js";

const VERDICTS: readonly DiagnosisVerdict[] = ["CODE_BUG", "CONFLICT", "AMBIGUOUS_SPEC"];

export interface DiagnosisEvidence {
  verdict: DiagnosisVerdict;
  specQuote: string;
  assertionQuote: string;
}

/** The quote must be a real fragment of the spec and of the failing gate output. */
export function validateDiagnosis(input: {
  verdict: string;
  specQuote: string;
  assertionQuote: string;
  specText: string;
  gateOutput: string;
}): { ok: true; evidence: DiagnosisEvidence } | { ok: false; reason: string } {
  if (!VERDICTS.includes(input.verdict as DiagnosisVerdict)) {
    return { ok: false, reason: "verdict 必须是 CODE_BUG、CONFLICT 或 AMBIGUOUS_SPEC" };
  }
  const specQuote = input.specQuote.trim();
  const assertionQuote = input.assertionQuote.trim();
  if (specQuote.length < 8 || assertionQuote.length < 8) {
    return { ok: false, reason: "证据不足：规格引文和失败断言都至少要有 8 个字符，并且出自原文" };
  }
  if (!input.specText.includes(specQuote)) {
    return { ok: false, reason: "规格引文不在这次派发的规格里" };
  }
  if (!input.gateOutput.includes(assertionQuote)) {
    return { ok: false, reason: "失败断言不在这次门禁输出里" };
  }
  return {
    ok: true,
    evidence: { verdict: input.verdict as DiagnosisVerdict, specQuote, assertionQuote },
  };
}
