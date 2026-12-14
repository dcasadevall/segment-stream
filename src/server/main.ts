/**
 * The demo server.
 *
 * Node's own http module, no framework: the interesting part is the stream,
 * and a reader should not have to know a router's conventions to find it.
 *
 * GET  /                 the demo page
 * POST /api/run          start a run; returns { runId }
 * GET  /api/run/:id/sse  the run's event stream
 * GET  /artifacts/*      generated artefacts
 */

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run, ensureRoot } from "../core/pipeline.js";
import { toSSE, type RunEvent } from "../core/events.js";
import { FakeImageModel, FakeRenderer, FakeTextModel, FakeVoiceModel } from "../providers/fake.js";
import { DemoGate } from "../gate/demo-gate.js";
import type { Quality } from "../core/capabilities.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const publicDir = resolve(here, "../../../public");
const root = process.env.SEGMENT_STREAM_ROOT ?? resolve(process.cwd(), "runs");
const port = Number(process.env.PORT ?? 8787);

/**
 * Live runs, kept in memory.
 *
 * A started run keeps producing events whether or not anyone is listening —
 * closing the tab must not cancel the work, and reopening it must not start a
 * second run. So each run owns a buffer of everything it has emitted, and a
 * late or reconnecting client is replayed from whatever `seq` it still needs.
 * This is the whole reason `seq` is gapless.
 */
type Live = { events: RunEvent[]; done: boolean; listeners: Set<(e: RunEvent | symbol) => void> };
const live = new Map<string, Live>();

function start(input: string, opts: { quality: Quality; maxSegments: number; concurrency: number; gate: boolean; failureRate: number }): string {
  const fakeOpts = { failureRate: opts.failureRate };
  const providers = {
    text: new FakeTextModel(fakeOpts),
    image: new FakeImageModel(fakeOpts),
    voice: new FakeVoiceModel(fakeOpts),
    renderer: new FakeRenderer(fakeOpts),
    ...(opts.gate ? { gate: new DemoGate() } : {}),
  };

  const entry: Live = { events: [], done: false, listeners: new Set() };
  // The pipeline's run id is derived from the input, so two identical runs
  // share it — and the client is handed its key before the first event exists.
  // So the key is the server's own handle, allocated up front and never
  // reassigned: an id that changes out from under the client is an id the
  // client cannot use to subscribe.
  const key = `r-${randomUUID().slice(0, 8)}`;
  live.set(key, entry);

  void (async () => {
    try {
      for await (const event of run({ input, providers, root, quality: opts.quality, maxSegments: opts.maxSegments, concurrency: opts.concurrency })) {
        entry.events.push(event);
        for (const listener of entry.listeners) listener(event);
      }
    } finally {
      entry.done = true;
      // A sentinel, not an event: it tells open connections to close without
      // appearing on the stream, where a second terminal event would break the
      // "exactly one" guarantee the client relies on.
      for (const listener of entry.listeners) listener(END);
      // Runs are evicted after a grace period so a long-lived demo server does
      // not accumulate every run it has ever served.
      setTimeout(() => live.delete(key), 10 * 60_000).unref();
    }
  })();

  return key;
}

/** Closes listeners at end of stream; never serialised to a client. */
const END = Symbol("end-of-stream");

const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".wav": "audio/wav", ".svg": "image/svg+xml" };

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

  if (req.method === "POST" && url.pathname === "/api/run") {
    const body = await new Promise<string>((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)); });
    const parsed = JSON.parse(body || "{}");
    const id = start(String(parsed.input ?? "").slice(0, 20_000), {
      quality: (["draft", "standard", "high"].includes(parsed.quality) ? parsed.quality : "standard") as Quality,
      maxSegments: Math.min(12, Math.max(1, Number(parsed.maxSegments) || 6)),
      concurrency: Math.min(8, Math.max(1, Number(parsed.concurrency) || 4)),
      gate: parsed.gate !== false,
      failureRate: Math.min(0.5, Math.max(0, Number(parsed.failureRate) || 0)),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ runId: id }));
    return;
  }

  const sse = url.pathname.match(/^\/api\/run\/([\w-]+)\/sse$/);
  if (req.method === "GET" && sse) {
    const entry = live.get(sse[1]!);
    if (!entry) { res.writeHead(404).end("no such run"); return; }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // Without this, a proxy that buffers will hold the whole stream and
      // deliver it as one block at the end, which looks exactly like a
      // pipeline that does not stream at all.
      "x-accel-buffering": "no",
    });

    // The browser sends back the last id it saw; everything after it is replayed.
    const from = Number(req.headers["last-event-id"] ?? -1) + 1;
    for (const e of entry.events) if (e.seq >= from) res.write(toSSE(e));

    if (entry.done) { res.end(); return; }

    const listener = (e: RunEvent | symbol) => {
      if (e === END) { res.end(); return; }
      res.write(toSSE(e as RunEvent));
    };
    entry.listeners.add(listener);
    req.on("close", () => entry.listeners.delete(listener));
    return;
  }

  if (url.pathname.startsWith("/artifacts/")) {
    // Events carry paths relative to the run root, which already begin with
    // "artifacts/", so the route prefix is stripped rather than kept — keeping
    // it looks for "<root>/artifacts/artifacts/..." and 404s on every image.
    const rel = decodeURIComponent(url.pathname.slice("/artifacts/".length));
    // normalize + prefix check: a path with ".." in it must not be able to
    // read its way out of the run directory.
    const target = normalize(join(root, "artifacts", rel));
    if (!target.startsWith(resolve(root)) || !existsSync(target)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": types[extname(target)] ?? "application/octet-stream" });
    res.end(await readFile(target));
    return;
  }

  const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const target = normalize(join(publicDir, file));
  if (target.startsWith(publicDir) && existsSync(target)) {
    res.writeHead(200, { "content-type": types[extname(target)] ?? "text/plain" });
    res.end(await readFile(target));
    return;
  }
  res.writeHead(404).end("not found");
});

await ensureRoot(root);
server.listen(port, () => {
  console.log(`segment-stream demo on http://localhost:${port}  (artefacts in ${root})`);
});
