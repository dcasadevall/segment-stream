import { test } from "node:test";
import assert from "node:assert/strict";
import { contentHash, runHash } from "../src/core/hash.js";

const base = { kind: "image", payload: "a brass astrolabe", quality: "standard", provider: "fake:image" };

test("the same request hashes the same", () => {
  assert.equal(contentHash(base), contentHash({ ...base }));
});

test("quality is part of the key", () => {
  // The bug this guards: hashing the prompt alone serves a draft artefact to a
  // run that asked for high, which looks like a bad model rather than a cache
  // that forgot what it was asked for.
  assert.notEqual(contentHash(base), contentHash({ ...base, quality: "high" }));
});

test("the provider is part of the key", () => {
  assert.notEqual(contentHash(base), contentHash({ ...base, provider: "other:image" }));
});

test("the kind is part of the key", () => {
  // Same text to a voice model and an image model are different artefacts.
  assert.notEqual(contentHash(base), contentHash({ ...base, kind: "audio" }));
});

test("edge whitespace does not change the key", () => {
  assert.equal(contentHash(base), contentHash({ ...base, payload: `  ${base.payload}\n` }));
});

test("interior whitespace does change the key", () => {
  assert.notEqual(contentHash(base), contentHash({ ...base, payload: "a  brass astrolabe" }));
});

test("run hash is stable over settings key order", () => {
  const a = runHash("doc", { quality: "high", maxSegments: 4 });
  const b = runHash("doc", { maxSegments: 4, quality: "high" });
  assert.equal(a, b);
});

test("run hash changes with the settings", () => {
  assert.notEqual(runHash("doc", { quality: "high" }), runHash("doc", { quality: "draft" }));
});
