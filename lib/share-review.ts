import { PublicError } from "./security-controls";

export type ReviewAuth =
  | { kind: "public"; token: string; sessionToken: string; visitorToken: string }
  | { kind: "internal"; email: string; taskId: string };
export type ReviewValues = Record<string, unknown>;

export class ReviewError extends PublicError {
  readonly fieldErrors?: Record<string, { code: string }>;
  constructor(status: number, code: string, field?: string) {
    super(code, status, code);
    if (field) this.fieldErrors = { [field]: { code } };
  }
}

function invalid(field: string): never { throw new ReviewError(400, "INVALID_FIELD", field); }

export function checkReviewKeys(input: ReviewValues, allowed: readonly string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("body");
  for (const name of Object.keys(input)) if (!allowed.includes(name)) invalid(name);
}

export function reviewId(value: unknown, field: string) {
  if (typeof value !== "string" || !value || value !== value.trim() || value.length > 255 || Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) invalid(field);
  return value;
}

export function reviewSubmissionId(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)) invalid("submissionId");
  return value.toLowerCase();
}

function plainText(value: unknown, field: string, limit: number) {
  if (typeof value !== "string") invalid(field);
  const text = value.trim();
  if (!text || [...text].length > limit || text.includes("\0")) invalid(field);
  return text;
}

function nonnegative(value: unknown, field: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid(field);
  return value;
}

export function reviewCommentInput(auth: ReviewAuth, input: ReviewValues) {
  const external = auth.kind === "public";
  checkReviewKeys(input, ["versionId","parentId","body","timecodeSeconds","submissionId",
    ...(external ? ["token","displayName","contactEmail"] : ["visibility"])]);
  if (external && input.token !== undefined && input.token !== auth.token) invalid("token");
  const displayName = external ? plainText(input.displayName, "displayName", 80) : null;
  const contactEmail = external && input.contactEmail != null && input.contactEmail !== ""
    ? plainText(input.contactEmail, "contactEmail", 254) : null;
  if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(contactEmail)) invalid("contactEmail");
  const visibility = external ? "public" : input.visibility;
  if (visibility !== "public" && visibility !== "internal") invalid("visibility");
  return {
    submissionId: reviewSubmissionId(input.submissionId), versionId: reviewId(input.versionId, "versionId"),
    parentId: input.parentId == null ? null : reviewId(input.parentId, "parentId"),
    body: plainText(input.body,"body",2000),
    timecodeSeconds: input.timecodeSeconds == null ? null : nonnegative(input.timecodeSeconds,"timecodeSeconds"),
    displayName, contactEmail, visibility,
  };
}

export function reviewNotesInput(input: ReviewValues) {
  checkReviewKeys(input, ["body","expectedRevision","submissionId"]);
  return { body: plainText(input.body,"body",2000), expectedRevision: nonnegative(input.expectedRevision,"expectedRevision"),
    submissionId: reviewSubmissionId(input.submissionId) };
}

export function reviewListInput(auth: ReviewAuth, input: ReviewValues) {
  const external = auth.kind === "public";
  checkReviewKeys(input, ["scope","versionId","cursor","rootId","replyCursor", external ? "token" : "audience"]);
  if (external && input.token !== undefined && input.token !== auth.token) invalid("token");
  const scope = input.scope ?? "current";
  if (scope !== "current" && scope !== "all") invalid("scope");
  const versionId = scope === "current" ? reviewId(input.versionId, "versionId") : null;
  const audience = external ? "public" : (input.audience ?? "all");
  if (!["public","internal","all"].includes(String(audience)) || typeof audience !== "string") invalid("audience");
  const rootId = input.rootId == null ? null : reviewId(input.rootId, "rootId");
  if (input.replyCursor != null && (!rootId || input.cursor != null)) invalid("replyCursor");
  const cursor = input.replyCursor ?? input.cursor;
  if (cursor != null && (typeof cursor !== "string" || cursor.length > 1500 || !/^[A-Za-z0-9_-]+$/u.test(cursor))) invalid("cursor");
  return { versionId, audience, rootId, cursor: cursor == null ? null : String(cursor) };
}
