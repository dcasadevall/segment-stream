/**
 * A demonstration gate.
 *
 * The real thing is its own repository — detection against a closed taxonomy,
 * minimal repair, a length guard, a rejection log. This is the smallest
 * implementation that exercises the *slot*: it shows where a correction pass
 * sits in the pipeline, what it is allowed to do, and what the stream reports
 * when it acts. It is not a fact checker and does not pretend to be one.
 *
 * The two rules it does implement are the two that matter structurally:
 *
 *   - A repair that changes more than 20 % of the length is refused. A gate
 *     with an unbounded rewrite budget stops being a correction pass and
 *     becomes a second author, and nobody reviews its output.
 *   - Anything unexpected fails open. The original text is kept and the
 *     incident is logged. A safety net that can halt the line is a worse
 *     failure than the one it was installed to prevent.
 */

import type { Ctx, Gate } from "../core/capabilities.js";
import type { GateOutcome } from "../core/events.js";

const MAX_LENGTH_DELTA = 0.2;

/**
 * The proportional guard stops meaning anything on a very short text: on a
 * six-character sentence, replacing every word of it costs 17 % of the length
 * and sails straight through. So a second guard measures how many words
 * survived, and refuses a repair that kept almost none of them.
 */
const MAX_REWRITTEN = 0.5;

/** A deliberately small, closed set. An open taxonomy cannot be measured. */
const PATTERNS: { cls: string; re: RegExp; repair: (m: string) => string }[] = [
  // Absolutes are the cheapest detectable overclaim in generated prose.
  { cls: "overclaim", re: /\b(always|never|everyone|nobody|all scientists)\b/gi, repair: (m) => ({ always: "usually", never: "rarely", everyone: "most people", nobody: "few people", "all scientists": "many scientists" })[m.toLowerCase()] ?? m },
  // A bare "proven" asserts a standard of evidence the text has not supplied.
  { cls: "unverifiable_claim", re: /\b(proven|proves)\b/gi, repair: (m) => (m.toLowerCase() === "proves" ? "suggests" : "supported") },
];

/** The reason a repair is refused, or null when it is within budget. */
function overBudget(before: string, after: string): string | null {
  const delta = Math.abs(after.length - before.length) / Math.max(1, before.length);
  if (delta > MAX_LENGTH_DELTA) {
    return `length_delta ${(delta * 100).toFixed(0)}% > ${MAX_LENGTH_DELTA * 100}%`;
  }
  const original = words(before);
  const rewritten = 1 - kept(original, words(after)) / Math.max(1, original.length);
  if (rewritten > MAX_REWRITTEN) {
    return `rewrote ${(rewritten * 100).toFixed(0)}% of the words`;
  }
  return null;
}

/**
 * Carry the original's capitalisation onto the replacement.
 *
 * Without this, repairing a sentence that opens with "Everyone" yields "most
 * people knows..." — the correction is right and the output still looks
 * broken, which is the fastest way to lose trust in a gate.
 */
function matchCase(original: string, replacement: string): string {
  if (original[0] && original[0] === original[0].toUpperCase() && original[0] !== original[0].toLowerCase()) {
    return replacement[0]!.toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

const words = (s: string) => s.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * How many of the original words the repair left alone, order-insensitively.
 *
 * Comparing index by index would be wrong: a replacement of a different word
 * count shifts everything after it, and a one-word fix would read as a total
 * rewrite. Multiset intersection asks the question actually being asked —
 * how much of the original survived.
 */
function kept(before: string[], after: string[]): number {
  const counts = new Map<string, number>();
  for (const w of after) counts.set(w, (counts.get(w) ?? 0) + 1);
  let survived = 0;
  for (const w of before) {
    const n = counts.get(w) ?? 0;
    if (n > 0) { counts.set(w, n - 1); survived++; }
  }
  return survived;
}

export class DemoGate implements Gate {
  readonly id = "demo:pattern-gate";
  /** Every decision, kept for inspection; the manifest ships it. */
  readonly log: { text: string; outcome: GateOutcome }[] = [];

  async check(text: string, _ctx: Ctx): Promise<{ text: string; outcome: GateOutcome }> {
    let result: { text: string; outcome: GateOutcome };
    try {
      const findings: string[] = [];
      let repaired = text;
      for (const { cls, re, repair } of PATTERNS) {
        // A fresh regex per use: a shared /g regex carries lastIndex between
        // calls and silently skips matches on the second string it sees.
        const scan = new RegExp(re.source, re.flags);
        if (scan.test(repaired)) {
          findings.push(cls);
          repaired = repaired.replace(new RegExp(re.source, re.flags), (m) => matchCase(m, repair(m)));
        }
      }

      if (findings.length === 0) {
        result = { text, outcome: { verdict: "clean", findings: [] } };
      } else {
        const rejected = overBudget(text, repaired);
        result = rejected
          ? { text, outcome: { verdict: "kept", findings, rejected } }
          : { text: repaired, outcome: { verdict: "repaired", findings } };
      }
    } catch (err) {
      // Fail open, loudly in the log and silently in the output.
      result = { text, outcome: { verdict: "kept", findings: [], rejected: `gate_error: ${String(err)}` } };
    }
    this.log.push(result);
    return result;
  }
}
