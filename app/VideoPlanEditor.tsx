"use client";
import SelectControl from "./SelectControl";
import { languageLabels } from "../lib/business-locale";
import { duplicateVideoSpecs, expandVideoSpecs, videoAspectRatios, videoSpecSeconds } from "../lib/video-specs";
type Locale = "zh" | "en";

/** The same selectable catalog as the project workspace (en-US first, no legacy region-less codes). */
export const projectLanguageOptions = languageLabels;

/** Iteration A (2026-12-10): one aspect ratio + length of a video, produced in the chosen languages. */
export type VideoSpecDraft = { id: string; durationSeconds: string; aspectRatio: string; languages: string[] };

export type VideoPlanDraft = {
  id: string;
  name: string;
  nameZh: string;
  nameEn: string;
  brief: string;
  durationSeconds: string;
  aspectRatio: string;
  priority: string;
  dueDate: string;
  languages: string[];
  /** Further specs of the same video. `durationSeconds`, `aspectRatio` and `languages` above are the first spec. */
  extraSpecs?: VideoSpecDraft[];
};

export function newVideoPlan(index = 0, languages: string[] = []): VideoPlanDraft {
  return {
    id: `video-plan-${Date.now()}-${index}`,
    name: "",
    nameZh: "",
    nameEn: "",
    brief: "",
    durationSeconds: "",
    aspectRatio: "16:9",
    priority: "standard",
    dueDate: "",
    languages,
  };
}

let specSequence = 0;
/** A new spec row: the previous row's length, the first ratio that length does not use yet, no language. */
export function newVideoSpec(existing: readonly VideoSpecDraft[] = []): VideoSpecDraft {
  const durationSeconds = existing[existing.length - 1]?.durationSeconds ?? "";
  const used = new Set(existing.filter(spec => videoSpecSeconds(spec.durationSeconds) === videoSpecSeconds(durationSeconds)).map(spec => spec.aspectRatio));
  return { id: `video-spec-${Date.now()}-${++specSequence}`, durationSeconds, aspectRatio: videoAspectRatios.find(ratio => !used.has(ratio)) ?? videoAspectRatios[0], languages: [] };
}

export function videoPlanSpecs(video: VideoPlanDraft): VideoSpecDraft[] {
  return [{ id: `${video.id}-spec`, durationSeconds: video.durationSeconds, aspectRatio: video.aspectRatio, languages: video.languages }, ...(video.extraSpecs ?? [])];
}

function withVideoSpecs(video: VideoPlanDraft, specs: VideoSpecDraft[]): VideoPlanDraft {
  const [first, ...extraSpecs] = specs;
  return { ...video, durationSeconds: first.durationSeconds, aspectRatio: first.aspectRatio, languages: first.languages, extraSpecs };
}

/** Saved spec rows read back from a planning draft. */
export function readVideoSpecDrafts(value: unknown): VideoSpecDraft[] {
  if (!Array.isArray(value)) return [];
  return value.filter(item => item && typeof item === "object").map((item: Record<string, unknown>) => ({
    ...newVideoSpec(),
    durationSeconds: item.durationSeconds ? String(item.durationSeconds) : "",
    aspectRatio: typeof item.aspectRatio === "string" && item.aspectRatio ? item.aspectRatio : "16:9",
    languages: Array.isArray(item.languages) ? item.languages.map(String) : [],
  }));
}

/** One entry per stored video: a video with several specs becomes one video per spec, named apart by its suffix. */
export function flattenVideoPlans(videos: VideoPlanDraft[]): VideoPlanDraft[] {
  return videos.flatMap((video) => {
    const specs = videoPlanSpecs(video);
    const base: VideoPlanDraft = { ...video };
    delete base.extraSpecs;
    if (specs.length < 2) return [base];
    return expandVideoSpecs(base, specs).map((item, index) => ({
      ...base,
      id: `${video.id}:${index}`,
      name: item.name,
      nameZh: item.nameZh ?? "",
      nameEn: item.nameEn ?? "",
      durationSeconds: specs[index].durationSeconds,
      aspectRatio: specs[index].aspectRatio,
      languages: specs[index].languages,
    }));
  });
}

const serialized = (video: VideoPlanDraft) => ({
  name: video.name,
  nameZh: video.nameZh,
  nameEn: video.nameEn,
  brief: video.brief,
  durationSeconds: video.durationSeconds,
  aspectRatio: video.aspectRatio,
  priority: video.priority,
  dueDate: video.dueDate,
  languages: video.languages,
});

/** What is submitted: one video per spec. */
export function serializeVideoPlans(videos: VideoPlanDraft[]) {
  return flattenVideoPlans(videos).map(serialized);
}

/** What a planning draft keeps: the videos as edited, with their spec rows. */
export function serializeVideoPlanDrafts(videos: VideoPlanDraft[]) {
  return videos.map((video) => ({
    ...serialized(video),
    ...(video.extraSpecs?.length ? { extraSpecs: video.extraSpecs.map(({ durationSeconds, aspectRatio, languages }) => ({ durationSeconds, aspectRatio, languages })) } : {}),
  }));
}

/** Why the videos cannot be submitted yet: a missing name or language, or a repeated spec. "" when they can. */
export function videoPlanIssue(videos: VideoPlanDraft[]): "" | "incomplete" | "duplicate" {
  if (videos.some(video => !video.name.trim() || videoPlanSpecs(video).some(spec => !spec.languages.length))) return "incomplete";
  return videos.some(video => duplicateVideoSpecs(videoPlanSpecs(video)).length) ? "duplicate" : "";
}
export function videoPlanIssueText(issue: "" | "incomplete" | "duplicate", locale: Locale) {
  if (issue === "duplicate") return locale === "zh" ? "同一视频的规格不能重复（画幅和时长相同）。" : "A video cannot repeat the same aspect ratio and duration.";
  return issue ? (locale === "zh" ? "请填写每个视频名称，并为每个规格选择至少一种语言。" : "Name every video and select at least one language for each spec.") : "";
}

/** The spec rows of one video: aspect ratio + length → languages. Shared by request planning and the project's new video. */
export function VideoSpecRows({ locale, specs, onChange }: { locale: Locale; specs: VideoSpecDraft[]; onChange: (specs: VideoSpecDraft[]) => void }) {
  const zh = locale === "zh";
  const repeated = new Set(duplicateVideoSpecs(specs));
  const update = (id: string, patch: Partial<VideoSpecDraft>) => onChange(specs.map(spec => (spec.id === id ? { ...spec, ...patch } : spec)));
  return (
    <div className="video-spec-list">
      {specs.map((spec, index) => (
        <div className="video-spec-row" role="group" aria-label={zh ? `规格 ${index + 1}` : `Spec ${index + 1}`} key={spec.id}>
          <div className="video-spec-heading">
            <span>{zh ? `规格 ${index + 1}` : `Spec ${index + 1}`}</span>
            {specs.length > 1 ? (
              <button type="button" className="danger-text" onClick={() => onChange(specs.filter(item => item.id !== spec.id))}>
                {zh ? "移除" : "Remove"}
              </button>
            ) : null}
          </div>
          <div className="video-spec-fields">
            <label>
              <span>{zh ? "画幅" : "Aspect ratio"}</span>
              <SelectControl locale={locale} value={spec.aspectRatio} onChange={(event) => update(spec.id, { aspectRatio: event.target.value })}>
                {videoAspectRatios.map((ratio) => (
                  <option key={ratio}>{ratio}</option>
                ))}
              </SelectControl>
            </label>
            <label>
              <span>{zh ? "时长（秒）" : "Duration (seconds)"}</span>
              <input type="number" min="1" max="86400" value={spec.durationSeconds} onChange={(event) => update(spec.id, { durationSeconds: event.target.value })} />
            </label>
          </div>
          {repeated.has(index) ? (
            <small className="field-error" role="alert">{zh ? "画幅和时长与其他规格重复" : "Same aspect ratio and duration as another spec"}</small>
          ) : null}
          <fieldset className="video-language-picker">
            <legend>{zh ? "语言版本 *" : "Language versions *"}</legend>
            <div>
              {projectLanguageOptions.map(([code, labelZh, labelEn]) => (
                <label key={code}>
                  <input
                    type="checkbox"
                    checked={spec.languages.includes(code)}
                    onChange={(event) =>
                      update(spec.id, { languages: event.target.checked ? [...spec.languages, code] : spec.languages.filter((item) => item !== code) })
                    }
                  />
                  <span>{zh ? labelZh : labelEn}</span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>
      ))}
      <button type="button" className="secondary-button compact-button video-spec-add" onClick={() => onChange([...specs, newVideoSpec(specs)])}>
        ＋ {zh ? "添加规格" : "Add spec"}
      </button>
    </div>
  );
}

export function VideoPlanEditor({
  locale,
  videos,
  onChange,
  single = false,
  initialLanguages = ["en-US"],
}: {
  locale: Locale;
  videos: VideoPlanDraft[];
  onChange: (videos: VideoPlanDraft[]) => void;
  single?: boolean;
  initialLanguages?: string[];
}) {
  const update = (id: string, patch: Partial<VideoPlanDraft>) =>
    onChange(videos.map((video) => (video.id === id ? { ...video, ...patch } : video)));
  return (
    <section className="video-plan-editor full-field">
      <header>
        <div>
          <strong>{locale === "zh" ? "视频清单" : "Video list"}</strong>
          <p>
            {locale === "zh"
              ? "每个视频可按画幅、时长添加多个规格，各自选择语言。"
              : "Add a spec per aspect ratio or duration, each with its own languages."}
          </p>
        </div>
        {!single ? (
          <button
            type="button"
            className="secondary-button compact-button"
            onClick={() => onChange([...videos, newVideoPlan(videos.length, initialLanguages)])}
          >
            ＋ {locale === "zh" ? "添加视频" : "Add video"}
          </button>
        ) : null}
      </header>
      <div className="video-plan-list">
        {videos.map((video, index) => (
          <article className="video-plan-card" key={video.id}>
            <div className="video-plan-card-heading">
              <span>{locale === "zh" ? `视频 ${index + 1}` : `Video ${index + 1}`}</span>
              {!single && videos.length > 1 ? (
                <button
                  type="button"
                  className="danger-text"
                  onClick={() => onChange(videos.filter((item) => item.id !== video.id))}
                >
                  {locale === "zh" ? "移除" : "Remove"}
                </button>
              ) : null}
            </div>
            <div className="video-plan-fields">
              <label>
                <span>{locale === "zh" ? "视频名称 *" : "Video name *"}</span>
                <input
                  value={video.name}
                  onChange={(event) => update(video.id, { name: event.target.value })}
                  required
                />
              </label>
              <label>
                <span>{locale === "zh" ? "中文名称" : "Chinese name"}</span>
                <input
                  value={video.nameZh}
                  onChange={(event) => update(video.id, { nameZh: event.target.value })}
                  placeholder={locale === "zh" ? "可自动生成" : "Generated if blank"}
                />
              </label>
              <label>
                <span>{locale === "zh" ? "英文名称" : "English name"}</span>
                <input
                  value={video.nameEn}
                  onChange={(event) => update(video.id, { nameEn: event.target.value })}
                  placeholder={locale === "zh" ? "可自动生成" : "Generated if blank"}
                />
              </label>
              <label>
                <span>{locale === "zh" ? "优先级" : "Priority"}</span>
                <SelectControl locale={locale}
                  value={video.priority}
                  onChange={(event) => update(video.id, { priority: event.target.value })}
                >
                  <option value="standard">{locale === "zh" ? "普通" : "Standard"}</option>
                  <option value="high">{locale === "zh" ? "高" : "High"}</option>
                  <option value="urgent">{locale === "zh" ? "紧急" : "Urgent"}</option>
                </SelectControl>
              </label>
              <label>
                <span>{locale === "zh" ? "截止日期" : "Due date"}</span>
                <input
                  type="date"
                  min={new Date().toISOString().slice(0, 10)}
                  value={video.dueDate}
                  onChange={(event) => update(video.id, { dueDate: event.target.value })}
                />
              </label>
              <label className="video-brief-field">
                <span>{locale === "zh" ? "该视频需求" : "Video brief"}</span>
                <textarea
                  rows={2}
                  value={video.brief}
                  onChange={(event) => update(video.id, { brief: event.target.value })}
                />
              </label>
            </div>
            <VideoSpecRows locale={locale} specs={videoPlanSpecs(video)} onChange={(specs) => onChange(videos.map((item) => (item.id === video.id ? withVideoSpecs(item, specs) : item)))} />
          </article>
        ))}
      </div>
    </section>
  );
}
