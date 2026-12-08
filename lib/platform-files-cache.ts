import { FolderThumbnails } from "./folder-thumbnails";

type Row = Record<string, unknown>;
export type FileDetails = { folders: Row[]; fileRecords: Row[]; fileVersions: Row[] };
export type DirectoryPage = { folders: Row[]; nextOffset: number | null };
export type FolderPage = DirectoryPage & {
  breadcrumbs: Row[]; fileRecords: Row[]; uploadFolders: Row[];
  nextUploadOffset?: number | null;
  prefetched?: { folderId: string; page: FolderPage }[];
};
export type VersionPage = { fileVersions: Row[]; nextOffset: number | null };
const directoryUrl = "/api/platform/files?view=directory&offset=";
export function folderPageUrl(query: Record<string, string>) {
  const params = new URLSearchParams({ view: "children" });
  for (const key of ["folder", "project", "library", "client", "language", "code", "q", "filter", "offset", "uploadOffset"]) {
    if (query[key] && !(key === "offset" && query[key] === "0")) params.set(key, query[key]);
  }
  return `/api/platform/files?${params}`;
}
export class FileReadError extends Error {
  constructor(readonly status: number) { super("File data unavailable."); }
}
type Snapshot<T> = { status: "idle" | "loading" | "ready" | "error"; data?: T; httpStatus?: number };

export class ScopedRead<T> {
  private state: Snapshot<T> = { status: "idle" };
  private listeners = new Set<() => void>();
  private consumers = 0;
  private controller?: AbortController;
  private pending?: Promise<T>;

  constructor(private fetchData: (signal: AbortSignal) => Promise<T>) {}

  get observed() { return Boolean(this.consumers || this.listeners.size); }
  get inUse() { return Boolean(this.pending || this.observed); }
  snapshot = () => this.state;
  subscribe = (callback: () => void) => {
    this.listeners.add(callback);
    return () => { this.listeners.delete(callback); };
  };
  private publish(state: Snapshot<T>) {
    this.state = state;
    this.listeners.forEach(listener => listener());
  }
  retain = () => {
    this.consumers++;
    void this.read().catch(() => {});
    return () => { this.consumers--; };
  };
  seed(data: T) {
    if (!this.pending && this.state.status === "idle") this.publish({ status: "ready", data });
  }
  read = (): Promise<T> => {
    if (this.pending) return this.pending;
    if (this.state.status === "ready") return Promise.resolve(this.state.data!);
    const controller = new AbortController();
    this.controller = controller;
    const pending = this.fetchData(controller.signal).then(data => {
      controller.signal.throwIfAborted();
      this.publish({ status: "ready", data });
      return data;
    }).catch(error => {
      if (!controller.signal.aborted) {
        const httpStatus = error instanceof FileReadError ? error.status : undefined;
        this.publish({ data: httpStatus === 403 || httpStatus === 404 ? undefined : this.state.data, status: "error", httpStatus });
      }
      throw error;
    }).finally(() => {
      if (this.controller === controller) this.pending = undefined;
    });
    this.pending = pending;
    this.publish({ ...this.state, status: "loading" });
    return pending;
  };
  invalidate(clear = false, reload = true) {
    this.controller?.abort();
    this.controller = undefined;
    this.pending = undefined;
    this.publish({ status: "idle", data: clear ? undefined : this.state.data });
    if (reload && this.consumers) void this.read().catch(() => {});
  }
}

/** The workspace owns this instance; reads never survive an account change. */
export class PlatformFilesCache {
  readonly thumbnails = new FolderThumbnails();
  readonly details: ScopedRead<FileDetails>;
  private resources = new Map<string, ScopedRead<unknown>>();
  private token = "";
  private scope = "";
  private active = true;
  private requested = false;

  constructor(readDetails: (signal: AbortSignal) => Promise<FileDetails>,
              private readPage: (offset: number, signal: AbortSignal) => Promise<DirectoryPage>,
              private readResource?: <T>(url: string, signal: AbortSignal) => Promise<T>) {
    this.details = new ScopedRead(signal => this.request(() => readDetails(signal)));
  }
  private request<T>(load: () => Promise<T>) {
    if (!this.active) return Promise.reject(new Error("Workspace closed."));
    this.requested = true;
    return load();
  }
  get needsFilesToken() { return this.requested; }

  resource<T>(url: string): ScopedRead<T> {
    let entry = this.resources.get(url);
    if (!entry) {
      entry = new ScopedRead(signal => this.request(async () => {
        if (url.startsWith(directoryUrl)) return this.readPage(Number(url.slice(directoryUrl.length)),signal);
        if (!this.readResource) throw Error("Missing workspace reader.");
        const data = await this.readResource<unknown>(url, signal);
        signal.throwIfAborted();
        if (url.startsWith("/api/platform/files?view=children")) {
          const page = data as FolderPage;
          if (!Array.isArray(page.folders) || !Array.isArray(page.breadcrumbs) || !Array.isArray(page.fileRecords)) throw Error("Invalid folder page.");
          for (const child of page.prefetched ?? []) this.resource<FolderPage>(folderPageUrl({ folder: child.folderId })).seed(child.page);
        }
        return data;
      }));
    } else {
      this.resources.delete(url);
    }
    this.resources.set(url, entry);
    // Keep recently visited folders hot while dropping old, unobserved searches.
    if (this.resources.size > 96) {
      for (const [key, candidate] of this.resources) {
        if (key !== url && !candidate.inUse) {
          this.resources.delete(key);
          candidate.invalidate(true, false);
          if (this.resources.size <= 96) break;
        }
      }
    }
    return entry as ScopedRead<T>;
  }

  directory(offset: number) {
    return this.resource<DirectoryPage>(directoryUrl+offset);
  }
  prime(scope: string, token: string) {
    // A concurrent poll may already have observed a newer version.
    if (!this.token) this.observe(scope, token);
  }
  observe(scope: string, token?: string) {
    const revoked = Boolean(this.scope && this.scope !== scope);
    if (revoked || (token && this.token !== token)) this.invalidate(revoked || !this.scope);
    if (revoked) this.token = "";
    this.scope = scope;
    if (token) this.token = token;
    return revoked;
  }
  open() {
    if (this.active) return;
    this.active = true;
    this.invalidate(true);
  }
  close() {
    this.active = false;
    this.invalidate(true, false);
  }
  invalidate(clear = false, reload = true) {
    this.thumbnails.clear();
    this.details.invalidate(clear, reload);
    for (const [url, resource] of [...this.resources]) {
      if (!resource.observed) this.resources.delete(url);
      resource.invalidate(clear || !resource.observed, reload);
    }
  }
}
