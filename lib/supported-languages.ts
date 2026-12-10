/** Production languages of AIGC language tasks. `name` is what a language task stores and what a HubSpot Ticket subject shows;
 * shared by the server (task creation, S3 Tickets) and the acceptance preview (iteration A, 2026-12-10). */
export const supportedLanguages = [
  { code: "en-US", name: "English (US)", zh: "英语（美国）", en: "English (US)" },
  { code: "en-GB", name: "English", zh: "英语（英国）", en: "English (UK)" },
  { code: "zh-CN", name: "Chinese", zh: "中文", en: "Chinese" },
  { code: "ms-MY", name: "Bahasa Melayu", zh: "马来语", en: "Bahasa Melayu" },
  { code: "th-TH", name: "Thai", zh: "泰语", en: "Thai" },
  { code: "id-ID", name: "Indonesian", zh: "印度尼西亚语", en: "Indonesian" },
  { code: "vi-VN", name: "Vietnamese", zh: "越南语", en: "Vietnamese" },
  { code: "ja-JP", name: "Japanese", zh: "日语", en: "Japanese" },
  { code: "ko-KR", name: "Korean", zh: "韩语", en: "Korean" },
  { code: "yue-HK", name: "Cantonese", zh: "粤语", en: "Cantonese" },
  { code: "es-ES", name: "Spanish", zh: "西班牙语", en: "Spanish" },
  { code: "pt-BR", name: "Portuguese", zh: "葡萄牙语", en: "Portuguese" },
  { code: "ar-SA", name: "Arabic", zh: "阿拉伯语", en: "Arabic" },
  { code: "zh-TW", name: "Chinese (Traditional)", zh: "繁体中文", en: "Chinese (Traditional)" },
  { code: "es-419", name: "Spanish (Latin America)", zh: "西班牙语（拉丁美洲）", en: "Spanish (Latin America)" },
  { code: "fr-FR", name: "French", zh: "法语", en: "French" },
  { code: "de-DE", name: "German", zh: "德语", en: "German" },
  { code: "it-IT", name: "Italian", zh: "意大利语", en: "Italian" },
  { code: "ar", name: "Arabic", zh: "阿拉伯语", en: "Arabic" },
  { code: "hi-IN", name: "Hindi", zh: "印地语", en: "Hindi" },
] as const;
