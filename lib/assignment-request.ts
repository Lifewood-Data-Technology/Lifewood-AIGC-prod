import { PublicError } from "./security-controls";

export type AssignmentRole = "editor" | "reviewer";
type Assignment = { role: AssignmentRole; assigneeEmail: string; reason: string; notes: string; attachmentIds: string[]; targetIds?: string[] };

export function parseAssignments(payload: Record<string,string>): Assignment[] {
  let rows: unknown;
  try {
    rows = payload.assignments === undefined
      ? [{ ...payload, attachmentIds: JSON.parse(payload.attachmentIds || "[]") }]
      : JSON.parse(payload.assignments);
  } catch { throw new PublicError("Invalid assignment selection."); }
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 2) throw new PublicError("Invalid assignment selection.");
  const seen = new Set<AssignmentRole>();
  return rows.map(row => {
    const {role, assigneeEmail, reason = "", notes = "", attachmentIds = []} = row ?? {};
    if ((role !== "editor" && role !== "reviewer") || seen.has(role)) throw new PublicError("Choose an assignment role.");
    seen.add(role);
    if (typeof assigneeEmail !== "string" || !assigneeEmail.trim()) throw new PublicError("Choose an active assignee.");
    if (typeof reason !== "string" || reason.length > 2000 || typeof notes !== "string" || notes.length > 10000) throw new PublicError("Invalid assignment notes.");
    if (!Array.isArray(attachmentIds) || attachmentIds.length > 50 || attachmentIds.some(id => typeof id !== "string" || !id || id.length > 255)) throw new PublicError("Invalid handover attachments.");
    const targetIds: unknown = payload.assignments === undefined ? undefined : row.targetIds;
    if (targetIds !== undefined && (!Array.isArray(targetIds) || !targetIds.length || targetIds.length > 20 || targetIds.some(id => typeof id !== "string" || !id) || new Set(targetIds).size !== targetIds.length)) throw new PublicError("Invalid assignment selection.");
    return { role, ...(Array.isArray(targetIds) ? {targetIds:targetIds as string[]} : {}), assigneeEmail, reason: reason.trim(), notes: notes.trim(), attachmentIds: [...new Set<string>(attachmentIds)] };
  });
}
