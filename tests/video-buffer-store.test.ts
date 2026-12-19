import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, it, type TestContext } from "node:test";
import { openVideoBuffer, releaseVideoBuffers, type VideoBuffer } from "../lib/video-buffer-client.ts";
import { useBufferedVideo } from "../app/useBufferedVideo.ts";
import { runInNewContext } from "node:vm";
import { VideoBufferStore, videoBlockSize, videoReplacements, videoSlowMs, videoSpanBlocks, videoStallMs, videoWarmBlocks } from "../lib/video-buffer-store.ts";
import { VideoBlockCache } from "../lib/video-cache-policy.ts";

const url = "https://bucket.s3.ap-southeast-1.wasabisys.com/video.mp4?sig=1";
const realFetch = globalThis.fetch;
const MiB = 1024 * 1024;
const byteAt = (position: number) => position % 251;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 5000) { for (const end = Date.now() + ms; !check() && Date.now() < end;) await delay(10); return check(); }

type Call = { start: number; end: number; at: number };
/** A fake Wasabi: answers each Range request after `latency` ms, in 256 KiB chunks. */
function fakeWasabi(size: number, options: { latency?: number; etag?: (call: number) => string; status?: (call: Call, index: number) => number; mime?: string; truncate?: boolean; hang?: (call: Call, index: number) => "headers" | "body" | false; pace?: number; slow?: (call: Call) => { latency?: number; pace?: number } | undefined; chunkSize?: (call: Call) => number } = {}) {
  const calls: Call[] = [];
  let open = 0, maxOpen = 0;
  globalThis.fetch = (async (_input: string, init: { headers: { Range: string }; signal: AbortSignal }) => {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range)!;
    const call = { start: Number(a), end: Math.min(Number(b), size - 1), at: Date.now() }, index = calls.push(call) - 1;
    open++; maxOpen = Math.max(maxOpen, open);
    let closed = false;
    const done = () => { if (!closed) { closed = true; open--; } };
    try {
      const slow = options.slow?.(call);
      await delay(slow?.latency ?? options.latency ?? 5);
      const hang = options.hang?.(call, index);
      // A stuck connection: nothing more arrives until the reader gives up on it.
      const stuck = () => new Promise<never>((_, reject) => { if (init.signal.aborted) reject(Error("aborted")); init.signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }); });
      if (hang === "headers") await stuck();
      const status = options.status?.(call, index) ?? 206;
      if (status !== 206) { done(); return new Response(null, { status }); }
      const length = call.end - call.start + 1 - (options.truncate ? 100 : 0);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({ async pull(controller) {
        if (init.signal.aborted) { done(); controller.error(Error("aborted")); return; }
        if (hang === "body" && sent > 0) { try { await stuck(); } catch { done(); controller.error(Error("aborted")); return; } }
        const count = Math.min(options.chunkSize?.(call) ?? 256 * 1024, length - sent);
        if (count <= 0) { done(); controller.close(); return; }
        const chunk = new Uint8Array(count);
        for (let i = 0; i < count; i++) chunk[i] = byteAt(call.start + sent + i);
        sent += count; controller.enqueue(chunk);
        await delay(slow?.pace ?? options.pace ?? 0);
      }, cancel: done });
      return new Response(body, { status: 206, headers: { "content-range": `bytes ${call.start}-${call.end}/${size}`, "content-type": options.mime ?? "video/mp4", etag: options.etag?.(index) ?? '"same"' } });
    } catch (error) { done(); throw error; }
  }) as unknown as typeof fetch;
  return { calls, maxOpen: () => maxOpen, idle: () => open === 0 };
}
function store(cacheMiB = 256) {
  const states: string[] = [];
  const value = new VideoBufferStore({ url, expiresAt: Date.now() + 110000 }, async () => ({ url, expiresAt: Date.now() + 110000 }), state => states.push(state), () => {}, { cache: new VideoBlockCache(cacheMiB * MiB) });
  return { value, states };
}
async function readAll(response: Response) { return new Uint8Array(await response.arrayBuffer()); }
const blockOf = (position: number) => Math.floor(position / videoBlockSize);

afterEach(() => { globalThis.fetch = realFetch; });

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

describe("concurrent preview regressions", () => {
  it("drains even when a second preview pins a block in the shared cache", async t => {
    const cache = new VideoBlockCache(32 * MiB);
    function preview() {
      const value = new VideoBufferStore({ url, expiresAt: Date.now() + 110000 }, async () => null, () => {}, () => {}, { cache });
      t.after(() => value.close());
      return value;
    }
    fakeWasabi(videoBlockSize);
    const other = preview();
    await other.open(); await other.fill();
    // Bound the reproduction even if prefetch repeatedly replaces its own eldest block.
    const wasabi = fakeWasabi(cache.limit, { status: (_, i) => i >= 10 ? 403 : 206 });
    const value = preview();
    await value.open(); await value.fill();
    assert.equal(wasabi.calls.length, 8);
    assert.equal(cache.residentBytes, cache.limit);
    assert.equal((await value.response(null, "HEAD")).status, 200);
  });

  it("preserves partial and the retry cap until Continue loading, even as another lane finishes", async t => {
    const { value, states } = store();
    t.after(() => value.close());
    let outage = true;
    const wasabi = fakeWasabi(12 * MiB, { status: call => outage && call.start === 4 * MiB ? 503 : 206 });
    const fetchRange = globalThis.fetch;
    const hold = Promise.withResolvers<void>();
    globalThis.fetch = async (input, init) => {
      if (new Headers(init?.headers).get("range")?.startsWith(`bytes=${8 * MiB}-`)) await hold.promise;
      return fetchRange(input, init);
    };
    await value.open();
    const filling = value.fill();
    const read = readAll(await value.response(`bytes=${4 * MiB}-${4 * MiB}`));
    await assert.rejects(read);
    assert.equal(states.at(-1), "partial");
    hold.resolve();
    await filling;
    assert.equal(wasabi.calls.filter(call => call.start === 4 * MiB).length, 3);
    assert.equal(states.at(-1), "partial");
    assert.ok(!states.slice(states.indexOf("partial") + 1).includes("buffering"));
    outage = false;
    await value.fill();
    assert.equal(states.at(-1), "complete");
  });

  it("makes room for seeks while the initial span and both lanes are still streaming", async t => {
    const { value } = store();
    t.after(() => value.close());
    const active = new Set<number>();
    let peak = 0;
    globalThis.fetch = async (_, init) => {
      const range = new Headers(init?.headers).get("range")!;
      const start = Number(range.slice(6).split("-")[0]);
      active.add(start);
      peak = Math.max(peak, active.size);
      const body = new ReadableStream({ start(controller) {
        init!.signal!.addEventListener("abort", () => { active.delete(start); controller.error(Error("aborted")); });
        controller.enqueue(new Uint8Array(videoBlockSize));
      } });
      return new Response(body, { status: 206, headers: { "content-type": "video/mp4", "content-range": range.replace("=", " ") + "/" + 64 * MiB } });
    };
    await value.open();
    const filling = value.fill();
    for (const start of [32 * MiB, 48 * MiB]) {
      const read = readAll(await value.response(`bytes=${start}-${start}`));
      await turn();
      assert.ok(active.has(start));
      assert.equal((await read).length, 1);
    }
    assert.ok(peak <= 3, `saw ${peak} simultaneous requests`);
    value.close(); await filling;
    assert.equal(active.size, 0);
  });

  it("starts a queued seek when a competing reader cancels without delivering a byte", async t => {
    const { value } = store();
    t.after(() => value.close());
    const warm = fakeWasabi(64 * MiB);
    await value.open();
    assert.ok(await until(warm.idle));
    const starts: number[] = [];
    globalThis.fetch = (_, init) => new Promise((_, reject) => {
      starts.push(Number(new Headers(init?.headers).get("range")!.slice(6).split("-")[0]));
      init!.signal!.addEventListener("abort", () => reject(Error("aborted")));
    });
    const readers = [];
    const reads = [];
    for (const start of [16, 24, 32, 40]) {
      const reader = (await value.response(`bytes=${start * MiB}-`)).body!.getReader();
      readers.push(reader);
      reads.push(reader.read().catch(() => null));
    }
    await turn();
    assert.ok(!starts.includes(40 * MiB));
    await readers[1].cancel();
    await turn();
    assert.ok(starts.includes(40 * MiB));
    value.close();
    await Promise.all(reads);
  });

  it("waits for prefetch to drain when fill starts with all slots serving readers", async t => {
    const { value, states } = store();
    t.after(() => value.close());
    const wasabi = fakeWasabi(40 * MiB);
    await value.open();
    assert.ok(await until(wasabi.idle));
    const responses = await Promise.all([12, 20, 28].map(start => value.response(`bytes=${start * MiB}-${start * MiB}`)));
    const reads = responses.map(readAll);
    await turn();
    await Promise.all([value.fill(), ...reads]);
    assert.equal(states.at(-1), "complete");
    assert.ok(wasabi.idle());
  });

  it("drains on close during shared renewal and ignores its late result", async () => {
    const renewal = Promise.withResolvers<{ url: string; expiresAt: number }>();
    const states: string[] = [];
    const wasabi = fakeWasabi(24 * MiB);
    const value = new VideoBufferStore({ url, expiresAt: Date.now() + 110000 }, () => renewal.promise, state => states.push(state));
    await value.open();
    assert.ok(await until(wasabi.idle));
    value.renew({ url, expiresAt: Date.now() + 3000 });
    let drained = false;
    const filling = value.fill().then(() => { drained = true; });
    await turn();
    value.close();
    const count = wasabi.calls.length;
    await turn();
    const drainedBeforeRenewal = drained;
    renewal.resolve({ url, expiresAt: Date.now() + 110000 });
    await filling; await turn();
    assert.equal(drainedBeforeRenewal, true);
    assert.equal(wasabi.calls.length, count);
    assert.ok(!states.includes("failed"));
  });

  it("never retries an inverted range if the stream errors after its last byte", async t => {
    const { value, states } = store();
    t.after(() => value.close());
    const ranges: string[] = [];
    globalThis.fetch = async (_, init) => {
      const range = new Headers(init?.headers).get("range")!;
      ranges.push(range);
      if (!range.startsWith("bytes=0-")) return new Response(null, { status: 416 });
      const body = new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([42])); },
        pull(controller) { if (ranges.length === 1) controller.error(Error("interrupted")); else controller.close(); }
      });
      return new Response(body, { status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 0-0/1" } });
    };
    await value.open(); await value.fill();
    assert.equal(states.at(-1), "complete");
    assert.ok(ranges.every(range => range.startsWith("bytes=0-")), ranges.join(", "));
    assert.deepEqual([...await readAll(await value.response(null))], [42]);
  });

  it("keeps the worker pull alive through two stalls and the final attempt", async () => {
    let pullDeadline = 0;
    const port1 = { onmessage: (() => {}) as (event: { data: unknown }) => void, postMessage() {}, close() {} };
    const origin = "https://preview.example";
    const client = { url: origin, postMessage() { port1.onmessage({ data: { status: 206 } }); } };
    const worker = readFileSync(new URL("../public/lifewood-video-worker.js", import.meta.url), "utf8");
    const media = runInNewContext(worker + "\nmedia", {
      self: { addEventListener() {}, location: { origin }, clients: { get: () => client } },
      URL, Headers, Response, ReadableStream, ArrayBuffer, Uint8Array,
      MessageChannel: class { port1 = port1; port2 = {}; },
      setTimeout(_: unknown, ms: number) { pullDeadline = ms; }, clearTimeout() {}
    });
    const response = await media({ clientId: "page", request: { method: "GET", headers: new Headers() } }, "a".repeat(32));
    const reader = response.body!.getReader();
    const read = reader.read();
    await turn();
    port1.onmessage({ data: { bytes: new Uint8Array([42]).buffer } });
    assert.equal((await read).value![0], 42);
    await reader.cancel();
    assert.ok(pullDeadline > 3 * 30000 + 500 + 1500, `worker timed out at ${pullDeadline} ms`);
    const replacements = videoReplacements * (2 * videoSlowMs + 250);
    assert.ok(pullDeadline > replacements + 3 * videoStallMs + 500 + 1500, `worker timed out at ${pullDeadline} ms with replacements`);
  });
});

describe("video buffer reads from Wasabi", () => {
  it("reads a whole file in spans of several blocks, two background lanes at a time", async () => {
    const size = 20 * MiB + 1234, wasabi = fakeWasabi(size), { value, states } = store();
    await value.open(); await value.fill();
    const blocks = Math.ceil(size / videoBlockSize);
    assert.ok(wasabi.calls.length <= Math.ceil(blocks / videoSpanBlocks) + 2, `${wasabi.calls.length} requests for ${blocks} blocks`);
    assert.ok(wasabi.calls.every(call => call.end - call.start + 1 <= videoSpanBlocks * videoBlockSize));
    assert.ok(wasabi.maxOpen() <= 3, `at most 3 requests open, saw ${wasabi.maxOpen()}`);
    assert.ok(wasabi.maxOpen() >= 2, "background reads run in parallel");
    assert.equal(states.at(-1), "complete");
    const bytes = await readAll(await value.response(`bytes=${10 * MiB - 7}-${10 * MiB + 9}`));
    assert.deepEqual([...bytes], Array.from({ length: 17 }, (_, i) => byteAt(10 * MiB - 7 + i)));
    value.close();
  });

  it("is faster than one block per request when each request waits for the provider", async () => {
    const size = 12 * MiB, wasabi = fakeWasabi(size, { latency: 60 }), { value } = store();
    const started = Date.now(); await value.open(); await value.fill();
    // One 512 KiB block per request, one at a time, waits 24 x 60 ms = 1.44 s at least.
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    assert.ok(wasabi.calls.length <= 5);
    value.close();
  });

  it("prefetches only the first seconds when a preview opens, the rest when it plays", async () => {
    const size = 40 * MiB, wasabi = fakeWasabi(size), { value } = store();
    await value.open(); await delay(150);
    const furthest = Math.max(...wasabi.calls.map(call => blockOf(call.end)));
    assert.ok(furthest < videoWarmBlocks + videoSpanBlocks, `warm read reached block ${furthest}`);
    await value.fill();
    assert.equal(Math.max(...wasabi.calls.map(call => blockOf(call.end))), Math.ceil(size / videoBlockSize) - 1);
    value.close();
  });

  it("serves the playing position at once, without waiting behind prefetch", async () => {
    const size = 60 * MiB, wasabi = fakeWasabi(size, { latency: 40 }), { value } = store();
    await value.open(); void value.fill(); await delay(10);
    const far = 50 * MiB, asked = Date.now();
    const bytes = await readAll(await value.response(`bytes=${far}-${far + 99}`));
    assert.equal(bytes[0], byteAt(far));
    const call = wasabi.calls.find(item => item.start <= far && item.end >= far)!;
    assert.ok(call.at - asked < 30, "the request for the playing position started at once");
    value.close();
  });

  it("after a seek, prefetches from the new position instead of from the start", async () => {
    const size = 60 * MiB, wasabi = fakeWasabi(size, { latency: 20 }), { value } = store();
    await value.open(); void value.fill(); await delay(5);
    const seek = 40 * MiB; await readAll(await value.response(`bytes=${seek}-${seek + 10}`));
    const before = wasabi.calls.length;
    assert.ok(await until(() => wasabi.calls.length >= before + 2), "prefetch went on after the seek");
    const next = wasabi.calls.slice(before, before + 2).map(call => blockOf(call.start));
    assert.ok(next.every(index => index > blockOf(seek)), `prefetch after the seek read blocks ${next.join(",")}`);
    value.close();
  });

  it("retries a failed read of the playing position and keeps playing", async () => {
    const size = 40 * MiB, at = 30 * MiB;
    let failed = false;
    const wasabi = fakeWasabi(size, { status: call => { if (!failed && call.start === at) { failed = true; return 503; } return 206; } });
    const { value, states } = store();
    await value.open();
    const bytes = await readAll(await value.response(`bytes=${at}-${at + 3}`));
    assert.deepEqual([...bytes], [0, 1, 2, 3].map(i => byteAt(at + i)));
    assert.ok(states.includes("retrying"));
    assert.ok(!states.includes("failed"));
    assert.ok(wasabi.calls.filter(call => call.start === at).length >= 2);
    value.close();
  });

  it("stops with an error, not other bytes, when the file changes while it is read", async () => {
    const size = 8 * MiB;
    fakeWasabi(size, { etag: index => index === 0 ? '"one"' : '"two"' });
    const { value, states } = store();
    await value.open();
    await assert.rejects(readAll(await value.response(`bytes=${7 * MiB}-${7 * MiB + 3}`)));
    assert.ok(states.includes("failed"));
  });

  it("refuses a body shorter than the range it answers, and anything not a video", async () => {
    fakeWasabi(4 * MiB, { truncate: true });
    // The first block is whole and is served; the span then fails and closes the preview.
    const short = store(); await short.value.open();
    assert.ok(await until(() => short.states.includes("failed")));
    assert.equal((await short.value.response(`bytes=${4 * MiB - 10}-${4 * MiB - 1}`)).status, 410);
    fakeWasabi(4 * MiB, { mime: "text/html" });
    const page = store(); await assert.rejects(page.value.open());
  });

  it("keeps a file larger than the cache to a window ahead of the playing position", async () => {
    const size = 40 * MiB, wasabi = fakeWasabi(size), { value } = store(32);
    await value.open(); await value.fill();
    const furthest = Math.max(...wasabi.calls.map(call => blockOf(call.end)));
    assert.ok(furthest < 32 * MiB / videoBlockSize, `read up to block ${furthest} of ${size / videoBlockSize}`);
    value.close();
  });

  it("reads a file shorter than one span with a single request", async () => {
    const size = 700 * 1024 + 3, wasabi = fakeWasabi(size), { value, states } = store();
    await value.open(); await value.fill();
    assert.equal(wasabi.calls.length, 1);
    assert.equal(states.at(-1), "complete");
    const bytes = await readAll(await value.response(null));
    assert.equal(bytes.byteLength, size);
    assert.equal(bytes[size - 1], byteAt(size - 1));
    value.close();
  });
});

describe("a stuck Wasabi connection", () => {
  it("allows five seconds of silence from the last byte on a lone read", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
    const wasabi = fakeWasabi(MiB, { latency: 3000, pace: 3000 });
    const { value } = store();
    t.after(() => value.close());
    const opened = Promise.allSettled([value.open()]);
    await turn();
    // Half of block zero arrives at 3 s and the rest at 6 s.
    for (let elapsed = 0; elapsed < 6000; elapsed += 250) {
      t.mock.timers.tick(250);
      await turn();
    }
    assert.equal(wasabi.calls.length, 1);
    assert.equal((await opened)[0].status, "fulfilled");
  });

  it("starts a new wait after cancellation between watchdog ticks", async t => {
    const size = 8 * MiB + 1;
    const { value } = store();
    t.after(() => value.close());
    const warm = fakeWasabi(size);
    await value.open();
    assert.ok(await until(warm.idle));
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
    const wasabi = fakeWasabi(size, { hang: () => "headers" });
    const tail = async () => (await value.response("bytes=-1")).body!.getReader();
    const first = await tail();
    const read = first.read();
    await turn();
    for (let elapsed = 0; elapsed < 4750; elapsed += 250) {
      t.mock.timers.tick(250);
      await turn();
    }
    await first.cancel();
    await read;
    const second = await tail();
    const next = second.read();
    await turn();
    t.mock.timers.tick(500);
    await turn();
    await second.cancel();
    await next;
    assert.equal(wasabi.calls.length, 1);
  });

  it("does not charge an overlapping reader for a cancelled reader's wait", async t => {
    const size = 8 * MiB + 1;
    const { value } = store();
    t.after(() => value.close());
    const warm = fakeWasabi(size);
    await value.open();
    assert.ok(await until(warm.idle));
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
    const wasabi = fakeWasabi(size, { latency: 5500 });
    const first = (await value.response("bytes=-1")).body!.getReader();
    const pending = first.read();
    await turn();
    t.mock.timers.tick(4750);
    await turn();
    const second = Promise.allSettled([readAll(await value.response("bytes=-1"))]);
    await turn();
    await first.cancel();
    await pending;
    t.mock.timers.tick(500);
    await turn();
    t.mock.timers.tick(250);
    await turn();
    t.mock.timers.tick(10);
    await turn();
    assert.equal(wasabi.calls.length, 1);
    assert.deepEqual(await second, [{ status: "fulfilled", value: new Uint8Array([byteAt(size - 1)]) }]);
  });

  it("replaces a silent prefetch five seconds after a seek into a later block of that span", async t => {
    const size = 12 * MiB, target = 11 * MiB;
    const { value } = store();
    t.after(() => value.close());
    const warm = fakeWasabi(size);
    await value.open();
    assert.ok(await until(warm.idle));
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
    const wasabi = fakeWasabi(size, { hang: (_, index) => index === 0 ? "headers" : false });
    const filling = value.fill();
    await turn();
    t.mock.timers.tick(4000);
    await turn();
    const read = Promise.allSettled([readAll(await value.response(`bytes=${target}-${target}`))]);
    await turn();
    t.mock.timers.tick(4750);
    await turn();
    assert.deepEqual(wasabi.calls.map(call => call.start), [8 * MiB]);
    t.mock.timers.tick(500);
    await turn();
    assert.deepEqual(wasabi.calls.map(call => call.start), [8 * MiB, 8 * MiB]);
    for (let i = 0; i <= 2 * videoSpanBlocks; i++) {
      t.mock.timers.tick(10);
      await turn();
    }
    await filling;
    assert.deepEqual(await read, [{ status: "fulfilled", value: new Uint8Array([byteAt(target)]) }]);
  });

  it("keeps a read that trickles behind two faster reads that already finished", async t => {
    const size = 8 * MiB + 3 * videoBlockSize;
    const { value } = store();
    t.after(() => value.close());
    const warm = fakeWasabi(size);
    await value.open();
    assert.ok(await until(warm.idle));
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
    // Descending seeks claim one block each. The last read trickles 96 KiB at a time
    // while both others finish; it keeps delivering, so it is never replaced.
    const offsets = [2, 1, 0].map(i => 8 * MiB + i * videoBlockSize);
    const wasabi = fakeWasabi(size, { latency: 500, pace: 1750, chunkSize: call => call.start === offsets[2] ? 96 * 1024 : videoBlockSize });
    const responses = await Promise.all(offsets.map(at => value.response(`bytes=${at}-${at}`)));
    const reads = Promise.allSettled(responses.map(readAll));
    await turn();
    for (let elapsed = 0; elapsed < 12000; elapsed += 250) {
      t.mock.timers.tick(250);
      await turn();
    }
    assert.deepEqual(wasabi.calls.map(call => call.start), offsets);
    assert.ok((await reads).every(result => result.status === "fulfilled"));
  });

  for (const phase of ["headers", "body"] as const) {
    it(`replaces the read the player waits on when it stalls (${phase}) while other reads flow`, async () => {
      const size = 60 * MiB, at = 40 * MiB, target = at + videoBlockSize;
      let stuck = false;
      // The first read that covers the block the player asks for gets stuck.
      const covers = (call: Call) => call.start <= target && call.end >= target;
      const wasabi = fakeWasabi(size, { latency: 20, pace: 30, hang: call => { if (!stuck && covers(call)) { stuck = true; return phase; } return false; } });
      const { value, states } = store();
      await value.open(); void value.fill();
      const asked = Date.now();
      const bytes = await readAll(await value.response(`bytes=${at + videoBlockSize + 5}-${at + videoBlockSize + 8}`));
      const waited = Date.now() - asked;
      assert.deepEqual([...bytes], [5, 6, 7, 8].map(i => byteAt(at + videoBlockSize + i)));
      assert.ok(waited < 3 * videoSlowMs, `the player waited ${waited} ms`);
      assert.ok(stuck, "a read covering the block got stuck");
      assert.ok(wasabi.calls.filter(covers).length >= 2, "the stuck read was replaced");
      assert.ok(!states.includes("failed") && !states.includes("partial"));
      value.close();
    });
  }

  for (const [name, slow] of [["arrives 3 s after the others", { latency: 3000 }], ["trickles far slower than the others", { pace: 1200 }]] as const) {
    it(`keeps the read the player waits on when it only ${name} (a busy line)`, async () => {
      const size = 60 * MiB, at = 40 * MiB, target = at + videoBlockSize;
      const covers = (call: Call) => call.start <= target && call.end >= target;
      let first = true;
      const wasabi = fakeWasabi(size, { latency: 20, pace: 30, slow: call => { if (first && covers(call)) { first = false; return slow; } return undefined; } });
      const { value, states } = store();
      await value.open(); void value.fill();
      const bytes = await readAll(await value.response(`bytes=${target + 5}-${target + 8}`));
      assert.deepEqual([...bytes], [5, 6, 7, 8].map(i => byteAt(target + i)));
      assert.ok(!first, "a read covering the block was slow");
      assert.equal(wasabi.calls.filter(covers).length, 1, "the slow read was kept, not replaced");
      assert.ok(!states.includes("failed") && !states.includes("partial"));
      value.close();
    });
  }

  it("replaces nothing when every read is equally slow", async () => {
    const size = 24 * MiB;
    // About 170 KiB/s per connection: a 512 KiB block takes about 3 s on every read alike.
    const wasabi = fakeWasabi(size, { latency: 20, pace: 1500 });
    const { value } = store();
    await value.open(); void value.fill();
    const at = 12 * MiB;
    const bytes = await readAll(await value.response(`bytes=${at}-${at + 3}`));
    assert.deepEqual([...bytes], [0, 1, 2, 3].map(i => byteAt(at + i)));
    assert.equal(wasabi.calls.filter(call => call.start === at).length, 1, "the slow read was kept");
    value.close();
  });
});

describe("reopening a preview on the same page", () => {
  const otherUrl = "https://bucket.s3.ap-southeast-1.wasabisys.com/other.mp4?sig=1";
  const open = (cache: VideoBlockCache, at = url) => {
    const states: string[] = [];
    return { value: new VideoBufferStore({ url: at, expiresAt: Date.now() + 110000 }, async () => ({ url: at, expiresAt: Date.now() + 110000 }), state => states.push(state), () => {}, { cache }), states };
  };

  it("plays a file read earlier from the page, without reading it from Wasabi again", async () => {
    const size = 6 * MiB, cache = new VideoBlockCache(64 * MiB);
    const wasabi = fakeWasabi(size);
    const first = open(cache).value;
    await first.open(); await first.fill();
    const read = wasabi.calls.length;
    first.close(true);
    const again = open(cache);
    await again.value.open(); await again.value.fill();
    const bytes = await readAll(await again.value.response(`bytes=${size - 9}-${size - 1}`));
    assert.deepEqual([...bytes], Array.from({ length: 9 }, (_, i) => byteAt(size - 9 + i)));
    assert.equal(wasabi.calls.length, read, "nothing was read again");
    assert.ok(again.states.includes("complete"));
    again.value.close();
  });

  it("keeps the complete copy when a second preview closes after a partial one", async () => {
    const cache = new VideoBlockCache(32 * MiB), wasabi = fakeWasabi(12 * MiB);
    const a = open(cache).value, b = open(cache).value;
    await a.open(); await b.open(); await b.fill();
    assert.ok(await until(wasabi.idle));
    a.close(true); b.close(true);
    assert.equal(cache.residentBytes, 12 * MiB);
    const before = wasabi.calls.length;
    const again = open(cache).value;
    await again.open(); await again.fill();
    assert.equal(wasabi.calls.length, before);
    again.close();
    assert.equal(cache.residentBytes, 0);
  });

  it("combines complementary blocks only for matching versions", () => {
    for (const etag of ['"same"', '"changed"', null]) {
      const cache = new VideoBlockCache(MiB), a = {}, b = {};
      const info = { size: MiB, mime: "video/mp4", etag };
      cache.put("a", { owner: a, index: 0, bytes: new Uint8Array(videoBlockSize), priority: true, evicted() {} });
      cache.put("b", { owner: b, index: 1, bytes: new Uint8Array(videoBlockSize), priority: true, evicted() {} });
      cache.keep(a, "file", { ...info, etag: etag && '"same"' });
      cache.keep(b, "file", info);
      const kept = cache.take("file");
      if (etag === '"same"') assert.deepEqual(kept?.blocks.map(([index]) => index), [0, 1]);
      else if (etag) assert.equal(kept, null);
      else assert.equal(kept?.blocks.length, 1);
      assert.equal(cache.residentBytes, 0);
    }
  });

  it("reads only the part it does not have yet", async () => {
    const size = 12 * MiB, cache = new VideoBlockCache(64 * MiB);
    const wasabi = fakeWasabi(size);
    const first = open(cache).value;
    await first.open();
    assert.ok(await until(wasabi.idle), "the warm start finished");
    const warm = videoWarmBlocks * videoBlockSize;
    first.close(true);
    const before = wasabi.calls.length;
    const again = open(cache).value;
    await again.open(); await again.fill();
    assert.ok(wasabi.calls.slice(before).every(call => call.start >= warm), "the warm start was not read twice");
    const bytes = await readAll(await again.response(`bytes=0-${size - 1}`));
    assert.equal(bytes.byteLength, size);
    assert.ok(bytes.every((value, i) => value === byteAt(i)));
    again.close();
  });

  it("gives up kept bytes first when the page budget is needed, and never exceeds it", async () => {
    const size = 20 * MiB, cache = new VideoBlockCache(32 * MiB);
    fakeWasabi(size);
    const a = open(cache).value;
    await a.open(); await a.fill();
    a.close(true);
    const b = open(cache, otherUrl).value;
    await b.open(); await b.fill();
    assert.ok(cache.residentBytes <= 32 * MiB);
    // B, still open, holds its whole file; what is left of A is only what fits beside it.
    const bytes = await readAll(await b.response(`bytes=0-${size - 1}`));
    assert.equal(bytes.byteLength, size);
    b.close(true);
    const again = open(cache).value;
    await again.open();
    const start = await readAll(await again.response(`bytes=0-99`));
    assert.deepEqual([...start], Array.from({ length: 100 }, (_, i) => byteAt(i)));
    assert.ok(cache.residentBytes <= 32 * MiB);
    again.close();
  });

  it("evicts the file kept longest ago before one kept later", () => {
    const cache = new VideoBlockCache(4 * MiB), block = () => new Uint8Array(MiB);
    const a = {}, b = {}, c = {};
    cache.put("a:0", { owner: a, bytes: block(), priority: false, evicted: () => {}, index: 0 });
    cache.put("b:0", { owner: b, bytes: block(), priority: false, evicted: () => {}, index: 0 });
    cache.keep(a, "file-a", { size: MiB, mime: "video/mp4", etag: null });
    cache.keep(b, "file-b", { size: MiB, mime: "video/mp4", etag: null });
    for (let i = 0; i < 3; i++) cache.put(`c:${i}`, { owner: c, bytes: block(), priority: false, evicted: () => {}, index: i });
    assert.equal(cache.take("file-a"), null, "the older kept file went first");
    assert.ok(cache.take("file-b"), "the newer kept file is still there");
  });

  it("keeps nothing after sign-out or when a preview closes without keeping", async () => {
    const size = 4 * MiB, cache = new VideoBlockCache(64 * MiB);
    const wasabi = fakeWasabi(size);
    const first = open(cache).value;
    await first.open(); await first.fill();
    first.close(true);
    cache.dropKept();
    assert.equal(cache.residentBytes, 0);
    const second = open(cache).value;
    const before = wasabi.calls.length;
    await second.open();
    assert.ok(wasabi.calls.length > before, "read again from Wasabi");
    second.close(false);
    assert.equal(cache.residentBytes, 0);
    assert.equal(cache.take(url.split("?")[0]), null);
  });

  it("refuses a file changed since its bytes were kept, rather than mixing versions", async () => {
    const size = 12 * MiB, cache = new VideoBlockCache(64 * MiB);
    let version = '"one"';
    const wasabi = fakeWasabi(size, { etag: () => version });
    const first = open(cache).value;
    await first.open();
    first.close(true);
    version = '"two"';
    const again = open(cache);
    await again.value.open();
    await again.value.fill().catch(() => {});
    assert.ok(again.states.includes("failed"), "the changed file was refused");
    assert.ok(wasabi.calls.length > 0);
    again.value.close();
  });
});

describe("page video buffer lifecycle", () => {
  function page(t: TestContext, dom?: Window) {
    const target = Object.assign(dom ?? new EventTarget(), { isSecureContext: true });
    const controller = {}, worker = Object.assign(new EventTarget(), {
      controller, getRegistration: async () => undefined, register: async () => ({ active: controller })
    });
    const globals = { window: target, document: dom?.document ?? { querySelector: () => null }, navigator: { serviceWorker: worker, userAgent: "node" }, IS_REACT_ACT_ENVIRONMENT: true };
    for (const [name, value] of Object.entries(globals)) {
      const original = Object.getOwnPropertyDescriptor(globalThis, name);
      Object.defineProperty(globalThis, name, { configurable: true, value });
      t.after(() => {
        if (original) Object.defineProperty(globalThis, name, original);
        else Reflect.deleteProperty(globalThis, name);
      });
    }
    const open = (state: (value: string) => void = () => {}, at = url) =>
      openVideoBuffer(at, Date.now() + 110000, new AbortController().signal, async () => null, state);
    return { target, worker, open };
  }

  it("reuses a normal unmount only for a fresh grant on the same object path", async t => {
    const { open } = page(t), wasabi = fakeWasabi(1), controller = new AbortController();
    try {
      await openVideoBuffer(url, Date.now() + 110000, controller.signal, async () => null, () => {});
      controller.abort();
      (await open(undefined, url.replace("video", "other"))).close();
      assert.equal(wasabi.calls.length, 2);
      await assert.rejects(openVideoBuffer(url, Date.now() - 1, new AbortController().signal, async () => null, () => {}));
      (await open(undefined, url.replace("sig=1", "sig=2"))).close();
      assert.equal(wasabi.calls.length, 2);
    } finally { releaseVideoBuffers(); }
  });

  for (const action of ["denied", "release", "failover", "late grant", "denial during open"]) {
    it(`does not reuse access or bytes after ${action} in the player hook`, async t => {
      const { JSDOM } = createRequire(import.meta.url)("jsdom") as { JSDOM: new () => { window: Window } };
      const { window } = new JSDOM();
      const { open, worker } = page(t, window);
      const { act, createElement } = await import("react");
      const { createRoot } = await import("react-dom/client");
      const root = createRoot(document.createElement("div"));
      const wasabi = fakeWasabi(1), expiry = Date.now() + 110000;
      const ready = Promise.withResolvers<undefined>(), renew = async () => null;
      let preview!: ReturnType<typeof useBufferedVideo>;
      function Player({ signed }: { signed?: string }) {
        preview = useBufferedVideo("file", signed, expiry, true, renew);
        return null;
      }
      try {
        if (action === "release") worker.getRegistration = () => ready.promise;
        if (action === "late grant") {
          await act(async () => root.render(createElement(Player, {})));
          releaseVideoBuffers();
        }
        const headers = Promise.withResolvers<void>();
        let firstRead: AbortSignal | null | undefined;
        if (action === "denial during open") {
          const fetchRange = globalThis.fetch;
          globalThis.fetch = async (input, init) => {
            firstRead = init?.signal;
            await headers.promise;
            return fetchRange(input, init);
          };
        }
        await act(async () => root.render(createElement(Player, { signed: url })));
        if (action === "denial during open") {
          assert.ok(firstRead);
          await act(async () => root.render(createElement(Player, { signed: undefined })));
          headers.resolve();
          assert.ok(firstRead.aborted);
          assert.equal(preview.src, undefined);
        } else if (action === "release" || action === "late grant") {
          await act(async () => { releaseVideoBuffers(); ready.resolve(undefined); await turn(); });
          assert.equal(preview.src, undefined);
          assert.equal(wasabi.calls.length, 0);
        } else {
          await act(async () => { assert.ok(await until(() => wasabi.calls.length > 0 && wasabi.idle())); });
          assert.equal(preview.status, "complete");
          if (action === "denied") await act(async () => root.render(createElement(Player, { signed: undefined })));
          else await act(async () => { assert.ok(preview.failover(() => {})); });
          assert.equal(preview.status, "failed");
          (await open()).close();
          assert.equal(wasabi.calls.length, 2);
        }
      } finally {
        await act(async () => root.unmount());
        releaseVideoBuffers();
        window.close();
      }
    });
  }

  for (const remaining of [0, 1]) {
    it(`pagehide clears kept bytes and ${remaining} remaining sessions after one closes`, async t => {
      const { target, open } = page(t);
      const wasabi = fakeWasabi(1), states: string[] = [];
      try {
        const a = await open();
        if (remaining) await open(state => states.push(state), url.replace("video", "other"));
        a.close();
        const before = wasabi.calls.length;
        target.dispatchEvent(new Event("pagehide"));
        if (remaining) assert.equal(states.at(-1), "closed");
        (await open()).close();
        assert.equal(wasabi.calls.length, before + 1);
      } finally { releaseVideoBuffers(); }
    });
  }

  it("release cancels an open still awaiting the service worker", async t => {
    const { open, worker } = page(t);
    const ready = Promise.withResolvers<undefined>(), wasabi = fakeWasabi(1);
    worker.getRegistration = () => ready.promise;
    try {
      const pending = open();
      releaseVideoBuffers();
      ready.resolve(undefined);
      await assert.rejects(pending);
      assert.equal(wasabi.calls.length, 0);
    } finally { releaseVideoBuffers(); }
  });

  for (const failure of ["etag", "renew"]) {
    it(`discards bytes when the player's failed callback closes synchronously (${failure})`, async t => {
      const { open } = page(t);
      const changed = failure === "etag";
      const wasabi = fakeWasabi(12 * MiB, { etag: i => changed && i > 0 ? '"new"' : '"old"' });
      let buffer: VideoBuffer | undefined;
      const states: string[] = [];
      try {
        buffer = await open(state => {
          states.push(state);
          if (state === "failed") buffer?.close();
        });
        if (!changed) {
          assert.ok(await until(() => states.includes("complete")), "fills before play");
          await assert.rejects(buffer.renew(url.replace("video", "other"), Date.now() + 110000));
        }
        assert.ok(await until(() => states.includes("failed")));
        const before = wasabi.calls.length;
        (await open(undefined, url.replace("sig=1", "sig=2"))).close();
        assert.equal(wasabi.calls[before]?.start, 0, "a new grant must restart at block zero");
      } finally { releaseVideoBuffers(); }
    });
  }
});
