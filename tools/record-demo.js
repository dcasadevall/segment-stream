#!/usr/bin/env node
/**
 * Record the demo as it actually runs.
 *
 * Every frame comes from the live page receiving the live stream, so the clip
 * cannot show progress the run did not make. That is the whole point: a
 * hand-animated mock-up of a progress bar would be easier and would prove
 * nothing.
 *
 * The recording covers both halves of the claim — a cold run, where every
 * artefact is generated and the segments arrive one at a time, and an
 * immediate re-run, where the content hashes all hit and the asset phase
 * collapses from seconds to milliseconds.
 *
 *   node tools/record-demo.js --url http://localhost:8787 --out build/demo
 *
 * Frames land as PNGs; assemble with ffmpeg (the npm script does both).
 */

import { chromium } from "playwright";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : (process.argv[i + 1] ?? fallback);
}

const url = arg("url", "http://localhost:8787");
const outDir = resolve(arg("out", "build/demo"));
const fps = Number(arg("fps", 20));
const width = 1280;
// Tall enough to hold a whole run — controls, the in-flight row, every segment
// card and the event log — without scrolling. A viewport that scrolls would
// mean choosing between watching the slots and watching the segments, and the
// relationship between the two is the thing worth seeing.
const height = Number(arg("height", 1800));

try {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width, height },
    // 1 rather than 2: at this height a retina capture is 1280x1800 before
    // scaling, which is already more pixels than the clip needs.
    deviceScaleFactor: 1,
    // The page is theme-aware; the recording should match the site's own dark
    // treatment rather than flashing white in the middle of a dark page.
    colorScheme: "dark",
  });

  await page.goto(url, { waitUntil: "networkidle" });

  let frame = 0;
  let capturing = false;

  /**
   * Sequential rather than on an interval.
   *
   * A screenshot at this viewport takes longer than one frame period, so a
   * setInterval would stack overlapping captures and then fire again after the
   * browser had closed — screenshotting a dead page throws. This loop waits
   * for each frame before scheduling the next, so the real rate is "as fast as
   * the page can be captured, up to fps", and it stops cleanly.
   */
  const period = Math.round(1000 / fps);
  const t0 = Date.now();
  capturing = true;
  const loop = (async () => {
    while (capturing) {
      const started = Date.now();
      try {
        await page.screenshot({ path: join(outDir, `f${String(frame++).padStart(5, "0")}.png`) });
      } catch {
        break; // page gone: nothing left to record
      }
      const spent = Date.now() - started;
      if (spent < period) await new Promise((r) => setTimeout(r, period - spent));
    }
  })();

  // A moment of the page at rest, so the clip does not begin mid-motion.
  await page.waitForTimeout(700);

  /** Runs once and resolves when the stream reports a terminal event. */
  const runOnce = async () => {
    const done = page.waitForFunction(
      () => {
        const last = document.querySelector("#events li:last-child .t");
        return last && /run\.(done|failed)/.test(last.textContent ?? "");
      },
      { timeout: 90_000 },
    );
    await page.click("#go");
    await done;
  };

  await page.fill("#maxSegments", "6");
  await page.fill("#concurrency", "2");
  // Quality is part of the content hash, so "high" is not cosmetic here: it
  // both slows the fakes to a readable pace and guarantees the cold run really
  // is cold, whatever is already in the store from earlier runs.
  await page.selectOption("#quality", "high");

  // Cold: everything is generated, and the segments arrive as they finish.
  await runOnce();
  // Hold on the finished run long enough to read the summary before the
  // second one wipes the board.
  await page.waitForTimeout(2200);

  // Warm: the same input and settings, so every hash hits and the asset phase
  // collapses. This is the half that is hard to believe without seeing it.
  await runOnce();
  await page.waitForTimeout(2600);

  capturing = false;
  await loop;
  await browser.close();

  // A screenshot at this viewport costs more than one frame period, so the
  // achieved rate is always below the requested one. Reporting the real rate
  // matters: encoding 108 frames at a nominal 20 fps would play 20 seconds of
  // run back in 5, and the clip would be a lie about how long the work took.
  const elapsed = (Date.now() - t0) / 1000;
  const actual = frame / elapsed;
  console.log(`${frame} frames over ${elapsed.toFixed(1)}s → ${outDir}`);
  console.log(`encode at ${actual.toFixed(2)} fps for real time:`);
  console.log(`  ffmpeg -framerate ${actual.toFixed(2)} -i ${outDir}/f%05d.png -c:v libx264 -crf 20 -pix_fmt yuv420p demo.mp4`);
} catch (err) {
  console.error(err);
  process.exit(1);
}
