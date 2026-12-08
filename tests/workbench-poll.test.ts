import assert from "node:assert/strict";
import test from "node:test";
import { coreSyncReader, WorkbenchPoll, WorkspaceScope } from "../lib/platform-sync";
import { PlatformFilesCache } from "../lib/platform-files-cache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const drain = () => new Promise<void>(resolve => setImmediate(resolve));

for (const fails of [false, true]) {
  test(`in-flight events coalesce across a ${fails ? "failed" : "successful"} slow core read`, async () => {
    const core = deferred<void>(), probe = deferred<void>();
    let busy = true, scheduled: number | undefined;
    const views: string[] = [];
    const queue = new WorkbenchPoll(() => busy, () => true, async scopeOnly => {
      views.push(scopeOnly ? "scope" : "all");
      if (scopeOnly) await probe.promise;
    }, delay => { scheduled = delay; });
    void core.promise.finally(() => { busy = false; queue.coreSettled(); }).catch(() => {});
    queue.check();
    queue.check();
    queue.check();
    assert.deepEqual(views, ["scope"]);
    assert.ok(queue.scopeCheck);
    probe.resolve();
    await drain();
    assert.equal(scheduled, 1500);
    if (fails) core.reject(Error("core failed"));
    else core.resolve();
    await drain();
    assert.equal(scheduled, 0);
    queue.check();
    await drain();
    assert.deepEqual(views, ["scope", "all"]);
    assert.equal(scheduled, 1500);
  });
}

test("when a check finishes last, its events trigger one recheck; a closed tab cannot schedule it", async () => {
  for (const closed of [false, true]) {
    const probe = deferred<void>();
    let busy = true;
    const delays: number[] = [];
    const queue = new WorkbenchPoll(() => busy, () => true, () => probe.promise, delay => delays.push(delay));
    queue.check();
    if (closed) queue.close();
    busy = false;
    queue.coreSettled();
    assert.deepEqual(delays, []);
    probe.reject(Error("offline"));
    await drain();
    assert.deepEqual(delays, closed ? [] : [0]);
  }
});

test("the core watchdog preempts a stalled ordinary poll and ignores its late response and timer", async () => {
  const ordinary = deferred<void>(), probe = deferred<void>();
  let busy = false;
  let applied = 0;
  const delays: number[] = [];
  const started: {scopeOnly: boolean; signal: AbortSignal}[] = [];
  const queue = new WorkbenchPoll(() => busy, () => true, async (scopeOnly, signal) => {
    started.push({scopeOnly, signal});
    await (scopeOnly ? probe.promise : ordinary.promise);
    if (!signal.aborted) applied++;
  }, delay => delays.push(delay));
  queue.check();
  busy = true;
  queue.coreStarted();
  assert.deepEqual(delays, [1500], "a new timer runs even though the ordinary request has not settled");
  assert.equal(queue.scopeCheck, null, "a fast manual read can publish before the watchdog is due");
  queue.check();
  assert.deepEqual(started.map(check => check.scopeOnly), [false, true]);
  assert.equal(started[0].signal.aborted, true);
  const checking = queue.scopeCheck;
  assert.ok(checking);
  ordinary.resolve();
  await drain();
  assert.equal(applied, 0);
  assert.equal(queue.scopeCheck, checking);
  assert.deepEqual(delays, [1500]);
  probe.resolve();
  await checking;
  assert.equal(applied, 1);
  busy = false;
  queue.coreSettled();
  assert.deepEqual(delays, [1500, 1500, 0]);
});

test("a late ordinary scope/file token cannot evict the newer manual snapshot or its hot file cache", async () => {
  const scope = new WorkspaceScope();
  const old = deferred<void>();
  const delays: number[] = [];
  const files = new PlatformFilesCache(async () => ({folders: [{id: "current-file"}], fileRecords: [], fileVersions: []}),
    async () => ({folders: [], nextOffset: null}));
  scope.observe("A");
  files.prime("A", "file-A");
  let displayed = "A", confirmed = "core-A", busy = false;
  const queue = new WorkbenchPoll(() => busy, () => true, async () => {
    const startedAt = scope.revision;
    await old.promise;
    const accepted = scope.observePoll("A", startedAt, changed => {
      files.observe("A", "file-A");
      if (changed) { displayed = ""; confirmed = ""; }
    });
    if (!accepted) queue.check();
  }, delay => delays.push(delay));
  queue.check();
  busy = true;
  queue.coreStarted();
  scope.accept("B", scope.revision);
  displayed = "B";
  confirmed = "core-B";
  files.observe("B", "file-B");
  const warmed = await files.details.read();
  busy = false;
  queue.coreSettled();
  old.resolve();
  await drain();
  assert.deepEqual([scope.token, displayed, confirmed], ["B", "B", "core-B"]);
  assert.equal(files.details.snapshot().data, warmed);
  assert.equal(delays.at(-1), 0);
});

for (const revoke of [false, true]) test("a decoded candidate survives transient probe failures until " +
  (revoke ? "revocation discards it" : "a successful lightweight retry grants publication"), async () => {
  const probes = [deferred<void>(), deferred<void>(), deferred<void>()];
  let requests = 0, errors = 0, publishes = 0;
  const delays: number[] = [];
  const core = new AbortController();
  const queue = new WorkbenchPoll(() => true, () => true, async scopeOnly => {
    assert.equal(scopeOnly, true);
    const index = requests++;
    await probes[index].promise;
    if (revoke && index === 2) core.abort();
  }, delay => delays.push(delay), () => errors++);
  queue.check();
  const pending = queue.waitForScope(core.signal).then(() => publishes++);
  const outcome = revoke ? assert.rejects(pending, /abort/i) : pending;
  for (let i = 0; i < 2; i++) {
    probes[i].reject(Error("scope unavailable"));
    await drain();
    assert.ok(queue.scopeCheck, "a failed probe keeps the decoded candidate pending");
    assert.equal(publishes, 0);
    assert.equal(delays.at(-1), 1500);
    queue.check();
  }
  probes[2].resolve();
  await outcome;
  assert.deepEqual([requests, errors, publishes], [3, 2, revoke ? 0 : 1]);
});

test("bootstrap cannot publish an old scope after the first probe; a late body cannot undo a later revocation", () => {
  const scope = new WorkspaceScope();
  const initial = scope.revision;
  scope.observe("restricted");
  assert.throws(() => scope.accept("old-private", initial), /scope changed/);
  scope.accept("restricted", initial);
  const beforeRevocation = scope.revision;
  assert.equal(scope.observe("revoked"), true);
  assert.throws(() => scope.accept("restricted", beforeRevocation), /scope changed/);
  assert.equal(scope.token, "revoked");
  assert.equal(scope.accept("revoked", scope.revision), false);
});

test("a newer version in the core body satisfies a concurrent invalidation without a second read", async () => {
  const response = deferred<{ coreToken: string }>();
  const confirmed = { current: "v1" };
  let reads = 0;
  const update = coreSyncReader(confirmed, () => { reads++; return response.promise; }, () => true);
  const first = update("v2");
  update("v3");
  response.resolve({ coreToken: "v3" });
  await first;
  await update("v3");
  assert.equal(confirmed.current, "v3");
  assert.equal(reads, 1);
});
