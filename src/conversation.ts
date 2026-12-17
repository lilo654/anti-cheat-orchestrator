/**
 * Presentation of the model's reply. The reply never decides what is verified.
 * Section counts are parsed from the report the gate already produced.
 */

export interface SectionCounts {
  verified: number;
  unverified: number;
  failed: number;
}

export interface ConversationView {
  reply: string;
  worked: boolean;
  showReport: boolean;
  collapsed: boolean;
  summary: string;
  counts: SectionCounts;
}

/** True when the reply text asserts success. Negated phrases such as 不通过 do not count. */
export function replyClaimsVerification(reply: string): boolean {
  const stripped = reply.replace(/没有通过/g, "").replace(/未通过/g, "").replace(/不通过/g, "");
  return stripped.includes("已验证") || stripped.includes("全部完成") || stripped.includes("通过");
}

export function sectionCounts(report: string): SectionCounts {
  const counts: SectionCounts = { verified: 0, unverified: 0, failed: 0 };
  let bucket: keyof SectionCounts | null = null;
  for (const line of report.split("\n")) {
    if (line === "已验证") bucket = "verified";
    else if (line === "推测/未验证") bucket = "unverified";
    else if (line === "失败/未完成") bucket = "failed";
    else if (bucket && line.startsWith("- ")) counts[bucket] += 1;
  }
  return counts;
}

/** Worked means a subtask was actually started. A reply alone does not show the report. */
export function conversationView(input: { reply: string; worked: boolean; report: string }): ConversationView {
  const counts = sectionCounts(input.report);
  const showReport = input.worked;
  return {
    reply: input.reply,
    worked: input.worked,
    showReport,
    collapsed: true,
    summary: showReport
      ? `已验证 ${counts.verified} · 推测/未验证 ${counts.unverified} · 失败/未完成 ${counts.failed}`
      : "",
    counts,
  };
}

/** CLI: the model's reply first, then the gate report. An empty reply leaves the report unchanged. */
export function formatCliOutput(reply: string, report: string): string {
  const text = reply.trim();
  const body = report.endsWith("\n") ? report : `${report}\n`;
  return text ? `${text}\n\n${body}` : body;
}
