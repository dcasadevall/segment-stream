#!/usr/bin/env node
/**
 * The same pipeline without a browser.
 *
 * Prints one JSON event per line, so the stream can be piped, grepped and
 * diffed. `--resume <id>` continues a run that was interrupted; the artefacts
 * already on disk come back as `reused` instead of being regenerated.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { run, ensureRoot } from "../core/pipeline.js";
import { FakeImageModel, FakeRenderer, FakeTextModel, FakeVoiceModel } from "../providers/fake.js";
import { DemoGate } from "../gate/demo-gate.js";
import type { Quality } from "../core/capabilities.js";

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
const flag = (name: string) => process.argv.includes(`--${name}`);

if (flag("help")) {
  console.log(`segment-stream — run the pipeline and print its event stream

  --text <file>        input document (default: examples/astrolabe.txt)
  --root <dir>         where artefacts and run state live (default: ./runs)
  --quality <q>        draft | standard | high      (default: standard)
  --segments <n>       maximum segments             (default: 6)
  --concurrency <n>    asset tasks in flight        (default: 4)
  --failure-rate <f>   simulated transient failures (default: 0)
  --no-gate            run without the demo gate
  --resume <runId>     continue an interrupted run
`);
  process.exit(0);
}

const textPath = resolve(arg("text") ?? "examples/astrolabe.txt");
const root = resolve(arg("root") ?? "runs");
const input = await readFile(textPath, "utf8");
const failureRate = Number(arg("failure-rate") ?? 0);
const fakeOpts = { failureRate };

await ensureRoot(root);

let exitCode = 0;
for await (const event of run({
  input,
  root,
  quality: (arg("quality") ?? "standard") as Quality,
  maxSegments: Number(arg("segments") ?? 6),
  concurrency: Number(arg("concurrency") ?? 4),
  resume: arg("resume"),
  providers: {
    text: new FakeTextModel(fakeOpts),
    image: new FakeImageModel(fakeOpts),
    voice: new FakeVoiceModel(fakeOpts),
    renderer: new FakeRenderer(fakeOpts),
    ...(flag("no-gate") ? {} : { gate: new DemoGate() }),
  },
})) {
  console.log(JSON.stringify(event));
  if (event.type === "run.failed") exitCode = 1;
  // A run that finished with failed segments still produced a result; the
  // exit code says so without pretending everything worked.
  if (event.type === "run.done" && event.failed > 0) exitCode = 2;
}
process.exit(exitCode);
