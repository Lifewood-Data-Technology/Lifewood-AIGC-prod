import { PublicError } from "../lib/security-controls";
import { isVideoAspectRatio } from "../lib/video-specs";

export type AspectSource = "deseret" | "deseret_pending" | "manual" | "pending";
export type AspectLink = { imported_video_ids: string | null; pending_aspect_video_ids: string | null };
type StoredSource = AspectSource | "invalid";
type StoredLink = { imported_video_ids: unknown; pending_aspect_video_ids: unknown };

export function parseVideoIdList(value: unknown): string[] | null {
  try {
    const ids: unknown = JSON.parse(String(value));
    return Array.isArray(ids) && ids.every(id => typeof id === "string") ? ids : null;
  } catch { return null; }
}

export function storedAspectSource(id: string, link?: StoredLink | null): StoredSource {
  if (!link) return "manual";
  const imported = parseVideoIdList(link.imported_video_ids), pending = parseVideoIdList(link.pending_aspect_video_ids);
  if (!imported || !pending) return "invalid";
  if (pending.includes(id)) return imported.includes(id) ? "deseret_pending" : "pending";
  return imported.includes(id) ? "deseret" : "manual";
}

export function videoAspectSource(id: string, link?: StoredLink | null): AspectSource {
  const source = storedAspectSource(id, link);
  return source === "invalid" ? "pending" : source;
}

export function editedVideoAspect(payload: Record<string, string>, stored: string, source: StoredSource): string {
  const changed = Object.hasOwn(payload, "aspectRatio") && payload.aspectRatio !== stored;
  if (source === "invalid") {
    if (changed) throw new PublicError("Confirm the video source before changing its aspect ratio.", 409, "DESERET_ASPECT_CONFIRMATION_REQUIRED");
    return stored;
  }
  if (source === "deseret" || source === "deseret_pending") {
    if (changed) throw new PublicError("The aspect ratio is managed by Deseret.", 409, "DESERET_ASPECT_READ_ONLY");
    return stored;
  }
  if (source === "pending" && !changed) return stored;
  if (!isVideoAspectRatio(payload.aspectRatio)) throw new PublicError("Choose a valid duration and aspect ratio.");
  return payload.aspectRatio;
}
