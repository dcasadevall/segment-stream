# segment-stream

**A generation pipeline that streams its own progress.** A document goes in;
narrated, illustrated segments come back as they are finished, over one SSE
stream, with nothing regenerated that has not changed.

Turning a topic into a finished audiovisual piece touches a dozen models and
takes minutes. Nobody watches a spinner for that long, and one edited sentence
must not re-render everything.

```
                      ┌──────────── one SSE stream ────────────┐
                      │                                        ▼
document ──▶ structure ──▶ content ──▶  ┌─ image ─┐           client
             (outline)     (+ gate)     ├─ voice ─┤──▶ render  (partial
                                        └─────────┘            results)
                                         per segment,
                                         bounded fan-out
```

Phases 3 and 4 interleave on purpose: segment 1 can be watched while segment 9
is still being drawn.

## Run it

No API keys, no network, no cost. Every model is a deterministic fake that does
real work and takes real time.

```bash
npm install
npm start            # http://localhost:8787
```

Paste text, press Run, and watch the segments arrive. Then press Run again
without changing anything: every artefact comes back **reused**, and the asset
phase drops from ~1.5 s to ~8 ms. Change the quality and they are all
regenerated — quality is part of the hash.

Without a browser:

```bash
npm run build
node dist/src/cli/main.js --text examples/astrolabe.txt --segments 4
node dist/src/cli/main.js --text examples/astrolabe.txt --resume <runId>
```

One JSON event per line, so a run can be piped, grepped and diffed.

## The event schema is the contract

A client that understands [`src/core/events.ts`](src/core/events.ts) understands
the whole system.

| Event | When |
|---|---|
| `run.started` | once, with the hash of (input + settings + quality) |
| `phase.started` / `phase.done` | per phase: `structure`, `content`, `assets`, `render` |
| `segment.planned` | the outline exists; now the client knows how many segments to expect |
| `segment.content` | narration written, with the gate's verdict if a gate is installed |
| `segment.asset` | an image or voice artefact landed — and whether it was **reused** |
| `segment.rendered` | the segment's clip is ready |
| `segment.failed` | a stage gave up, after how many attempts, and why |
| `run.done` / `run.failed` | exactly one of these, exactly once, always last |

Two invariants hold for every run, and the tests enforce both:

- **`seq` increases by one with no gaps**, so a client that reconnects knows
  precisely what it missed. The browser's own `Last-Event-ID` header carries
  the resume point, and the server replays from there.
- **Exactly one terminal event, and nothing after it.** A stream that merely
  stops is indistinguishable from a dropped connection; a client cannot tell
  "finished" from "crashed" unless it is told.

## Choices worth explaining

**Quality is part of the content hash.** The tempting shortcut is to key an
artefact on its prompt and treat quality as a rendering detail. Then a run that
asks for high quality is quietly served a draft from the cache, and it looks
like the model having an off day rather than a cache that forgot what it was
asked for.

**Completion only advances over a contiguous run of finished segments.** With a
worker pool, segment 5 routinely finishes before segment 3. A resume point that
trusted "highest segment finished" would skip the two still in flight and lose
them for good.

**The pipeline enforces fail-open, not the gate.** A correction pass is an
optional safety net, and a net that can halt the line is a worse failure than
the one it was installed to catch. So the gate is called inside a `try`: a
third-party gate that throws costs its own verdict and nothing else. The run
continues with the original text, and the incident is on the stream where an
operator can find it.

**Failures carry their attempt count.** `rate limited` on its own reads as a
system that gave up at the first error. `gave up after 3` says what actually
happened.

**One failed stage costs one segment.** The pool never rejects; failures come
back as values and the caller decides. A run with two broken segments still
delivers the other two and says so in `run.done`.

**The artefact's file extension belongs to its provider.** The pipeline used
to name the cache file itself, assuming PNG. The moment the image fake started
returning JPEG, the store wrote `hash.jpg`, looked for `hash.png`, and missed
on every lookup — reuse silently stopped working while every test about
hashing still passed. The hash identifies the *request*; the encoding is
whoever answered it.

**Writes are write-then-rename, with a per-call temp name.** A reader must
never find a half-written artefact at a hash that claims to be complete. The
first version named the temp file after the process id — which is identical
across concurrent writers in one process, so two pool workers saving at once
raced, and the loser died with `ENOENT` on its own file. Found by the resume
test, not by review.

## Providers

The pipeline never imports a vendor SDK. It asks for a capability, and
something answers:

| Capability | Fake | Real |
|---|---|---|
| `TextModel` | paragraph segmentation, real sentence extraction | *(an HTTP adapter — one file)* |
| `ImageModel` | a real photograph, matched to the prompt | *(any image endpoint)* |
| `VoiceModel` | 8 kHz WAV, length tracking the text | *(any TTS endpoint)* |
| `Renderer` | deterministic concatenation | *(FFmpeg, a render fleet)* |
| `Gate` | pattern-based detect → repair, two guards | *(its own repository)* |

The image fake ships six photographs and picks the one whose subject the
prompt actually names, falling back to a stable hash. It began as a generated
colour gradient, which was honest about being a fake and made the whole demo
look like a test harness — what arrives on the stream has to be recognisable
as the *kind* of artefact the real system produces, or watching it arrive
means nothing. A purely random pick was worse still: a workshop beside a
paragraph about astrolabes reads as the pipeline wiring the wrong asset to the
wrong segment.

The fakes are not stubs that return empty values. Each does a real, if crude,
job and takes real time, so the pipeline follows the same branches it would
against live models — including the slow ones and the failing ones. A fake that
always succeeds instantly hides exactly the paths worth testing: the pool never
saturates, retries never fire, and the stream arrives in one burst that looks
nothing like production. Turn `failureRate` up in the demo and watch segments
fail and the run survive.

Every artefact records which `provider:model` produced it, so a run is
reproducible from its manifest alone.

## The gate slot

A `Gate` plugs in between writing a segment and generating its assets — the
last point where a wrong answer is still cheap. The one shipped here is a
demonstration of the *slot*, not a fact checker: it detects a closed set of
pattern classes and repairs them minimally. The two rules it does implement are
the two that matter structurally:

- **A repair that changes more than 20 % of the length is refused**, and so is
  one that rewrites more than half the words. An unbounded rewrite budget stops
  being a correction pass and becomes a second author that nobody reviews. The
  length rule alone is not enough: on a six-character sentence, replacing every
  word costs 17 % of the length and sails straight through.
- **Anything unexpected keeps the original** and logs the incident.

Every decision is logged, including the ones that changed nothing. Knowing what
a gate threw out is most of what makes it trustworthy.

## The clip in this README

```bash
npm start                    # in one terminal
npm run record               # in another
```

`tools/record-demo.js` drives the real page with Playwright and captures
frames while a run streams in, then runs it a second time so the content
hashes hit. Every frame comes from the live page receiving the live stream, so
the recording cannot show progress the run did not make — which is the only
reason it is worth showing. It prints the frame rate it actually achieved,
because a screenshot costs more than one frame period and encoding at the
nominal rate would play twenty seconds of work back in five.

## Tests

```bash
npm test
```

46 tests. The ones worth reading: `seq` is gapless and the run terminates
exactly once; a second identical run reuses every artefact while a quality
change reuses none; the asset pool saturates its limit and never exceeds it; an
interrupted run resumes without re-rendering what it already finished; a gate
that throws cannot fail the run.

## Licence

MIT © Daniel Casadevall

Part of the work at [concurrent-minds.dev](https://concurrent-minds.dev) —
the orchestration pattern behind a generative-learning platform in production
since 2025.
