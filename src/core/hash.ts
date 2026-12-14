/**
 * Content addressing.
 *
 * An artefact is identified by what was asked for, never by when it was asked.
 * Change the prompt, the quality or the provider and you get a different key;
 * change nothing and you get the same file back without paying for it again.
 *
 * Quality is part of the key on purpose. The tempting shortcut is to hash the
 * prompt alone and treat quality as a rendering detail, which quietly serves a
 * draft-quality image to a run that asked for high and looks, from the
 * outside, like the model having an off day.
 */

import { createHash } from "node:crypto";

export type HashInput = {
  /** What the artefact is: "image", "voice", "render", "outline". */
  kind: string;
  /** The request itself — prompt, text, or the parts being combined. */
  payload: string;
  quality: string;
  /** `provider:model`. Two models given the same prompt are not interchangeable. */
  provider: string;
};

/**
 * Stable over key order and whitespace at the edges, because neither changes
 * what was asked for, and both change often enough to wreck a cache.
 */
export function contentHash(input: HashInput): string {
  const canonical = JSON.stringify({
    kind: input.kind.trim(),
    payload: input.payload.trim(),
    quality: input.quality.trim(),
    provider: input.provider.trim(),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/** The run's own identity: same input and settings, same hash. */
export function runHash(input: string, settings: Record<string, unknown>): string {
  const keys = Object.keys(settings).sort();
  const canonical = JSON.stringify([input.trim(), keys.map((k) => [k, settings[k]])]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}
