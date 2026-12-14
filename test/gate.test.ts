import { test } from "node:test";
import assert from "node:assert/strict";
import { DemoGate } from "../src/gate/demo-gate.js";

const ctx = { signal: new AbortController().signal };

test("clean text passes through untouched", async () => {
  const gate = new DemoGate();
  const text = "The astrolabe measures the angle between a star and the horizon.";
  const out = await gate.check(text, ctx);
  assert.equal(out.text, text);
  assert.equal(out.outcome.verdict, "clean");
  assert.deepEqual(out.outcome.findings, []);
});

test("an overclaim is repaired, and the class is reported", async () => {
  const gate = new DemoGate();
  const out = await gate.check("Everyone knows it always works.", ctx);
  assert.equal(out.outcome.verdict, "repaired");
  assert.deepEqual(out.outcome.findings, ["overclaim"]);
  assert.match(out.text, /Most people/i);
  assert.match(out.text, /usually/i);
});

test("the second string is scanned as thoroughly as the first", async () => {
  // A module-level /g regex keeps lastIndex between calls and silently skips
  // matches in the next string it sees — the kind of bug that only shows up on
  // segment 2 of a real run.
  const gate = new DemoGate();
  await gate.check("Everyone agrees it always works.", ctx);
  const second = await gate.check("Everyone agrees it always works.", ctx);
  assert.equal(second.outcome.verdict, "repaired");
});

test("a repair that rewrites most of the words is refused", async () => {
  // The proportional budget alone would allow this: two of the three words
  // change, but the length barely moves. The word-survival guard catches it.
  const gate = new DemoGate();
  const text = "Everyone always knows.";
  const out = await gate.check(text, ctx);
  assert.equal(out.text, text, "the original must survive a refused repair");
  assert.equal(out.outcome.verdict, "kept");
  assert.match(out.outcome.rejected ?? "", /rewrote/);
});

test("a repair that blows the length budget is refused", async () => {
  // "Nobody." -> "few people." is a 57 % length change on one short word.
  const gate = new DemoGate();
  const out = await gate.check("Nobody.", ctx);
  assert.equal(out.text, "Nobody.");
  assert.equal(out.outcome.verdict, "kept");
  assert.match(out.outcome.rejected ?? "", /length_delta/);
});

test("a proportionate repair on a long text is accepted", async () => {
  const gate = new DemoGate();
  const text = "The instrument always worked at sea, and everyone who sailed with one came to rely on its readings.";
  const out = await gate.check(text, ctx);
  assert.equal(out.outcome.verdict, "repaired");
  assert.match(out.text, /usually/);
});

test("every decision is logged, including the ones that changed nothing", async () => {
  const gate = new DemoGate();
  await gate.check("A clean sentence.", ctx);
  await gate.check("All scientists study the brass plate carefully.", ctx);
  await gate.check("Everyone always knows.", ctx);
  assert.equal(gate.log.length, 3);
  assert.deepEqual(gate.log.map((l) => l.outcome.verdict), ["clean", "repaired", "kept"]);
});
