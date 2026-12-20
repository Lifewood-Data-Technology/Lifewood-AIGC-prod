/** The eight quality checklist items, in the order the review page shows them. */
export const qualityChecklistKeys = ["content", "visual", "continuity", "audio", "copy", "brand", "technical", "compliance"] as const;
export type QualityChecklistKey = (typeof qualityChecklistKeys)[number];

/**
 * One item of a bulk pass is the same `quality.review` submission as a manual pass: every checklist item passed,
 * no issues, no comment. The server applies its usual permission, reviewer, version and status checks to each one.
 */
export function bulkPassPayload(fileId: string): Record<string, string> {
  return {
    fileId,
    result: "approved",
    comments: "",
    checklist: JSON.stringify(Object.fromEntries(qualityChecklistKeys.map(key => [key, "pass"]))),
    issues: "[]",
  };
}

export type BulkPassResult = { passed: string[]; failed: { fileId: string; message: string }[] };

/**
 * Submits the items one at a time, in the given order, and never stops at a failure: the others still pass.
 * `submit` resolves to null when the server confirmed the pass, otherwise to the message to show.
 */
export async function runBulkPass(fileIds: readonly string[], submit: (payload: Record<string, string>) => Promise<string | null>): Promise<BulkPassResult> {
  const result: BulkPassResult = { passed: [], failed: [] };
  for (const fileId of [...new Set(fileIds.filter(Boolean))]) {
    let message: string | null;
    try { message = await submit(bulkPassPayload(fileId)); } catch (error) { message = error instanceof Error ? error.message : ""; }
    if (message === null) result.passed.push(fileId);
    else result.failed.push({ fileId, message });
  }
  return result;
}
