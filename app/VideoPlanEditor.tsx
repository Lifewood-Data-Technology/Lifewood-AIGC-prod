"use client";
import SelectControl from "./SelectControl";
import { languageLabels } from "../lib/business-locale";
type Locale = "zh" | "en";

/** The same selectable catalog as the project workspace (en-US first, no legacy region-less codes). */
export const projectLanguageOptions = languageLabels;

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

export function serializeVideoPlans(videos: VideoPlanDraft[]) {
  return videos.map((video) => ({
    name: video.name,
    nameZh: video.nameZh,
    nameEn: video.nameEn,
    brief: video.brief,
    durationSeconds: video.durationSeconds,
    aspectRatio: video.aspectRatio,
    priority: video.priority,
    dueDate: video.dueDate,
    languages: video.languages,
  }));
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
              ? "每个视频可设置不同语言、截止日期和优先级，后续独立制作与质检。"
              : "Each video can have its own languages, due date and priority, and is produced and reviewed independently."}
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
                <span>{locale === "zh" ? "时长（秒）" : "Duration (seconds)"}</span>
                <input
                  type="number"
                  min="1"
                  max="86400"
                  value={video.durationSeconds}
                  onChange={(event) => update(video.id, { durationSeconds: event.target.value })}
                />
              </label>
              <label>
                <span>{locale === "zh" ? "画幅" : "Aspect ratio"}</span>
                <SelectControl locale={locale}
                  value={video.aspectRatio}
                  onChange={(event) => update(video.id, { aspectRatio: event.target.value })}
                >
                  {["16:9", "9:16", "1:1", "4:5", "21:9"].map((ratio) => (
                    <option key={ratio}>{ratio}</option>
                  ))}
                </SelectControl>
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
            <fieldset className="video-language-picker">
              <legend>{locale === "zh" ? "语言版本 *" : "Language versions *"}</legend>
              <div>
                {projectLanguageOptions.map(([code, zh, en]) => (
                  <label key={code}>
                    <input
                      type="checkbox"
                      checked={video.languages.includes(code)}
                      onChange={(event) =>
                        update(video.id, {
                          languages: event.target.checked
                            ? [...video.languages, code]
                            : video.languages.filter((item) => item !== code),
                        })
                      }
                    />
                    <span>{locale === "zh" ? zh : en}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          </article>
        ))}
      </div>
    </section>
  );
}
