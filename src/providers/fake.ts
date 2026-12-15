/**
 * Fake providers.
 *
 * These are not stubs that return empty values. Each does a real, if crude,
 * job and takes real time, so the pipeline follows the same branches it would
 * against live models — including the slow ones and the failing ones. A fake
 * that always succeeds instantly hides exactly the paths worth testing: the
 * pool never saturates, retries never fire, and the progress stream arrives in
 * one burst that looks nothing like production.
 *
 * Everything is seeded. Two runs of the same input produce byte-identical
 * artefacts, which is what lets the content-hash tests assert exact values.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Asset, Ctx, ImageModel, Outline, Quality, Renderer, TextModel, VoiceModel } from "../core/capabilities.js";

/** xorshift32 — tiny, deterministic, and good enough to spread work out. */
function seeded(seed: string) {
  let s = 0;
  for (const ch of seed) s = (s * 31 + ch.charCodeAt(0)) | 0;
  s = s || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 1000) / 1000;
  };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason ?? new Error("aborted")); }, { once: true });
  });
}

export type FakeOptions = {
  /** Scales every simulated latency. 0 makes the suite instant. */
  speed?: number;
  /** Fraction of calls that fail transiently, to exercise retries. */
  failureRate?: number;
};

/** Marks errors the retry policy should treat as worth another attempt. */
export class TransientError extends Error {
  readonly transient = true;
}

class Base {
  protected readonly rand: () => number;
  constructor(seed: string, protected readonly opts: FakeOptions) {
    this.rand = seeded(seed);
  }
  protected async work(ms: number, ctx: Ctx, label: string, o: { canFail?: boolean } = {}) {
    await delay(ms * (this.opts.speed ?? 1), ctx.signal);
    if (o.canFail !== false && this.rand() < (this.opts.failureRate ?? 0)) {
      throw new TransientError(`${label} is rate limited`);
    }
  }
}

export class FakeTextModel extends Base implements TextModel {
  readonly id = "fake:text";
  constructor(opts: FakeOptions = {}) { super("text", opts); }

  async outline(input: string, maxSegments: number, ctx: Ctx): Promise<Outline> {
    // Structure is deliberately exempt from the simulated failure rate. It is
    // a single call with no partial result to salvage, so failing it ends the
    // run before anything is on screen — which demonstrates nothing. The
    // failure rate exists to show per-segment retries and partial results, and
    // those only happen downstream of here.
    await this.work(120, ctx, "outline", { canFail: false });
    // Real segmentation on paragraph boundaries, falling back to sentences:
    // crude, but it genuinely depends on the input, so different documents
    // produce different outlines and the demo is not a canned animation.
    const blocks = input
      .split(/\n\s*\n/)
      .map((b) => b.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const source = blocks.length > 1 ? blocks : input.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
    const chosen = source.slice(0, Math.max(1, maxSegments));
    return {
      title: titleOf(chosen[0] ?? input) || "Untitled",
      segments: chosen.map((block) => ({ title: titleOf(block), brief: block })),
    };
  }

  async write(title: string, brief: string, ctx: Ctx): Promise<string> {
    await this.work(180, ctx, "write");
    // The title is the brief's own opening words, so prefixing it always
    // stutters — "Sailors wanted something simpler The mariners. Sailors
    // wanted something simpler. The mariner's astrolabe..." — and an exact
    // prefix test does not catch it, because the title can run across a
    // sentence boundary. The body already opens with those words; there is
    // nothing for a prefix to add.
    return brief.split(/(?<=[.!?])\s+/).filter(Boolean).slice(0, 3).join(" ");
  }
}

function titleOf(block: string): string {
  // Take from the first sentence only: a title that runs past a full stop
  // reads as two half-thoughts stuck together ("Sailors wanted something
  // simpler The mariners").
  const firstSentence = block.split(/(?<=[.!?])\s+/)[0] ?? block;
  const words = firstSentence.replace(/[^\p{L}\p{N}\s]/gu, "").split(/\s+/).filter(Boolean);
  return words.slice(0, 6).join(" ") || "Segment";
}

/**
 * Serves one of a handful of real photographs shipped with the repository,
 * chosen deterministically from the prompt.
 *
 * The earlier version generated a 64x64 colour gradient. It was honest about
 * being a fake, and it made the whole demo look like a test harness rather
 * than a generation pipeline — the thing on screen has to be recognisable as
 * the *kind* of artefact the real system produces, or the stream it arrives on
 * means nothing to the person watching.
 *
 * These are stand-ins, not output: a real image model would draw the segment's
 * own subject. The best a fake can do is pick the *least wrong* one — it scores
 * each candidate on words shared with the prompt and takes the best match,
 * falling back to a hash when nothing matches. A purely hash-based choice put a
 * workshop next to a paragraph about astrolabes, which is worse than a grey
 * square: a mismatched photograph looks like the pipeline wiring the wrong
 * asset to the wrong segment.
 *
 * Selection stays deterministic either way, so the same prompt always gets the
 * same picture, reuse is visibly the same image, and the run is reproducible
 * without a network call or a key. The gradient encoder below covers the case
 * where the asset directory is missing.
 */
export class FakeImageModel extends Base implements ImageModel {
  readonly id = "fake:image";
  private readonly stock: string[];

  constructor(opts: FakeOptions = {}) {
    super("image", opts);
    this.stock = listStock();
  }

  async image(prompt: string, quality: Quality, ctx: Ctx): Promise<Asset> {
    await this.work(quality === "high" ? 400 : 250, ctx, "image");

    let h = 0;
    for (const ch of prompt) h = (h * 131 + ch.charCodeAt(0)) >>> 0;

    const pick = this.stock.length ? (bestMatch(prompt, this.stock) ?? this.stock[h % this.stock.length]) : undefined;
    if (pick) {
      return { kind: "image", bytes: readFileSync(pick), ext: "jpg" };
    }
    // No assets on disk: fall back to the generated gradient so the pipeline
    // still runs end to end.
    const rgb: [number, number, number] = [(h >> 16) & 0xff, (h >> 8) & 0xff, h & 0xff];
    return { kind: "image", bytes: solidPng(64, 64, rgb), ext: "png" };
  }
}

/**
 * The stand-in whose subject the prompt actually mentions.
 *
 * Each file is named after what it shows, so matching on the filename is
 * enough: "astrolabe.jpg" for a paragraph about astrolabes. Returns null when
 * nothing matches, leaving the caller to fall back to a stable hash.
 */
function bestMatch(prompt: string, stock: string[]): string | undefined {
  const words = new Set(prompt.toLowerCase().match(/[a-z]+/g) ?? []);
  for (const file of stock) {
    const subject = basename(file, ".jpg");
    // "steam-engine" matches a prompt containing either "steam" or "engine".
    if (subject.split("-").some((part) => words.has(part))) return file;
  }
  return undefined;
}

/** The shipped stand-in photographs, sorted so the choice is stable. */
function listStock(): string[] {
  const dir = fileURLToPath(new URL("../../../assets/stock", import.meta.url));
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jpg"))
    .sort()
    .map((f) => join(dir, f));
}

/** A real WAV: a sine tone whose length tracks the text. Plays in any browser. */
export class FakeVoiceModel extends Base implements VoiceModel {
  readonly id = "fake:voice";
  constructor(opts: FakeOptions = {}) { super("voice", opts); }

  async speak(text: string, quality: Quality, ctx: Ctx): Promise<Asset> {
    await this.work(quality === "high" ? 320 : 200, ctx, "voice");
    // ~14 characters a second is roughly speaking pace; the demo's progress
    // bar then has a plausible duration to show.
    const seconds = Math.min(8, Math.max(0.4, text.length / 14));
    return { kind: "audio", bytes: tone(seconds, 220 + (text.length % 12) * 20), ext: "wav" };
  }
}

/**
 * The fake renderer concatenates its parts with a small header instead of
 * shelling out to FFmpeg. The contract that matters — "assets in, one artefact
 * out, deterministic for the same inputs" — is identical, and a real renderer
 * swaps in without the pipeline noticing.
 */
export class FakeRenderer extends Base implements Renderer {
  readonly id = "fake:render";
  constructor(opts: FakeOptions = {}) { super("render", opts); }

  async render(parts: Asset[], quality: Quality, ctx: Ctx): Promise<Asset> {
    await this.work(quality === "high" ? 500 : 300, ctx, "render");
    const header = Buffer.from(`SEGSTREAM/1 ${quality} ${parts.map((p) => `${p.kind}:${p.bytes.length}`).join(",")}\n`);
    return { kind: "video", bytes: Buffer.concat([header, ...parts.map((p) => Buffer.from(p.bytes))]), ext: "bin" };
  }
}

// --- minimal encoders ------------------------------------------------------

function crc32(buf: Uint8Array): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function adler32(buf: Uint8Array): number {
  let a = 1, b = 0;
  for (const byte of buf) { a = (a + byte) % 65521; b = (b + a) % 65521; }
  return ((b << 16) | a) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** PNG with stored (uncompressed) deflate blocks — valid, and no zlib needed. */
function solidPng(w: number, h: number, [r, g, b]: [number, number, number]): Uint8Array {
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    raw[row] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const p = row + 1 + x * 3;
      // A soft diagonal gradient, so the image is obviously an image.
      const k = (x + y) / (w + h);
      raw[p] = Math.round(r * (0.55 + 0.45 * k));
      raw[p + 1] = Math.round(g * (0.55 + 0.45 * k));
      raw[p + 2] = Math.round(b * (0.55 + 0.45 * k));
    }
  }
  const blocks: Buffer[] = [];
  for (let off = 0; off < raw.length; off += 0xffff) {
    const slice = raw.subarray(off, Math.min(off + 0xffff, raw.length));
    const head = Buffer.alloc(5);
    head[0] = off + slice.length >= raw.length ? 1 : 0;
    head.writeUInt16LE(slice.length, 1);
    head.writeUInt16LE(~slice.length & 0xffff, 3);
    blocks.push(head, Buffer.from(slice));
  }
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(adler32(raw));
  const idat = Buffer.concat([Buffer.from([0x78, 0x01]), ...blocks, checksum]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // colour type: truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array()),
  ]);
}

/** 8-bit mono PCM WAV. */
function tone(seconds: number, hz: number): Uint8Array {
  const rate = 8000;
  const n = Math.floor(seconds * rate);
  const data = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    // Fade the envelope in and out so it does not click at the edges.
    const env = Math.min(1, i / 400, (n - i) / 400);
    data[i] = Math.round(128 + 100 * env * Math.sin((2 * Math.PI * hz * i) / rate));
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + n, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);   // PCM
  header.writeUInt16LE(1, 22);   // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(n, 40);
  return Buffer.concat([header, data]);
}
