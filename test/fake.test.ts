import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeImageModel, FakeTextModel, FakeVoiceModel } from "../src/providers/fake.js";

const ctx = { signal: new AbortController().signal };

test("the fake image is a real, decodable image", async () => {
  // A fake that returns bytes the browser refuses to draw would make the demo
  // look broken for a reason that has nothing to do with the pipeline.
  const asset = await new FakeImageModel({ speed: 0 }).image("astrolabe", "standard", ctx);
  const bytes = Buffer.from(asset.bytes);

  if (asset.ext === "jpg") {
    // SOI ... EOI: a real JPEG, which is what the shipped stand-ins are.
    assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
    assert.deepEqual([...bytes.subarray(-2)], [0xff, 0xd9]);
    assert.ok(bytes.length > 2000, "a photograph, not a stub");
  } else {
    // The gradient fallback, used when the asset directory is absent.
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(bytes.subarray(12, 16).toString("ascii"), "IHDR");
    assert.ok(bytes.includes(Buffer.from("IEND", "ascii")));
  }
});

test("the fake voice is a real WAV whose length tracks the text", async () => {
  const voice = new FakeVoiceModel({ speed: 0 });
  const short = await voice.speak("one", "standard", ctx);
  const long = await voice.speak("one two three four five six seven eight", "standard", ctx);
  assert.equal(Buffer.from(short.bytes).subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(Buffer.from(short.bytes).subarray(8, 12).toString("ascii"), "WAVE");
  assert.ok(long.bytes.length > short.bytes.length);
});

test("the fakes are deterministic", async () => {
  const a = await new FakeImageModel({ speed: 0 }).image("astrolabe", "standard", ctx);
  const b = await new FakeImageModel({ speed: 0 }).image("astrolabe", "standard", ctx);
  assert.deepEqual(Buffer.from(a.bytes), Buffer.from(b.bytes));
});

test("different prompts produce different images", async () => {
  const model = new FakeImageModel({ speed: 0 });
  const a = await model.image("astrolabe", "standard", ctx);
  const b = await model.image("microscope", "standard", ctx);
  assert.notDeepEqual(Buffer.from(a.bytes), Buffer.from(b.bytes));
});

test("the outline depends on the input", async () => {
  const text = new FakeTextModel({ speed: 0 });
  const a = await text.outline("One thing.\n\nTwo thing.\n\nThree thing.", 3, ctx);
  const b = await text.outline("Entirely different.\n\nSecond paragraph here.", 3, ctx);
  assert.equal(a.segments.length, 3);
  assert.equal(b.segments.length, 2);
  assert.notEqual(a.segments[0]!.title, b.segments[0]!.title);
});

test("the narration does not stutter its own title back at itself", async () => {
  // The title is drawn from the brief's opening words, so prefixing it to the
  // body repeated the same phrase twice in every card — visible in the demo,
  // invisible to a test that only checked the text was non-empty.
  const text = new FakeTextModel({ speed: 0 });
  const brief = "Sailors wanted something simpler. The mariner's astrolabe threw away the star map.";
  const { segments } = await text.outline(brief, 1, ctx);
  const title = segments[0]!.title;
  const body = await text.write(title, brief, ctx);

  const opening = body.slice(0, title.length + 2).toLowerCase();
  assert.equal(body.toLowerCase().lastIndexOf(opening.slice(0, 20)), 0,
    "the opening words must not appear twice");
});

test("a title stops at the first sentence", async () => {
  const text = new FakeTextModel({ speed: 0 });
  const { segments } = await text.outline("Short one. A second sentence follows here.", 1, ctx);
  assert.equal(segments[0]!.title, "Short one");
});

test("a cancelled call rejects rather than finishing its work", async () => {
  const controller = new AbortController();
  const slow = new FakeImageModel({ speed: 1 }).image("x", "high", { signal: controller.signal });
  controller.abort(new Error("cancelled"));
  await assert.rejects(() => slow);
});
