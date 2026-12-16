// Many-to-one Spec design §3.6 and §6.5 (round 7A, 2026-12-16): the server's own record of each attempt to link AIGC projects
// to a HubSpot Project. It is written before the link is sent, so any page can find an attempt whose result is unknown and
// void it, and a link is written only for an attempt that is still open. Codex design review D01: an attempt that has ended
// is kept and never opened again, whatever happens after it, so a request of it that arrives late can never be written.
// Nothing here reads or writes HubSpot. Every statement runs inside the caller's transaction, which the application's
// one-at-a-time lock serialises (design §6.4).
import { createHash } from "node:crypto";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { PublicError } from "../lib/security-controls.ts";

// As hsRows and hsWrite (db/hubspot-integration.ts), here so that the lifecycle there can use this module without a cycle.
type Bind = string | number | null;
const hsRows = async (c: PoolConnection, statement: string, ...values: Bind[]) => (await c.execute<RowDataPacket[]>(statement, values))[0];
const hsWrite = async (c: PoolConnection, statement: string, ...values: Bind[]) => (await c.execute<ResultSetHeader>(statement, values))[0];

/** How long an attempt may take to be sent: opened, read again and linked (design §6.5). It is never extended. */
export const linkOperationTtlMs = 10 * 60_000;
/** An attempt's ID, made by the page (a UUID) so that it can ask about it even when the answer that opened it was lost. */
export const operationIdPattern = /^[A-Za-z0-9-]{8,64}$/;
export type LinkOperationState = "open" | "linked" | "refused" | "voided";

/** The statements, in the order of the locks they take: an attempt's rows come after the projects they are of and before the
 * HubSpot Project's ledger row (Codex design review §2.3). */
export const linkOperationSql = {
  /** All rows of one attempt, locked. */
  O01: "SELECT * FROM hubspot_link_operations WHERE operation_id=? ORDER BY project_id FOR UPDATE",
  /** The latest attempt of a project, whatever its state (opened_ms is kept strictly rising per project). */
  O02: "SELECT * FROM hubspot_link_operations WHERE project_id=? ORDER BY opened_ms DESC,operation_id DESC LIMIT 1 FOR UPDATE",
  /** The attempts of a project that are still open, locked. */
  O03: "SELECT operation_id,expires_ms FROM hubspot_link_operations WHERE project_id=? AND state='open' FOR UPDATE",
  O04: "INSERT INTO hubspot_link_operations(operation_id,project_id,project_link_id,connection_id,actor_email,project_count,projects_digest,state,opened_ms,expires_ms) VALUES(?,?,?,?,?,?,?,'open',?,?)",
  /** Ends a whole attempt: every row of it that is still open. */
  O05: "UPDATE hubspot_link_operations SET state=?,ended_ms=? WHERE operation_id=? AND state='open'",
  /** What the first link of an attempt asked for (Codex design review §3.2); set once. */
  O06: "UPDATE hubspot_link_operations SET request_digest=? WHERE operation_id=? AND request_digest IS NULL",
  /** The projects of one attempt, unlocked: which projects to lock before its rows. */
  O07: "SELECT project_id FROM hubspot_link_operations WHERE operation_id=? ORDER BY project_id",
  /** Lifecycle (design §6.5): the open attempts a project or a customer's projects are part of, and their rows. */
  O08: "SELECT DISTINCT operation_id FROM hubspot_link_operations WHERE project_id=? AND state='open'",
  O09: "DELETE FROM hubspot_link_operations WHERE project_id=?",
  O10: "SELECT DISTINCT o.operation_id FROM hubspot_link_operations o JOIN projects p ON p.id=o.project_id WHERE p.client_id=? AND o.state='open'",
  O11: "DELETE o FROM hubspot_link_operations o JOIN projects p ON p.id=o.project_id WHERE p.client_id=?",
} as const;
const osql = linkOperationSql;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** What stands for the projects of an attempt, in any order. */
export const projectsDigest = (projectIds: readonly string[]) => sha256(JSON.stringify([...projectIds].sort()));
/** What a link of an attempt asked for, beyond its projects (Codex design review §3.2): the same attempt cannot be sent
 * once with one choice and once with another. */
export const linkRequestDigest = (request: { revision: number; confirmCompanyId: string | null; autoTicket?: boolean; confirmedCandidates?: number;
  firstLink?: { baselineCount: number; digest: string } | null }) => sha256(JSON.stringify([request.revision, request.confirmCompanyId,
  request.autoTicket ?? null, request.confirmedCandidates ?? null, request.firstLink === undefined ? "absent" : request.firstLink]));

/** The attempt has ended (linked, refused, voided, or past its time): this request of it can no longer be written. The page
 * settles it to learn how it ended and what the project has now. */
export class HubSpotLinkOperationEnded extends PublicError {
  constructor(public readonly operationState: LinkOperationState) { super("This link attempt has ended. Check how it ended before linking again.", 409, "HUBSPOT_LINK_OPERATION_ENDED"); }
}
/** Another attempt of this project is still open. `operation`: that attempt, only where it is this account's own and its
 * HubSpot Project can be seen by it (Codex design review D04); `expiresMs`: until when it may still be sent. */
export class HubSpotLinkInProgress extends PublicError {
  constructor(public readonly operation: { operationId: string; linkId: string; externalProjectId: string; name: string | null } | null, public readonly expiresMs: number) {
    super("A link of this project is on its way or not settled yet. Settle that one first.", 409, "HUBSPOT_LINK_IN_PROGRESS");
  }
}
/** The same attempt ID with other projects, another HubSpot Project, another account or other choices. */
export const operationConflict = () => new PublicError("This link attempt was sent with something else. Start a new one.", 409, "HUBSPOT_LINK_OPERATION_CONFLICT");
/** Another attempt of the project was opened since the page read it (Codex design review D03): its choice is the latest. */
export const operationSuperseded = () => new PublicError("This project's link changed since the page read it. Read it again.", 409, "HUBSPOT_LINK_SUPERSEDED");

/** An attempt as its rows say, held to D01: every row there, of one account, HubSpot Project, connection and time, and
 * exactly the projects it was opened for. One that is not whole any more (a project of it was deleted) has ended. */
export type LinkOperation = { operationId: string; projectIds: string[]; linkId: string; connectionId: string; actorEmail: string; state: LinkOperationState;
  openedMs: number; expiresMs: number; endedMs: number | null; requestDigest: string | null; whole: boolean };
export function operationOf(rows: readonly RowDataPacket[]): LinkOperation | null {
  if (!rows.length) return null;
  const [first] = rows, projectIds = rows.map(row => String(row.project_id)).sort();
  const same = rows.every(row => row.project_link_id === first.project_link_id && row.connection_id === first.connection_id && row.actor_email === first.actor_email
    && Number(row.project_count) === Number(first.project_count) && row.projects_digest === first.projects_digest && Number(row.opened_ms) === Number(first.opened_ms)
    && Number(row.expires_ms) === Number(first.expires_ms) && row.state === first.state && (row.request_digest ?? null) === (first.request_digest ?? null));
  const whole = same && rows.length === Number(first.project_count) && projectsDigest(projectIds) === first.projects_digest;
  // Rows that do not agree never stand for an open attempt.
  const state = (whole ? String(first.state) : rows.some(row => row.state === "linked") ? "linked" : "voided") as LinkOperationState;
  return { operationId: String(first.operation_id), projectIds, linkId: String(first.project_link_id), connectionId: String(first.connection_id),
    actorEmail: String(first.actor_email), state, openedMs: Number(first.opened_ms), expiresMs: Number(first.expires_ms),
    endedMs: first.ended_ms == null ? null : Number(first.ended_ms), requestDigest: first.request_digest == null ? null : String(first.request_digest), whole };
}
/** All rows of one attempt, locked (after the projects they are of). */
export async function lockedOperation(c: PoolConnection, operationId: string) {
  return operationOf(await hsRows(c, osql.O01, operationId));
}
/** The latest attempt of a project, whatever its state; `lock`: as a write would read it. */
export async function latestOperation(c: PoolConnection, projectId: string, lock: boolean) {
  const [row] = await hsRows(c, lock ? osql.O02 : osql.O02.replace(/ FOR UPDATE$/, ""), projectId);
  return row ? { operationId: String(row.operation_id), state: String(row.state) as LinkOperationState, openedMs: Number(row.opened_ms), expiresMs: Number(row.expires_ms),
    actorEmail: String(row.actor_email), linkId: String(row.project_link_id), endedMs: row.ended_ms == null ? null : Number(row.ended_ms) } : null;
}
/** Ends a whole attempt that is still open; an attempt that has ended keeps the state it ended with. */
export async function endOperation(c: PoolConnection, operationId: string, state: Exclude<LinkOperationState, "open">, now: number) {
  await hsWrite(c, osql.O05, state, now, operationId);
}
/** An open attempt whose time is up is voided, all of it (Codex design review §4.2): nothing of it can be written after that. */
export async function voidExpiredOperations(c: PoolConnection, projectId: string, now: number) {
  for (const row of await hsRows(c, osql.O03, projectId)) if (Number(row.expires_ms) <= now) await endOperation(c, String(row.operation_id), "voided", now);
}
/** Whether an attempt can still be written now; an open one past its time is voided here and is not. */
export async function stillOpen(c: PoolConnection, operation: LinkOperation, now: number) {
  if (operation.state !== "open" || !operation.whole) return false;
  if (operation.expiresMs > now) return true;
  await endOperation(c, operation.operationId, "voided", now);
  operation.state = "voided";
  return false;
}
/** Records what the first link of an attempt asked for; a later one asking for something else is refused (§3.2). */
export async function holdRequest(c: PoolConnection, operation: LinkOperation, digest: string) {
  if (operation.requestDigest === null) { await hsWrite(c, osql.O06, digest, operation.operationId); operation.requestDigest = digest; return; }
  if (operation.requestDigest !== digest) throw operationConflict();
}
/** Opens an attempt: one row for each project, all with the same time. `after`: the latest attempt of each project, so the
 * new one is opened strictly after every one of them (the order says which choice is the latest). */
export async function insertOperation(c: PoolConnection, operation: { operationId: string; projectIds: readonly string[]; linkId: string; connectionId: string; actorEmail: string },
  now: number, after: number) {
  const opened = Math.max(now, after + 1), expires = opened + linkOperationTtlMs, digest = projectsDigest(operation.projectIds);
  for (const projectId of [...operation.projectIds].sort())
    await hsWrite(c, osql.O04, operation.operationId, projectId, operation.linkId, operation.connectionId, operation.actorEmail, operation.projectIds.length, digest, opened, expires);
  return { openedMs: opened, expiresMs: expires };
}
/** Lifecycle (design §6.5): a project, or every project of a customer, is deleted for good. Every open attempt it is part of
 * is voided whole first, so the rows of its other projects never stand for a smaller attempt; then its rows go. */
export async function deleteLinkOperations(c: PoolConnection, scope: { projectId?: string; clientId?: string }, now: number) {
  if (scope.projectId) {
    for (const row of await hsRows(c, osql.O08, scope.projectId)) await endOperation(c, String(row.operation_id), "voided", now);
    await hsWrite(c, osql.O09, scope.projectId);
  } else if (scope.clientId) {
    for (const row of await hsRows(c, osql.O10, scope.clientId)) await endOperation(c, String(row.operation_id), "voided", now);
    await hsWrite(c, osql.O11, scope.clientId);
  }
}
