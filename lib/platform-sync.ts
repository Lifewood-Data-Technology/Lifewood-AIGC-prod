/** A token acknowledges the platform snapshot read after observing that token. */
type CoreSnapshot = { coreToken?: string } | void;

export async function confirmPlatformToken(token: string, confirmed: {current:string}, refresh: () => Promise<CoreSnapshot>,
                                           current: () => boolean, stillRequested = () => true) {
  if (!token || token === confirmed.current) return;
  const snapshot = await refresh();
  if (current() && (snapshot?.coreToken || stillRequested())) {
    // The version can advance between the poll and the core snapshot.
    confirmed.current = snapshot?.coreToken || token;
  }
}

/** Only the authorization probe runs alongside a core read. An invalidation
 * during either request turns into one ordinary check when both have settled. */
export class WorkbenchPoll {
  private pending: {controller: AbortController; scopeOnly: boolean} | null = null;
  private authorization: {promise: Promise<void>; resolve: () => void} | null = null;
  private again = false;
  private closed = false;

  constructor(private coreBusy: () => boolean, private visible: () => boolean,
              private fetchState: (scopeOnly: boolean, signal: AbortSignal) => Promise<void>,
              private schedule: (delay: number) => void,
              private onScopeError?: () => void) {}

  get scopeCheck() { return this.authorization?.promise ?? null; }

  async waitForScope(signal: AbortSignal) {
    const check = this.scopeCheck;
    if (!check) return;
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, {once: true});
      void check.then(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      });
    });
    signal.throwIfAborted();
  }

  private releaseCandidate() {
    this.authorization?.resolve();
    this.authorization = null;
  }

  check = () => {
    if (this.closed || !this.visible()) return;
    const scopeOnly = this.coreBusy();
    if (this.pending && (!scopeOnly || this.pending.scopeOnly)) {
      this.again = true;
      return;
    }
    // A manual core read can start after an ordinary poll. Supersede that
    // request even if its transport ignores abort or its body is still stalled.
    this.pending?.controller.abort();
    this.again = scopeOnly;
    const controller = new AbortController();
    this.pending = {controller, scopeOnly};
    if (scopeOnly && !this.authorization) {
      let release!: () => void;
      const promise = new Promise<void>(resolve => { release = resolve; });
      this.authorization = {promise, resolve: release};
    }
    const check = this.fetchState(scopeOnly, controller.signal);
    const finish = (success: boolean) => {
      if (controller !== this.pending?.controller) return;
      this.pending = null;
      if (scopeOnly) {
        if (success || !this.coreBusy()) this.releaseCandidate();
        else this.onScopeError?.();
      }
      if (!this.closed) this.schedule(this.again && !this.coreBusy() ? 0 : 1500);
    };
    void check.then(() => finish(true), () => finish(false));
  };

  coreStarted() {
    // The preceding ordinary request may never reach its scheduling callback.
    if (!this.closed && this.pending && !this.pending.scopeOnly) this.schedule(1500);
  }

  coreSettled() {
    if (!this.pending?.scopeOnly) this.releaseCandidate();
    if (!this.closed && !this.pending) this.schedule(this.again ? 0 : 1500);
  }

  close() {
    this.closed = true;
    this.pending?.controller.abort();
    this.pending = null;
    this.releaseCandidate();
  }
}

/** A conflicting scope observed while a snapshot was being read takes
 * precedence, including the first observation before any workspace is shown. */
export class WorkspaceScope {
  token = "";
  revision = 0;

  observe(token: string) {
    const changed = Boolean(this.token && this.token !== token);
    this.token = token;
    this.revision++;
    return changed;
  }

  observePoll(token: string, startedAt: number, apply: (scopeChanged: boolean) => void) {
    if (this.revision !== startedAt) return false;
    apply(this.observe(token));
    return true;
  }

  accept(token: string, startedAt: number) {
    if (!token || (this.revision !== startedAt && this.token !== token)) {
      throw Error("Workspace scope changed during the read.");
    }
    return this.observe(token);
  }
}

/** The scope a displayed workspace was loaded under: its token, grant and counted records (GET /api/sync?view=scope-detail). */
export type HeldScope = {token: string; grant: string; items: ReadonlySet<string>};

export function heldScope(detail: unknown): HeldScope | null {
  const value = detail as {scopeToken?: unknown; grant?: unknown; items?: unknown} | null;
  if (!value || typeof value.scopeToken !== "string" || !value.scopeToken || typeof value.grant !== "string" || !value.grant ||
      !Array.isArray(value.items) || !value.items.every(item => typeof item === "string")) return null;
  return {token: value.scopeToken, grant: value.grant, items: new Set(value.items as string[])};
}

/** True only when the observed scope is exactly `next`, nothing but its record list differs from the held scope, and every
 * held record is still there: the scope gained records and took nothing away, so the displayed workspace holds nothing
 * the account may no longer see. Anything else (a permission or role change, a lost record, an unreadable answer, a
 * scope that changed again) is false, and the caller clears the workspace as before. */
export function scopeOnlyWidened(held: HeldScope | null, next: HeldScope | null, observedToken: string) {
  if (!held || !next || next.token !== observedToken || next.grant !== held.grant) return false;
  for (const item of held.items) if (!next.items.has(item)) return false;
  return true;
}

/** Polling remains available while a core download is running. Newer versions
 * are read after the active request and only the latest successful read is acknowledged. */
export function coreSyncReader(confirmed: { current: string }, read: () => Promise<CoreSnapshot>, current: () => boolean,
                               bootstrap?: Promise<string | undefined>) {
  let requested = "";
  let pending: Promise<void> | undefined;
  return (token: string) => {
    requested = token;
    if (!pending && (bootstrap || requested !== confirmed.current)) {
      pending = (async () => {
        if (bootstrap) {
          const initialToken = await bootstrap;
          bootstrap = undefined;
          if (!current()) return;
          if (initialToken) confirmed.current = initialToken;
        }
        let observed: string;
        do {
          observed = requested;
          await confirmPlatformToken(observed, confirmed, read, current, () => observed === requested);
        } while (current() && observed !== requested);
      })().finally(() => { pending = undefined; });
    }
    return pending ?? Promise.resolve();
  };
}
