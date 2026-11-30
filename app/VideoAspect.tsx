export function VideoAspect({value, source, locale}: {value: unknown; source?: unknown; locale: "zh" | "en"}) {
  const zh = locale === "zh";
  const text = typeof value === "string" && value.trim() ? value : zh ? "未指定" : "Not specified";
  return <span className="video-aspect">
    <span className="video-aspect-value">{text}</span>
    {(source === "deseret" || source === "deseret_pending") && <small>{zh ? "来源：Deseret" : "Source: Deseret"}</small>}
    {source === "deseret_pending" && <small>{zh ? "画幅待确认" : "Aspect ratio pending confirmation"}</small>}
    {source === "pending" && <small>{zh ? "待确认" : "Pending confirmation"}</small>}
  </span>;
}
