import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, ensureRoot } from "../src/core/pipeline.js";
import { isTerminal, toSSE, type RunEvent } from "../src/core/events.js";
import { FakeImageModel, FakeRenderer, FakeTextModel, FakeVoiceModel } from "../src/providers/fake.js";
import { DemoGate } from "../src/gate/demo-gate.js";
import type { Providers } from "../src/core/capabilities.js";

const INPUT = `Brass and sky. A flat disc that tells the time from a star.

Stereographic projection flattens the dome of the sky onto a plate.

Sailors kept the ring and threw away the star map.`;

/** speed 0 removes the simulated latency; the suite tests logic, not sleeping. */
function fakes(over: Partial<Providers> = {}, failureRate = 0): Providers {
  const o = { speed: 0, failureRate };
  return {
    text: new FakeTextModel(o),
    image: new FakeImageModel(o),
    voice: new FakeVoiceModel(o),
    renderer: new FakeRenderer(o),
    ...over,
  };
}

async function collect(opts: Parameters<typeof run>[0]): Promise<RunEvent[]> {
  const out: RunEvent[] = [];
  for await (const e of run(opts)) out.push(e);
  return out;
}

async function sandbox(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "segstream-"));
  await ensureRoot(root);
  return root;
}

test("a run produces every phase and finishes", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  const events = await collect({ input: INPUT, providers: fakes(), root, maxSegments: 3 });
  const types = events.map((e) => e.type);

  assert.equal(types[0], "run.started");
  for (const phase of ["structure", "content", "assets", "render"]) {
    assert.ok(types.includes("phase.started"), `missing phase.started for ${phase}`);
  }
  const done = events.at(-1);
  assert.equal(done?.type, "run.done");
  assert.equal(done!.type === "run.done" && done.segments, 3);
  assert.equal(done!.type === "run.done" && done.failed, 0);
});

test("seq is gapless and the run ends exactly once", async (t) => {
  // This is what lets a reconnecting client ask for "everything after N" and
  // be certain it missed nothing.
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  const events = await collect({ input: INPUT, providers: fakes(), root, maxSegments: 4, concurrency: 3 });
  events.forEach((e, i) => assert.equal(e.seq, i, `seq gap at index ${i}`));
  assert.equal(events.filter(isTerminal).length, 1);
  assert.ok(isTerminal(events.at(-1)!), "the terminal event must be last");
});

test("every segment is planned before any of it is written", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  const events = await collect({ input: INPUT, providers: fakes(), root, maxSegments: 3 });
  const lastPlanned = events.findLastIndex((e) => e.type === "segment.planned");
  const firstContent = events.findIndex((e) => e.type === "segment.content");
  assert.ok(lastPlanned < firstContent, "structure must complete before content starts");
});

test("a second identical run reuses every artefact", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  const opts = { input: INPUT, providers: fakes(), root, maxSegments: 3 };
  const first = await collect(opts);
  assert.equal(first.filter((e) => e.type === "segment.asset" && e.reused).length, 0);

  // A fresh provider set, to prove reuse comes from the content hash and not
  // from anything held in memory by the first run.
  const second = await collect({ ...opts, providers: fakes() });
  const assets = second.filter((e) => e.type === "segment.asset");
  assert.ok(assets.length > 0);
  assert.ok(assets.every((e) => e.type === "segment.asset" && e.reused), "all assets should be reused");
  assert.ok(second.filter((e) => e.type === "segment.rendered").every((e) => e.type === "segment.rendered" && e.reused));
});

test("an artefact is reused whatever extension its provider chose", async (t) => {
  // The pipeline used to name the cache file itself, assuming PNG. When the
  // image provider started returning JPEG the store wrote `hash.jpg` and then
  // looked for `hash.png`, so every lookup missed and nothing was ever reused.
  // The encoding is the provider's business; the hash identifies the request.
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  const jpegish = {
    id: "test:jpeg-image",
    image: async () => ({ kind: "image" as const, bytes: new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]), ext: "jpg" }),
  };
  const opts = { input: INPUT, providers: fakes({ image: jpegish }), root, maxSegments: 2 };

  await collect(opts);
  const second = await collect({ ...opts, providers: fakes({ image: jpegish }) });

  const images = second.filter((e) => e.type === "segment.asset" && e.kind === "image");
  assert.ok(images.length > 0);
  assert.ok(images.every((e) => e.type === "segment.asset" && e.reused), "JPEG artefacts must be reused too");
});

test("changing the quality invalidates the cache", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  await collect({ input: INPUT, providers: fakes(), root, maxSegments: 2, quality: "standard" });
  const high = await collect({ input: INPUT, providers: fakes(), root, maxSegments: 2, quality: "high" });

  const reused = high.filter((e) => e.type === "segment.asset" && e.reused);
  assert.equal(reused.length, 0, "a quality change must regenerate the artefacts");
});

test("assets fan out in parallel, bounded by the concurrency limit", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  let inFlight = 0;
  let peak = 0;
  const image = new FakeImageModel({ speed: 0 });
  const tracked = {
    id: image.id,
    image: async (...args: Parameters<typeof image.image>) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 10));
      try { return await image.image(...args); } finally { inFlight--; }
    },
  };

  await collect({ input: INPUT, providers: fakes({ image: tracked }), root, maxSegments: 4, concurrency: 2 });
  assert.ok(peak > 1, "segments must overlap, or nothing is being parallelised");
  assert.ok(peak <= 2, `peak ${peak} exceeded the limit of 2`);
});

test("a failed stage costs one segment, not the run", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  let calls = 0;
  const voice = new FakeVoiceModel({ speed: 0 });
  const flaky = {
    id: voice.id,
    speak: async (...args: Parameters<typeof voice.speak>) => {
      // Fail every call for one segment; retries cannot save it.
      if (++calls === 2) throw Object.assign(new Error("permanently broken"), { transient: false });
      return voice.speak(...args);
    },
  };

  const events = await collect({
    input: INPUT, providers: fakes({ voice: flaky }), root, maxSegments: 3,
    retry: { attempts: 1, baseMs: 0 },
  });

  const done = events.at(-1)!;
  assert.equal(done.type, "run.done", "the run must still complete");
  assert.equal(done.type === "run.done" && done.failed, 1);
  assert.equal(events.filter((e) => e.type === "segment.failed").length, 1);
  assert.ok(events.filter((e) => e.type === "segment.rendered").length >= 2, "the other segments must still render");
});

test("a failure reports how many attempts it took before giving up", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  // Without the attempt count, "rate limited" on the stream reads as a system
  // that gave up on the first error — which is the opposite of what happened.
  let calls = 0;
  const voice = new FakeVoiceModel({ speed: 0 });
  const alwaysTransient = {
    id: voice.id,
    speak: async () => { calls++; throw Object.assign(new Error("rate limited"), { transient: true }); },
  };

  const events = await collect({
    input: INPUT, providers: fakes({ voice: alwaysTransient }), root, maxSegments: 1,
    retry: { attempts: 3, baseMs: 0, retryable: (e) => (e as { transient?: boolean }).transient === true },
    sleep: async () => {},
  });

  const failure = events.find((e) => e.type === "segment.failed");
  assert.ok(failure, "the stream must carry the failure");
  assert.equal(failure.type === "segment.failed" && failure.attempts, 3);
  assert.equal(calls, 3, "all three attempts should have been made");
});

test("a failed outline ends the run, and says which phase gave up", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  // Structure is the one phase with no partial result to salvage: with no
  // outline there are no segments, so there is nothing to stream.
  const broken = {
    id: "test:broken",
    outline: async () => { throw Object.assign(new Error("rate limited"), { transient: true }); },
    write: async () => "unused",
  };
  const events = await collect({
    input: INPUT, providers: fakes({ text: broken }), root,
    retry: { attempts: 2, baseMs: 0, retryable: () => true }, sleep: async () => {},
  });

  const last = events.at(-1)!;
  assert.equal(last.type, "run.failed");
  assert.equal(last.type === "run.failed" && last.stage, "structure");
  assert.equal(last.type === "run.failed" && last.attempts, 2);
});

test("an interrupted run resumes from where it stopped", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  // Abandon the run after the first segment renders.
  let runId = "";
  const partial: RunEvent[] = [];
  for await (const e of run({ input: INPUT, providers: fakes(), root, maxSegments: 3, concurrency: 1 })) {
    partial.push(e);
    runId = e.runId;
    if (e.type === "segment.rendered") break;
  }
  assert.ok(runId);
  assert.equal(partial.filter((e) => e.type === "segment.rendered").length, 1);

  const resumed = await collect({ input: INPUT, providers: fakes(), root, maxSegments: 3, resume: runId });
  const done = resumed.at(-1)!;
  assert.equal(done.type, "run.done");

  // The segment that already rendered is not re-rendered; it is skipped
  // entirely, and the ones that never started are produced fresh.
  const rendered = resumed.filter((e) => e.type === "segment.rendered");
  assert.equal(rendered.length, 2, "only the unfinished segments should render");

  // The text written before the interruption is replayed rather than rewritten,
  // so a client that reconnects still sees the whole document.
  assert.equal(resumed.filter((e) => e.type === "segment.content").length, 3);
});

test("the gate reports what it did, and failing open keeps the original", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  const gate = new DemoGate();
  const events = await collect({
    input: "Everyone knows this is always proven.\n\nNobody has never seen it.",
    providers: fakes({ gate }), root, maxSegments: 2,
  });

  const content = events.filter((e) => e.type === "segment.content");
  assert.ok(content.length > 0);
  assert.ok(content.some((e) => e.type === "segment.content" && e.gate?.verdict === "repaired"),
    "the gate should have repaired an overclaim");
  assert.ok(gate.log.length > 0, "every decision is logged");
});

test("the gate never blocks the pipeline, whatever it throws", async (t) => {
  const root = await sandbox();
  t.after(() => rm(root, { recursive: true, force: true }));

  const exploding = {
    id: "test:exploding-gate",
    check: async () => { throw new Error("the gate itself is broken"); },
  };
  const events = await collect({ input: INPUT, providers: fakes({ gate: exploding }), root, maxSegments: 2 });

  // A gate that can take production down is worse than the problem it solves.
  // Fail-open is enforced by the pipeline, not left to each gate to remember:
  // the run completes, the original text survives, and the incident is on the
  // stream where an operator can find it.
  const done = events.at(-1)!;
  assert.equal(done.type, "run.done");
  assert.equal(done.type === "run.done" && done.failed, 0);

  const content = events.filter((e) => e.type === "segment.content");
  assert.ok(content.length > 0);
  for (const e of content) {
    assert.equal(e.type === "segment.content" && e.gate?.verdict, "kept");
    assert.match((e.type === "segment.content" && e.gate?.rejected) || "", /gate_error/);
    assert.ok(e.type === "segment.content" && e.text.length > 0, "the original text must survive");
  }
});

test("SSE frames name the event and carry the sequence as the id", async () => {
  const frame = toSSE({ type: "run.started", seq: 7, runId: "abc", at: 3, inputHash: "deadbeef" });
  assert.match(frame, /^event: run\.started\n/);
  assert.match(frame, /\nid: 7\n/);
  assert.ok(frame.endsWith("\n\n"), "a frame must terminate with a blank line");
  assert.deepEqual(JSON.parse(frame.split("data: ")[1]!.trim()).inputHash, "deadbeef");
});
