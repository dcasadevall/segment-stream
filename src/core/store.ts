/**
 * Artefact store and run state, both on plain files.
 *
 * A database would be the production answer; a directory is the answer that
 * someone can clone and read. The shape is the same either way: artefacts
 * keyed by content hash and shared across runs, run state written after each
 * completed segment so a crash costs one segment and not the whole run.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Asset } from "./capabilities.js";

export class ArtifactStore {
  /** Hits and misses, surfaced in the run summary so reuse is visible. */
  hits = 0;
  misses = 0;

  constructor(private readonly root: string) {}

  private pathFor(hash: string, ext: string) {
    // Two-character shard: a flat directory of artefacts gets unpleasant to
    // list long before it gets slow.
    return join(this.root, "artifacts", hash.slice(0, 2), `${hash}.${ext}`);
  }

  async has(hash: string, ext: string): Promise<string | null> {
    const p = this.pathFor(hash, ext);
    if (existsSync(p)) {
      this.hits++;
      return p;
    }
    this.misses++;
    return null;
  }

  /**
   * The same artefact under any extension its provider might have chosen.
   *
   * The hash identifies the *request*, not the encoding, so a provider that
   * switches from PNG to JPEG still answers the same question — and a cache
   * that insisted on one extension would silently regenerate everything.
   */
  async hasAny(hash: string, exts: string[]): Promise<string | null> {
    for (const ext of exts) {
      const p = this.pathFor(hash, ext);
      if (existsSync(p)) {
        this.hits++;
        return p;
      }
    }
    this.misses++;
    return null;
  }

  async put(hash: string, asset: Asset): Promise<string> {
    const p = this.pathFor(hash, asset.ext);
    await mkdir(dirname(p), { recursive: true });
    // Write-then-rename: a reader must never find a half-written artefact at a
    // hash that claims to be complete. Rename is atomic within a filesystem.
    const tmp = tempName(p);
    await writeFile(tmp, asset.bytes);
    await rename(tmp, p);
    return p;
  }
}

/**
 * A unique scratch path for a write-then-rename.
 *
 * The pid alone is not enough: the asset pool has several writers inside one
 * process, so two concurrent saves of the same file would pick the same temp
 * name, and whichever renamed second would find its own file already moved and
 * fail with ENOENT. Random bytes make the name unique per *call*, which is the
 * granularity that actually matters here.
 */
function tempName(target: string): string {
  return `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
}

export type SegmentState = {
  index: number;
  title: string;
  brief: string;
  text?: string;
  assets: { kind: string; path: string; hash: string }[];
  rendered?: { path: string; hash: string };
};

export type RunState = {
  runId: string;
  inputHash: string;
  input: string;
  settings: Record<string, unknown>;
  outlineTitle?: string;
  segments: SegmentState[];
  /** Highest segment index fully rendered. -1 before the first. */
  completed: number;
  status: "running" | "done" | "failed";
  updatedAt: string;
};

export class RunStore {
  constructor(private readonly root: string) {}

  private file(runId: string) {
    return join(this.root, "runs", `${runId}.json`);
  }

  /**
   * Saves are serialised through this chain.
   *
   * Run state is one shared object mutated by several pool workers, so two
   * concurrent saves can interleave their serialisation and their rename.
   * Queueing them costs nothing at this volume and makes the file on disk
   * always a state the run actually passed through.
   */
  private writing: Promise<void> = Promise.resolve();

  async save(state: RunState): Promise<void> {
    const next = this.writing.then(async () => {
      const p = this.file(state.runId);
      await mkdir(dirname(p), { recursive: true });
      const tmp = tempName(p);
      await writeFile(tmp, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2));
      await rename(tmp, p);
    });
    // Keep the chain alive even if one save fails, or every later save is
    // poisoned by an error that has already been reported.
    this.writing = next.catch(() => {});
    return next;
  }

  async load(runId: string): Promise<RunState | null> {
    const p = this.file(runId);
    if (!existsSync(p)) return null;
    return JSON.parse(await readFile(p, "utf8")) as RunState;
  }
}

/** Deterministic run id: a resume needs to find the same run by the same name. */
export function runIdFor(inputHash: string, salt = ""): string {
  return createHash("sha256").update(`${inputHash}:${salt}`).digest("hex").slice(0, 12);
}
