import { test } from "node:test";
import assert from "node:assert/strict";
import { pool, withRetry, type RetryPolicy } from "../src/core/pool.js";

const instant = async () => {};

test("never exceeds the limit, and uses all of it", async () => {
  let inFlight = 0;
  let peak = 0;
  const tasks = Array.from({ length: 20 }, () => async () => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return 1;
  });
  await pool(tasks, 4);
  assert.equal(peak, 4, "should saturate the pool");
  assert.ok(peak <= 4, "must never exceed the limit");
});

test("results keep input order even when tasks finish out of order", async () => {
  // The slot that frees first takes the next task, so completion order and
  // input order genuinely differ here — which is the point.
  const tasks = [80, 10, 60, 5, 30].map((ms, i) => async () => {
    await new Promise((r) => setTimeout(r, ms));
    return i;
  });
  const out = await pool(tasks, 2);
  assert.deepEqual(out.map((r) => (r.ok ? r.value : null)), [0, 1, 2, 3, 4]);
});

test("starts the next task as a slot frees, not in rounds", async () => {
  const order: number[] = [];
  const tasks = [50, 1, 1, 1].map((ms) => async () => { await new Promise((r) => setTimeout(r, ms)); });
  await pool(tasks, 2, undefined, { onStart: (i) => order.push(i) });
  // With rounds, task 3 could not start until the 50 ms task finished.
  assert.deepEqual(order, [0, 1, 2, 3]);
});

test("one failure does not discard the successes", async () => {
  const tasks = [
    async () => "a",
    async () => { throw new Error("boom"); },
    async () => "c",
  ];
  const out = await pool(tasks, 3);
  assert.equal(out[0]!.ok, true);
  assert.equal(out[1]!.ok, false);
  assert.equal(out[2]!.ok, true);
});

test("retries transient failures and then succeeds", async () => {
  let calls = 0;
  const policy: RetryPolicy = { attempts: 3, baseMs: 1 };
  const out = await withRetry(async () => {
    if (++calls < 3) throw new Error("rate limited");
    return "ok";
  }, policy, instant);
  assert.deepEqual(out, { ok: true, value: "ok", attempts: 3 });
});

test("does not retry what retrying cannot fix", async () => {
  let calls = 0;
  const policy: RetryPolicy = {
    attempts: 5,
    baseMs: 1,
    retryable: (err) => (err as Error).message !== "malformed",
  };
  const out = await withRetry(async () => { calls++; throw new Error("malformed"); }, policy, instant);
  assert.equal(calls, 1, "a bad request must not burn the retry budget");
  assert.equal(out.ok, false);
});

test("backoff is exponential", async () => {
  const waits: number[] = [];
  await withRetry(
    async () => { throw new Error("x"); },
    { attempts: 4, baseMs: 100 },
    async (ms) => { waits.push(ms); },
  );
  assert.deepEqual(waits, [100, 200, 400]);
});

test("a limit below one is rejected rather than hanging", async () => {
  await assert.rejects(() => pool([async () => 1], 0), RangeError);
});

test("an empty task list resolves immediately", async () => {
  assert.deepEqual(await pool([], 4), []);
});
