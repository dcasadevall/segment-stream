/**
 * The wire contract.
 *
 * One run produces exactly one ordered stream of these. A client that
 * understands this file understands the whole system: everything else here is
 * an implementation detail of how the events come to be emitted.
 *
 * Two rules hold for every event, and the tests enforce them:
 *
 *  1. A run ends with exactly one terminal event (`run.done` or `run.failed`),
 *     and nothing follows it. A stream that just stops is indistinguishable
 *     from a dropped connection, and a client cannot tell "finished" from
 *     "crashed" without being told.
 *  2. `seq` increases by one, with no gaps, for the life of the run. A client
 *     that reconnects knows precisely what it missed rather than guessing.
 */

export type Phase = "structure" | "content" | "assets" | "render";

export type AssetKind = "image" | "audio" | "video";

/** Fields every event carries. */
type Envelope = {
  /** Monotonic, gapless, starting at 0. */
  seq: number;
  runId: string;
  /** Milliseconds since the run started. Relative, so recordings diff cleanly. */
  at: number;
};

export type RunStarted = Envelope & {
  type: "run.started";
  /** Hash of (input + settings + quality). Two identical runs share it. */
  inputHash: string;
};

export type PhaseStarted = Envelope & {
  type: "phase.started";
  phase: Phase;
};

export type PhaseDone = Envelope & {
  type: "phase.done";
  phase: Phase;
  /** Wall-clock milliseconds the phase took. */
  ms: number;
};

export type SegmentPlanned = Envelope & {
  type: "segment.planned";
  index: number;
  /** How many segments the run will have. Known once `structure` completes. */
  total: number;
  title: string;
};

export type SegmentContent = Envelope & {
  type: "segment.content";
  index: number;
  text: string;
  /** Present when a gate is installed and it acted on this segment. */
  gate?: GateOutcome;
};

export type SegmentAsset = Envelope & {
  type: "segment.asset";
  index: number;
  kind: AssetKind;
  /** The artefact's path inside the artefact store, e.g. "f3/f3168252….png". */
  path: string;
  /** Content hash of the artefact's inputs; the reuse key. */
  hash: string;
  /** True when this artefact was found in the store rather than generated. */
  reused: boolean;
  /** Which capability implementation answered, e.g. "fake:image". */
  provider: string;
};

export type SegmentRendered = Envelope & {
  type: "segment.rendered";
  index: number;
  /** The clip's path inside the artefact store. */
  path: string;
  hash: string;
  reused: boolean;
  /** Milliseconds from this segment's first asset request to its render. */
  ms: number;
};

/** A stage failed after its retries were spent. The run may still continue. */
export type SegmentFailed = Envelope & {
  type: "segment.failed";
  index: number;
  stage: string;
  reason: string;
  /** How many attempts were made. Without it, "rate limited" reads as giving up at once. */
  attempts: number;
};

export type RunDone = Envelope & {
  type: "run.done";
  segments: number;
  /** Segments served from the artefact store rather than regenerated. */
  reused: number;
  failed: number;
  ms: number;
};

export type RunFailed = Envelope & {
  type: "run.failed";
  reason: string;
  /** Segments completed before the failure; a resume starts after these. */
  completed: number;
  /** The phase that gave up, when a phase is what ended the run. */
  stage?: string;
  attempts?: number;
};

export type GateOutcome = {
  /** "clean" — nothing found. "repaired" — rewritten. "kept" — failed open. */
  verdict: "clean" | "repaired" | "kept";
  /** Problem classes the gate reported. Empty when clean. */
  findings: string[];
  /** Why a repair was refused, when it was. */
  rejected?: string;
};

export type RunEvent =
  | RunStarted
  | PhaseStarted
  | PhaseDone
  | SegmentPlanned
  | SegmentContent
  | SegmentAsset
  | SegmentRendered
  | SegmentFailed
  | RunDone
  | RunFailed;

export type RunEventType = RunEvent["type"];

export function isTerminal(e: RunEvent): e is RunDone | RunFailed {
  return e.type === "run.done" || e.type === "run.failed";
}

/**
 * Serialise one event as an SSE frame.
 *
 * The event name goes on the `event:` line so a browser can
 * `addEventListener("segment.asset", ...)` instead of parsing every frame, and
 * `id:` carries `seq` so the browser's own `Last-Event-ID` reconnect header
 * gives the server the resume point for free.
 */
export function toSSE(e: RunEvent): string {
  return `event: ${e.type}\nid: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`;
}
