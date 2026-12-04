import type { AssignmentRole } from "./assignment-request";
export const assignmentRoles = ["editor","reviewer"] as const;
export function reconcileAssignments(original: Record<string,unknown>[], latest: Record<string,unknown>[], selected: Record<AssignmentRole,string>) {
  const completed: AssignmentRole[] = [];
  let ownerChanged = false;
  for (const role of assignmentRoles) {
    if (!selected[role]) continue;
    const field = role + "_email";
    if (latest.length === original.length && latest.every(task => task[field] === selected[role])) completed.push(role);
    else if (latest.some(task => (task[field] ?? "") !== (original.find(old => old.id === task.id)?.[field] ?? ""))) ownerChanged = true;
  }
  return { completed, ownerChanged };
}
