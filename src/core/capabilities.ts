/**
 * Capability interfaces.
 *
 * The pipeline never imports a vendor SDK. It asks for a `TextModel`, and
 * something — a fake, an HTTP adapter, a cache in front of either — answers.
 * Every implementation announces itself with a `provider:model` id that is
 * recorded on the artefact, so a run is reproducible from its manifest alone.
 *
 * Each call takes an `AbortSignal`. A run that is cancelled mid-fan-out must
 * stop paying for work nobody is waiting for, and that only happens if the
 * signal reaches the request.
 */

import type { AssetKind } from "./events.js";

export type Quality = "draft" | "standard" | "high";

export type Ctx = {
  signal: AbortSignal;
};

export type Outline = {
  title: string;
  segments: { title: string; brief: string }[];
};

export interface TextModel {
  /** `provider:model`, e.g. "fake:text" or "openai:gpt-4o-mini". */
  readonly id: string;
  /** Phase 1: a document in, an ordered outline out. */
  outline(input: string, maxSegments: number, ctx: Ctx): Promise<Outline>;
  /** Phase 2: one segment's brief in, its narration out. */
  write(title: string, brief: string, ctx: Ctx): Promise<string>;
}

export type Asset = {
  kind: AssetKind;
  /** Artefact bytes. Deliberately not a URL: the store owns placement. */
  bytes: Uint8Array;
  /** File extension without the dot, so the store can name the file. */
  ext: string;
};

export interface ImageModel {
  readonly id: string;
  image(prompt: string, quality: Quality, ctx: Ctx): Promise<Asset>;
}

export interface VoiceModel {
  readonly id: string;
  speak(text: string, quality: Quality, ctx: Ctx): Promise<Asset>;
}

export interface Renderer {
  readonly id: string;
  /** Combine one segment's assets into the finished clip. */
  render(parts: Asset[], quality: Quality, ctx: Ctx): Promise<Asset>;
}

/**
 * The optional slot where a correction pass plugs in.
 *
 * Returning the text unchanged is always valid — that is what "fail open"
 * means here, and it is why the interface returns text rather than throwing.
 * A gate that can block the pipeline is a gate that takes production down on
 * its own bad day.
 */
export interface Gate {
  readonly id: string;
  check(text: string, ctx: Ctx): Promise<{ text: string; outcome: import("./events.js").GateOutcome }>;
}

export type Providers = {
  text: TextModel;
  image: ImageModel;
  voice: VoiceModel;
  renderer: Renderer;
  gate?: Gate;
};
