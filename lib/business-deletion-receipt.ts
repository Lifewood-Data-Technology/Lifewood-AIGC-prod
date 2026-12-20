export type BusinessDeletionTarget = { id: string; kind: "customer" | "project" | "video" | "language" };
/** `unlinkShared`: the optional shared links ticked for clean-up (video or language deletion), part of the identity. */
export type BusinessDeletionReceipt = BusinessDeletionTarget & { submissionId: string; revision: number; previewHash: string; confirmationName: string; unlinkShared?: string[] };
export const businessDeletionReceiptChanged = "lifewood-business-delete-changed";

/** The typed name must equal the record's name exactly; only whitespace around it (a common copy-and-paste artefact) is ignored. */
export function deletionNameConfirmed(typed: string, expected: string) {
  return Boolean(expected.trim()) && typed.trim() === expected.trim();
}

export function deletionReceiptKey(owner: string, target: BusinessDeletionTarget) {
  return owner ? `lifewood-business-delete:${owner}:${target.kind}:${target.id}` : "";
}

export function isBusinessDeletionReceipt(value: unknown, target: BusinessDeletionTarget): value is BusinessDeletionReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.id === target.id && row.kind === target.kind && typeof row.submissionId === "string" && /^[a-z0-9-]{16,100}$/i.test(row.submissionId)
    && typeof row.revision === "number" && Number.isSafeInteger(row.revision) && row.revision > 0
    && typeof row.previewHash === "string" && /^[a-f0-9]{64}$/i.test(row.previewHash) && typeof row.confirmationName === "string" && Boolean(row.confirmationName)
    && (row.unlinkShared === undefined || Array.isArray(row.unlinkShared) && row.unlinkShared.every(item => typeof item === "string"));
}

/** Receipts identify an earlier attempt; they never grant permission or confirm its result. */
export function pendingBusinessDeletionTargets(owner: string, kind: BusinessDeletionTarget["kind"]): BusinessDeletionTarget[] {
  if (!owner || typeof window === "undefined") return [];
  const prefix = `lifewood-business-delete:${owner}:${kind}:`, targets: BusinessDeletionTarget[] = [];
  try {
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const target = { kind, id: key.slice(prefix.length) };
      if (!target.id) continue;
      try { if (isBusinessDeletionReceipt(JSON.parse(window.localStorage.getItem(key) || "null"), target)) targets.push(target); } catch { /* Invalid data cannot create a recovery entry. */ }
    }
  } catch { /* An inaccessible local store cannot provide recovery identities. */ }
  return targets.sort((left, right) => left.id.localeCompare(right.id));
}

export function notifyBusinessDeletionReceiptsChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new window.Event(businessDeletionReceiptChanged));
}
