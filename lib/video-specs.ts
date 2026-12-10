/** Iteration A (2026-12-10): one list of aspect ratios for every manual choice — request planning, project videos and
 * manual edits. Deseret-managed ratios are not chosen from this list. */
export const videoAspectRatios = ["16:9", "9:16", "1:1", "4:3", "4:5", "21:9"] as const;
export const isVideoAspectRatio = (value: unknown): value is (typeof videoAspectRatios)[number] =>
  typeof value === "string" && (videoAspectRatios as readonly string[]).includes(value);

/** One deliverable version of a video: an aspect ratio and a length, produced in one or more languages. */
export type VideoSpec = { durationSeconds?: string | number | null; aspectRatio: string; languages: string[] };

/** The stored length of a spec: whole seconds, or 0 when none is set (the server rounds the same way). */
export function videoSpecSeconds(value: unknown) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.round(parsed), 86_400) : 0;
}
const specKey = (spec: VideoSpec) => `${spec.aspectRatio}|${videoSpecSeconds(spec.durationSeconds)}`;

/** Indexes of specs that repeat an earlier spec's aspect ratio and length. */
export function duplicateVideoSpecs(specs: readonly VideoSpec[]) {
  const seen = new Set<string>(), repeated: number[] = [];
  specs.forEach((spec, index) => { const key = specKey(spec); if (seen.has(key)) repeated.push(index); else seen.add(key); });
  return repeated;
}

/** What tells the specs of one video apart, per spec: the ratio when only ratios differ ("16:9"), the length when only
 * lengths differ ("45s"), both when both differ ("45s 16:9"). A single spec needs no suffix. */
export function videoSpecSuffixes(specs: readonly VideoSpec[]) {
  if (specs.length < 2) return specs.map(() => "");
  const ratios = new Set(specs.map(spec => spec.aspectRatio)), lengths = new Set(specs.map(spec => videoSpecSeconds(spec.durationSeconds)));
  return specs.map(spec => {
    const seconds = videoSpecSeconds(spec.durationSeconds);
    return [lengths.size > 1 && seconds ? `${seconds}s` : "", ratios.size > 1 ? spec.aspectRatio : ""].filter(Boolean).join(" ");
  });
}

/** One video with several specs becomes one video per spec (the stored model has one ratio and length per video). Names
 * get the suffix that tells them apart, so they stay unique within the project; a single spec keeps the name as typed. */
export function expandVideoSpecs<T extends { name: string; nameZh?: string; nameEn?: string }>(video: T, specs: readonly VideoSpec[]) {
  const suffixes = videoSpecSuffixes(specs);
  const tagged = (value: string | undefined, suffix: string) => value?.trim() && suffix ? `${value.trim()} ${suffix}` : value;
  return specs.map((spec, index) => ({
    ...video,
    name: tagged(video.name, suffixes[index]) ?? video.name,
    nameZh: tagged(video.nameZh, suffixes[index]),
    nameEn: tagged(video.nameEn, suffixes[index]),
    durationSeconds: spec.durationSeconds,
    aspectRatio: spec.aspectRatio,
    languages: spec.languages,
  }));
}
