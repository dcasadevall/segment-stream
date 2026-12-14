/**
 * A bounded worker pool with per-task retries.
 *
 * Fan-out without a bound is the easiest way to turn a provider's rate limit
 * into a run-ending failure: twenty segments times three assets is sixty
 * simultaneous requests, and the sixtieth is the one that 429s. The pool keeps
 * at most `limit` in flight and starts the next task the instant a slot frees,
 * rather than in rounds — a round-based implementation runs at the speed of
 * its slowest member, which for model calls is a wide spread.
 */

export type RetryPolicy = {
  /** Total attempts, including the first. 1 means "do not retry". */
  attempts: number;
  /** Delay before attempt n is `baseMs * 2^(n-1)`. */
  baseMs: number;
  /** Return false for errors that retrying cannot fix. */
  retryable?: (err: unknown) => boolean;
};

export const noRetry: RetryPolicy = { attempts: 1, baseMs: 0 };

export type Task<T> = () => Promise<T>;

export type Settled<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; error: unknown; attempts: number };

/** Hook so tests do not sit through real backoff. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const realSleep: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (ms <= 0) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true },
    );
  });

export async function withRetry<T>(
  task: Task<T>,
  policy: RetryPolicy,
  sleep: Sleep = realSleep,
  signal?: AbortSignal,
): Promise<Settled<T>> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= policy.attempts; attempt++) {
    if (signal?.aborted) return { ok: false, error: signal.reason, attempts: attempt - 1 };
    try {
      return { ok: true, value: await task(), attempts: attempt };
    } catch (err) {
      lastError = err;
      const canRetry = policy.retryable ? policy.retryable(err) : true;
      if (!canRetry || attempt === policy.attempts) {
        return { ok: false, error: err, attempts: attempt };
      }
      await sleep(policy.baseMs * 2 ** (attempt - 1), signal);
    }
  }
  return { ok: false, error: lastError, attempts: policy.attempts };
}

/**
 * Run every task with at most `limit` in flight, preserving input order in the
 * results. Never rejects: one failed asset must not discard the fifty that
 * succeeded, so failures come back as values and the caller decides.
 */
export async function pool<T>(
  tasks: Task<T>[],
  limit: number,
  policy: RetryPolicy = noRetry,
  opts: { sleep?: Sleep; signal?: AbortSignal; onStart?: (i: number) => void } = {},
): Promise<Settled<T>[]> {
  if (limit < 1) throw new RangeError(`pool limit must be >= 1, got ${limit}`);
  const results = new Array<Settled<T>>(tasks.length);
  let next = 0;

  const worker = async () => {
    for (;;) {
      const i = next++;
      const task = tasks[i];
      if (task === undefined) return;
      opts.onStart?.(i);
      results[i] = await withRetry(task, policy, opts.sleep, opts.signal);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}
