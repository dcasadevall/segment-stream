/**
 * The run.
 *
 * Four phases, chained: structure → content → assets → render. Within a
 * segment the assets fan out in parallel; across segments the pool bounds how
 * much is ever in flight. Everything observable about the run leaves through
 * one async iterator of events, which is also what the SSE endpoint serves —
 * the browser and the test see exactly the same stream, so a test that passes
 * is a demo that works.
 *
 * Phases 3 and 4 are interleaved rather than sequential. A strict phase
 * boundary would hold every finished segment hostage to the slowest image in
 * the batch, and the whole point of streaming the run is that segment 1 can be
 * watched while segment 9 is still being drawn. `phase.done` for assets
 * therefore means "every asset has landed", not "nothing has rendered yet".
 */

import { mkdir } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import type { Asset, Providers, Quality } from "./capabilities.js";
import type { AssetKind, RunEvent } from "./events.js";
import { contentHash, runHash } from "./hash.js";
import { pool, withRetry, type RetryPolicy, type Sleep } from "./pool.js";
import { ArtifactStore, RunStore, runIdFor, type RunState, type SegmentState } from "./store.js";

export type RunOptions = {
  input: string;
  providers: Providers;
  /** Where artefacts and run state live. */
  root: string;
  quality?: Quality;
  maxSegments?: number;
  /** Maximum asset-stage tasks in flight across the whole run. */
  concurrency?: number;
  retry?: RetryPolicy;
  signal?: AbortSignal;
  /** Resume a run id instead of starting fresh. */
  resume?: string;
  sleep?: Sleep;
};

const DEFAULT_RETRY: RetryPolicy = {
  attempts: 3,
  baseMs: 100,
  // Retry what a second attempt could plausibly fix. A malformed request is
  // not in that set: retrying it burns the budget and still fails.
  retryable: (err) => (err as { transient?: boolean })?.transient === true,
};

export async function* run(opts: RunOptions): AsyncGenerator<RunEvent> {
  const quality: Quality = opts.quality ?? "standard";
  const maxSegments = opts.maxSegments ?? 6;
  const concurrency = opts.concurrency ?? 4;
  const retry = opts.retry ?? DEFAULT_RETRY;
  const controller = new AbortController();
  opts.signal?.addEventListener("abort", () => controller.abort(opts.signal?.reason), { once: true });
  const ctx = { signal: controller.signal };

  const settings = { quality, maxSegments, text: opts.providers.text.id, image: opts.providers.image.id, voice: opts.providers.voice.id, renderer: opts.providers.renderer.id };
  const inputHash = runHash(opts.input, settings);
  const runId = opts.resume ?? runIdFor(inputHash);

  const artifacts = new ArtifactStore(opts.root);
  const runs = new RunStore(opts.root);
  const started = Date.now();
  let seq = 0;

  // One place that stamps the envelope, so `seq` cannot drift and no event can
  // be emitted without its run id.
  const emit = <T extends RunEvent["type"]>(type: T, rest: Omit<Extract<RunEvent, { type: T }>, keyof { seq: 0; runId: ""; at: 0; type: "" }>) =>
    ({ type, seq: seq++, runId, at: Date.now() - started, ...rest }) as Extract<RunEvent, { type: T }>;

  const prior = opts.resume ? await runs.load(runId) : null;
  const state: RunState = prior ?? {
    runId, inputHash, input: opts.input, settings, segments: [], completed: -1, status: "running",
    updatedAt: new Date().toISOString(),
  };
  state.status = "running";

  let reused = 0;
  let failed = 0;

  try {
    yield emit("run.started", { inputHash });

    // --- phase 1: structure ------------------------------------------------
    let phaseStart = Date.now();
    yield emit("phase.started", { phase: "structure" });

    if (state.segments.length === 0) {
      const outlined = await withRetry(() => opts.providers.text.outline(opts.input, maxSegments, ctx), retry, opts.sleep, ctx.signal);
      // Structure is the one phase with nothing to salvage: without an outline
      // there are no segments to stream, so this failure does end the run.
      if (!outlined.ok) throw new StageError("structure", outlined.attempts, outlined.error);
      state.outlineTitle = outlined.value.title;
      state.segments = outlined.value.segments.map((s, index) => ({ index, title: s.title, brief: s.brief, assets: [] }));
      await runs.save(state);
    }

    for (const s of state.segments) {
      yield emit("segment.planned", { index: s.index, total: state.segments.length, title: s.title });
    }
    yield emit("phase.done", { phase: "structure", ms: Date.now() - phaseStart });

    // --- phase 2: content --------------------------------------------------
    phaseStart = Date.now();
    yield emit("phase.started", { phase: "content" });

    for (const s of state.segments) {
      if (s.text !== undefined) {
        // Resumed: the text is already on disk, but the client reconnecting
        // mid-run still needs to be told what it is.
        yield emit("segment.content", { index: s.index, text: s.text });
        continue;
      }
      const written = await withRetry(() => opts.providers.text.write(s.title, s.brief, ctx), retry, opts.sleep, ctx.signal);
      if (!written.ok) {
        failed++;
        yield emit("segment.failed", { index: s.index, stage: "content", reason: String(written.error), attempts: written.attempts });
        continue;
      }
      // The gate is contained here, not trusted to contain itself. Fail-open
      // is a property of the pipeline: a gate is an optional safety net, and a
      // net that can halt the line is a worse failure than the one it was
      // installed to catch. A third-party gate that throws must cost its own
      // verdict and nothing else.
      const gated = await checkWithGate(opts.providers.gate, written.value, ctx);
      s.text = gated ? gated.text : written.value;
      await runs.save(state);
      yield emit("segment.content", { index: s.index, text: s.text, ...(gated ? { gate: gated.outcome } : {}) });
    }
    yield emit("phase.done", { phase: "content", ms: Date.now() - phaseStart });

    // --- phases 3 and 4: assets, then render, per segment -------------------
    const assetsStart = Date.now();
    yield emit("phase.started", { phase: "assets" });
    yield emit("phase.started", { phase: "render" });

    const ready = state.segments.filter((s) => s.text !== undefined && s.index > state.completed);
    // Events are produced inside pool workers but must be yielded from this
    // generator in order. A queue plus a wake-up promise is the cheapest
    // correct bridge; yielding from inside the worker would mean suspending a
    // pool slot on the consumer's reading speed.
    const queue: RunEvent[] = [];
    let wake: (() => void) | null = null;
    const push = (e: RunEvent) => { queue.push(e); wake?.(); wake = null; };

    const work = pool(
      ready.map((s) => async () => {
        const segStart = Date.now();
        const parts: Asset[] = [];

        // The file extension belongs to whichever provider answers, not to the
        // pipeline: an image model may return PNG, JPEG or WebP, and a cache
        // that guesses will look for the wrong file and miss on every lookup.
        // So the extensions a provider might use are declared alongside it, and
        // the store is asked about each in turn.
        const wanted: { kind: AssetKind; make: () => Promise<Asset>; payload: string; exts: string[] }[] = [
          { kind: "image", payload: `${s.title}\n${s.brief}`, exts: ["jpg", "png", "webp"], make: () => opts.providers.image.image(`${s.title}. ${s.brief}`, quality, ctx) },
          { kind: "audio", payload: s.text!, exts: ["wav", "mp3"], make: () => opts.providers.voice.speak(s.text!, quality, ctx) },
        ];

        for (const want of wanted) {
          const provider = want.kind === "image" ? opts.providers.image.id : opts.providers.voice.id;
          const hash = contentHash({ kind: want.kind, payload: want.payload, quality, provider });
          const cached = await artifacts.hasAny(hash, want.exts);
          if (cached) {
            reused++;
            const bytes = await import("node:fs/promises").then((fs) => fs.readFile(cached));
            parts.push({ kind: want.kind, bytes, ext: extname(cached).slice(1) });
            s.assets.push({ kind: want.kind, path: cached, hash });
            push(emit("segment.asset", { index: s.index, kind: want.kind, path: artifactPath(opts.root, cached), hash, reused: true, provider }));
            continue;
          }
          const made = await withRetry(want.make, retry, opts.sleep, ctx.signal);
          if (!made.ok) {
            failed++;
            push(emit("segment.failed", { index: s.index, stage: want.kind, reason: String(made.error), attempts: made.attempts }));
            return;
          }
          const path = await artifacts.put(hash, made.value);
          parts.push(made.value);
          s.assets.push({ kind: want.kind, path, hash });
          push(emit("segment.asset", { index: s.index, kind: want.kind, path: artifactPath(opts.root, path), hash, reused: false, provider }));
        }

        // Render keys on the artefacts' hashes, not on their bytes: identical
        // inputs give an identical clip, and the key stays short.
        const renderHash = contentHash({
          kind: "render",
          payload: s.assets.map((a) => a.hash).join("+"),
          quality,
          provider: opts.providers.renderer.id,
        });
        const cachedRender = await artifacts.has(renderHash, "bin");
        let renderPath = cachedRender;
        let wasReused = cachedRender !== null;
        if (!renderPath) {
          const rendered = await withRetry(() => opts.providers.renderer.render(parts, quality, ctx), retry, opts.sleep, ctx.signal);
          if (!rendered.ok) {
            failed++;
            push(emit("segment.failed", { index: s.index, stage: "render", reason: String(rendered.error), attempts: rendered.attempts }));
            return;
          }
          renderPath = await artifacts.put(renderHash, rendered.value);
        } else {
          reused++;
        }
        s.rendered = { path: renderPath, hash: renderHash };
        // Completion only ever moves forward, and only over a contiguous run
        // of finished segments: with a pool, segment 5 can finish before 3,
        // and a resume that trusted "highest finished" would skip 3 and 4.
        state.completed = highestContiguous(state.segments);
        await runs.save(state);
        push(emit("segment.rendered", { index: s.index, path: artifactPath(opts.root, renderPath), hash: renderHash, reused: wasReused, ms: Date.now() - segStart }));
      }),
      concurrency,
      { attempts: 1, baseMs: 0 },
      { sleep: opts.sleep, signal: ctx.signal },
    );

    let finished = false;
    work.then(() => { finished = true; wake?.(); wake = null; });
    for (;;) {
      while (queue.length) yield queue.shift()!;
      if (finished) break;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
    await work;
    while (queue.length) yield queue.shift()!;

    yield emit("phase.done", { phase: "assets", ms: Date.now() - assetsStart });
    yield emit("phase.done", { phase: "render", ms: Date.now() - assetsStart });

    state.status = "done";
    await runs.save(state);
    yield emit("run.done", { segments: state.segments.length, reused, failed, ms: Date.now() - started });
  } catch (err) {
    state.status = "failed";
    await runs.save(state).catch(() => {});
    const stage = err instanceof StageError ? err : null;
    yield emit("run.failed", {
      reason: String(stage ? stage.cause : err),
      completed: state.completed + 1,
      ...(stage ? { stage: stage.stage, attempts: stage.attempts } : {}),
    });
  }
}

async function checkWithGate(
  gate: Providers["gate"],
  text: string,
  ctx: { signal: AbortSignal },
): Promise<{ text: string; outcome: import("./events.js").GateOutcome } | null> {
  if (!gate) return null;
  try {
    return await gate.check(text, ctx);
  } catch (err) {
    return { text, outcome: { verdict: "kept", findings: [], rejected: `gate_error: ${String(err)}` } };
  }
}

/** Carries which phase gave up, and after how many tries. */
class StageError extends Error {
  constructor(readonly stage: string, readonly attempts: number, readonly cause: unknown) {
    super(`${stage} failed after ${attempts} attempt(s): ${String(cause)}`);
  }
}

/**
 * An artefact's identity on the stream: its path *within* the artefact store,
 * never including the store's own directory name. A consumer should be able to
 * mount the store wherever it likes without rewriting every event it receives.
 */
function artifactPath(root: string, absolute: string): string {
  return relative(join(root, "artifacts"), absolute);
}

/** The highest index such that every segment up to it has rendered. */
function highestContiguous(segments: SegmentState[]): number {
  let i = -1;
  for (const s of segments.slice().sort((a, b) => a.index - b.index)) {
    if (s.rendered) i = s.index; else break;
  }
  return i;
}

export async function ensureRoot(root: string): Promise<void> {
  await mkdir(join(root, "artifacts"), { recursive: true });
  await mkdir(join(root, "runs"), { recursive: true });
}
