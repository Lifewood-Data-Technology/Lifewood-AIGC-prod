/** Stable stored industry values and their Chinese labels, shared by the customer form and the HubSpot new-customer form.
 * The server accepts exactly these values (db/backend.ts customerIndustries). */
export const customerIndustryOptions = [
  ["FMCG", "快消"],
  ["Retail", "零售"],
  ["Technology", "科技"],
  ["Automotive", "汽车"],
  ["Food & Beverage", "食品与饮料"],
  ["Media & Entertainment", "媒体与娱乐"],
  ["Financial Services", "金融服务"],
  ["Healthcare", "医疗健康"],
  ["Education", "教育"],
  ["Other", "其他"],
] as const;
