"use client";
import { useId, useState } from "react";
import { leadIntakeSummary, producerBriefSections, type BriefFile, type BriefRow } from "../lib/deseret-producer-brief";
import { downloadFileSet } from "../lib/browser-downloads";
import { LogIcon } from "./AdminLogControls";
import { ChevronIcon } from "./ControlIcons";
import { MenuIcon } from "./MenuIcon";
import DeseretBriefMedia, { briefMediaKind } from "./DeseretBriefMedia";
import { revisionFrameKind } from "../lib/deseret-frame-media";

/** `revisionFrame`: files are final QA revision frames, previewed as image or video only by their exact frame type. */
export function DeseretBriefFiles({files, visible, locale, receiptList = false, revisionFrame = false}: {receiptList?: boolean; revisionFrame?: boolean; files: BriefFile[]; visible: boolean; locale: "zh" | "en"}) {
  const [downloading, setDownloading] = useState("");
  const [failed, setFailed] = useState(false);
  const zh = locale === "zh";
  async function download(file: BriefFile) {
    if (downloading || !file.nativeVersionId || file.state !== "ready") return;
    setDownloading(file.id);
    setFailed(false);
    try {
      await downloadFileSet([{ name: file.name, url: `/api/files?id=${encodeURIComponent(file.nativeVersionId)}&download=1` }], file.name, () => {});
    } catch {
      setFailed(true);
    } finally {
      setDownloading("");
    }
  }

  function renderFile(file: BriefFile, index: number, visible: boolean) {
    const label = zh ? `下载 ${file.name}` : `Download ${file.name}`;
    const downloadable = file.state === "ready" && Boolean(file.nativeVersionId);
    const awaiting = file.state === "pending" || file.state === "running";
    const status = awaiting ? (zh ? "待接收" : "Awaiting file") : (zh ? "暂不可用" : "Currently unavailable");
    const kind = !visible || !downloadable ? null : revisionFrame ? revisionFrameKind(file) : briefMediaKind(file);
    return <li key={`${file.id}:${index}`} data-media={kind || undefined}>
      {kind && file.nativeVersionId && <div className="deseret-file-preview"><DeseretBriefMedia key={file.nativeVersionId} kind={kind} version={file.nativeVersionId} name={file.name} zh={zh} /></div>}
      <MenuIcon name="library" /><span className="brief-file-name">{file.name}{!receiptList && !downloadable && ` · ${status}`}</span>
      {receiptList && !downloadable && <small>{receiptStatus(file.state, zh)}</small>}
      {downloadable && (
        <button type="button" className="icon-button" disabled={Boolean(downloading)} aria-busy={downloading === file.id || undefined}
          title={label} aria-label={label} onClick={() => void download(file)}>
          <LogIcon name="export" />
        </button>
      )}
    </li>;
  }

  return <>
    <ul className={receiptList ? "brief-receipts" : "deseret-brief-files"}>{files.map((file, index) => renderFile(file, index, visible))}</ul>
    {failed && <p role="alert">{zh ? "文件暂时无法下载，请刷新后重试。" : "The file could not be downloaded. Refresh and retry."}</p>}
  </>;
}

function receiptStatus(state: BriefFile["state"], zh: boolean) {
  switch (state) {
    case "pending": return zh ? "待同步" : "Queued";
    case "running": return zh ? "同步中" : "Transferring";
    case "waiting_config": return zh ? "同步受阻" : "Transfer blocked";
    case "failed": return zh ? "同步失败" : "Transfer failed";
    case "paused": return zh ? "已暂停" : "Paused";
    default: return zh ? "暂不可用" : "Unavailable";
  }
}

/** Short answers shown beside a character's name instead of as rows: legacy bindings, and the frozen Deseret field ids. */
const characterFacts = new Set(["character.roleTypeId", "character.ageRangeId", "character.genderId"]);
const characterFactFields = new Set(["character_type", "animal_species", "animal_age", "animal_sex", "imaginary_age"]);

export default function DeseretProducerBrief({ brief, files, locale, leadView = false }: {
  brief: unknown;
  files: BriefFile[];
  locale: "zh" | "en";
  leadView?: boolean;
}) {
  const sections = producerBriefSections(brief, files, locale);
  const overview = leadView ? leadIntakeSummary(sections, brief) : undefined;
  const hasOverview = Boolean(overview && (overview.facts.length || overview.missing.length));
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({});
  const zh = locale === "zh";

  function renderRows(rows: BriefRow[], visible: boolean, className?: string) {
    return <dl className={className}>{rows.map(row => <div key={row.id}>
      {row.label && <dt>{row.label}</dt>}
      <dd className="deseret-production-script">
        {row.value}
        {row.files.length > 0 && <DeseretBriefFiles files={row.files} visible={visible} locale={locale} />}
        {row.binding === "creative.characters" && row.children.length > 0 ? renderCast(row.children, visible)
          : row.children.length > 0 && renderRows(row.children, visible)}
      </dd>
    </div>)}</dl>;
  }

  /**
   * One card per character (2026-11-28): the picture, name and short facts come first, then the descriptions, so people with
   * similar names read as separate characters. The name is the card title; a missing required name stays visible as a gap.
   */
  function renderCast(entries: BriefRow[], visible: boolean) {
    return <ol className="deseret-cast">{entries.map(entry => {
      // The picture comes from the preview field itself. Only that file leaves the details; other files in the row, and the
      // same picture in another field (such as older reference pictures), stay where the form put them.
      // The first preview field that holds a file; an unreadable one before it stays in the details as a check note.
      const previewRow = entry.children.find(row => row.purpose === "character-preview" && row.files.length)
        ?? entry.children.find(row => row.purpose === "character-preview");
      const preview = previewRow?.files[0];
      const facts = entry.children.filter(row => (characterFacts.has(row.binding ?? "") || characterFactFields.has(row.fieldId ?? ""))
        && row.value && !/[\r\n\u2028\u2029]/.test(row.value) && row.value.length <= 24 && !row.missingRequired && !row.children.length && !row.files.length);
      const details = entry.children.flatMap(row => {
        if (facts.includes(row) || (row.binding === "character.name" && !row.missingRequired)) return [];
        // Without a picture the row stays as it is, so an empty required preview still reads as a gap.
        if (row !== previewRow || !preview) return [row];
        const rest = row.files.filter(file => file !== preview);
        return rest.length ? [{ ...row, files: rest }] : [];
      });
      const awaiting = preview?.state === "pending" || preview?.state === "running";
      return <li key={entry.id}>
        <div className="deseret-cast-portrait">
          {preview?.state === "ready" && preview.nativeVersionId
            ? <DeseretBriefFiles files={[preview]} visible={visible} locale={locale} />
            : <p>{!preview ? (zh ? "无预览图" : "No preview") : awaiting ? (zh ? "预览图待接收" : "Preview awaiting transfer") : (zh ? "预览图暂不可用" : "Preview unavailable")}</p>}
        </div>
        <div className="deseret-cast-body">
          <h5>{entry.label}</h5>
          {facts.length > 0 && <ul className="deseret-cast-facts">{facts.map(row =>
            <li key={row.id}><span className="deseret-cast-fact-label">{row.label}{zh ? "：" : ": "}</span>{row.value}</li>)}</ul>}
          {details.length > 0 && renderRows(details, visible, "deseret-cast-details")}
        </div>
      </li>;
    })}</ol>;
  }

  const [receiptsOpen, setReceiptsOpen] = useState(false);
  const receiptId = useId();
  const received = files.filter(file => file.state === "ready").length;
  const blocked = files.some(file => file.state === "failed" || file.state === "waiting_config");
  const receiptTone = blocked ? "attention" : received === files.length ? "complete" : "pending";
  const count = `${received}/${files.length}`;
  const receiptText = zh ? `已收 ${count}` : `${count} received`;
  const title = zh ? "已批准制作资料" : "Approved production brief";
  return <section className="pm-detail-card deseret-producer-brief" aria-label={title}>
    <header className="brief-heading">
      <h4>{title}</h4>
      {files.length ? <button type="button" className="brief-receipt-toggle" data-tone={receiptTone} aria-expanded={receiptsOpen}
        aria-controls={receiptId} onClick={() => setReceiptsOpen(!receiptsOpen)}>
        <span>{zh ? "出版社附件" : "Publisher files"}</span>
        <span className="brief-receipt-count">{receiptText}{blocked && (zh ? " · 需处理" : " · Needs attention")}</span><ChevronIcon />
      </button> : <span className="brief-no-files">{zh ? "本版无附件" : "No attachments in this version"}</span>}
    </header>
    <div id={receiptId} className="brief-receipt-list" hidden={!receiptsOpen || !files.length}>
      {receiptsOpen && <DeseretBriefFiles files={files} visible={false} locale={locale} receiptList />}
    </div>
    {hasOverview && overview && <section className="deseret-intake-summary">
      <h5>{zh ? "接单要点" : "Production at a glance"}</h5>
      {overview.facts.length > 0 && renderRows(overview.facts, true, "deseret-intake-facts")}
      {overview.checkPlatformSizes && <p>{zh
        ? "请核对每个平台对应的尺寸。资料里没有写明时，可要求出版社补充，例如 Website 1920×1080、Instagram 1080×1920。"
        : "Check the size for each platform. If the brief is unclear, request the missing details, for example Website 1920×1080 and Instagram 1080×1920."}</p>}
      {overview.missing.length > 0 && <>
        <h5>{zh ? "本版缺少的必填资料" : "Required information missing from this version"}</h5>
        <ul>{overview.missing.map((field, index) => <li key={index}>{field}</li>)}</ul>
      </>}
    </section>}
    {!sections.length && <p>{zh ? "本版尚无可展示的制作资料。" : "This version contains no production information to display."}</p>}
    {sections.map((section, index) => {
      const open = openSections[section.id] ?? (!hasOverview && index === 0);
      return <details key={section.id} open={open} onToggle={event => {
        const next = event.currentTarget.open;
        if (next !== open) setOpenSections(previous => ({ ...previous, [section.id]: next }));
      }}>
        <summary>{section.label}</summary>
        {renderRows(section.rows, open)}
      </details>;
    })}
  </section>;
}
