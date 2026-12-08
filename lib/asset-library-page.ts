type Row = Record<string, unknown>;
export const assetPageSize = 24;
export type AssetRowsPage = { items: Row[]; nextOffset: number | null };
export type AssetMemberPage = AssetRowsPage & { collection: Row; uploadFolders: Row[] };
export type SharedAssetPage = AssetRowsPage & { uploadFolders: Row[]; total: number; counts: Record<string, number> };

export function assetPageUrl(view: string, revision: string, values: Record<string, string | number> = {}) {
  const params = new URLSearchParams({view, revision});
  for (const [name, value] of Object.entries(values)) {
    if (value !== "" && value !== 0) params.set(name, String(value));
  }
  return "/api/platform/assets?" + params;
}
