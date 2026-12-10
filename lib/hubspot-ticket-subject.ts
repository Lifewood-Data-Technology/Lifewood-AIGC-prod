import { supportedLanguages } from "./supported-languages";

/** Iteration A (2026-12-10): one subject rule for the Tickets AIGC creates (S3), shared with the acceptance preview so the
 * preview shows exactly what HubSpot will get. HubSpot creates one Ticket per delivered version, and has no aspect field, so the
 * version goes into the subject:
 *
 *   project · video · 45s · 9:16 · language
 *
 * - A video name that repeats the project name, whole or as one " · " part of it, is left out.
 * - The duration or aspect is left out when missing, pending or not a valid value, and when the project or video name already
 *   says it (for example a video named "Trailer 45s" or "9:16 cut").
 * Only Tickets created from now on use it; existing Tickets are never renamed. */
export function hubspotTicketSubject(input: { projectName: unknown; videoName: unknown; durationSeconds?: unknown; aspectRatio?: unknown; language: unknown }) {
  const text = (value: unknown) => String(value ?? "").trim();
  const norm = (value: unknown) => text(value).replace(/\s+/g, " ").toLowerCase();
  const project = text(input.projectName), video = text(input.videoName), language = text(input.language);
  const repeats = Boolean(video) && [project, ...project.split(" · ")].some(part => norm(part) === norm(video));
  const names = `${project} ${video}`;
  const raw = input.durationSeconds;
  const seconds = raw === null || raw === undefined || text(raw) === "" ? NaN : Number(raw);
  const duration = Number.isInteger(seconds) && seconds > 0
    && !new RegExp(`(^|[^0-9])${seconds}\\s*(s|sec|secs|second|seconds|秒)(?![a-z])`, "i").test(names) ? `${seconds}s` : "";
  const ratio = /^\s*(\d{1,2})\s*[:：]\s*(\d{1,2})\s*$/.exec(text(input.aspectRatio));
  const aspect = ratio && Number(ratio[1]) > 0 && Number(ratio[2]) > 0
    && !new RegExp(`(^|[^0-9])${ratio[1]}\\s*[:：]\\s*${ratio[2]}(?![0-9])`).test(names) ? `${ratio[1]}:${ratio[2]}` : "";
  return [project, repeats ? "" : video, duration, aspect, language].filter(Boolean).join(" · ").slice(0, 255);
}

/** The language name a language task stores for a production code (what the Ticket subject shows). */
export function hubspotTicketLanguage(code: unknown) {
  return supportedLanguages.find(language => language.code === String(code ?? ""))?.name ?? String(code ?? "");
}
