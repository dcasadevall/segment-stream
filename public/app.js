/**
 * The demo client.
 *
 * Every pixel on this page is drawn from an event that arrived on the stream.
 * There is no polling, no second request to find out what happened, and
 * nothing is shown optimistically — if the UI claims a segment rendered, the
 * server said so. That constraint is the demo: it is what makes the progress
 * bar mean something.
 */

const $ = (id) => document.getElementById(id);

const SAMPLE = `The astrolabe was the smartphone of the medieval world. A flat brass disc, a rotating star map, and a sighting arm: with those three parts a navigator could tell the time, find a latitude, and locate a star that had not yet risen.

Its face is a stereographic projection — the dome of the sky flattened onto a plate. Circles in the sky stay circles on the brass, which is the property that makes the instrument work at all.

Sailors wanted something simpler. The mariner's astrolabe threw away the star map and kept a heavy graduated ring, because a ship's deck is no place for a delicate plate, and the only measurement that mattered was the sun's height at noon.

Everything it did, a phone now does from orbit. What has not changed is the idea underneath: fix your position by measuring an angle to something far away whose motion you can predict.`;

$("input").value = SAMPLE;

const PHASES = ["structure", "content", "assets", "render"];
let source = null;

$("go").addEventListener("click", async () => {
  source?.close();
  $("events").replaceChildren();
  $("segments").replaceChildren();
  $("slots").replaceChildren();
  $("go").disabled = true;

  const concurrency = Number($("concurrency").value);
  const slots = Array.from({ length: concurrency }, (_, i) => {
    const el = document.createElement("div");
    el.className = "slot";
    el.textContent = `slot ${i + 1} · idle`;
    $("slots").append(el);
    return el;
  });

  $("phases").replaceChildren(...PHASES.map((p) => {
    const el = document.createElement("span");
    el.className = "phase";
    el.dataset.phase = p;
    el.textContent = p;
    return el;
  }));

  const body = {
    input: $("input").value,
    maxSegments: Number($("maxSegments").value),
    concurrency,
    quality: $("quality").value,
    gate: $("gate").checked,
    failureRate: Number($("failureRate").value),
  };

  const res = await fetch("/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const { runId } = await res.json();

  const cards = new Map();
  // Which slot a segment is occupying. The server does not say — it reports
  // what started, and the client holds the assignment — so the visualiser
  // mirrors the pool's occupancy rather than inventing it.
  const assigned = new Map();

  const takeSlot = (index) => {
    if (assigned.has(index)) return;
    const free = slots.findIndex((s) => !s.classList.contains("busy"));
    if (free === -1) return;
    assigned.set(index, free);
    slots[free].classList.add("busy");
    slots[free].textContent = `slot ${free + 1} · segment ${index + 1}`;
  };
  const freeSlot = (index) => {
    const i = assigned.get(index);
    if (i === undefined) return;
    assigned.delete(index);
    slots[i].classList.remove("busy");
    slots[i].textContent = `slot ${i + 1} · idle`;
  };

  source = new EventSource(`/api/run/${runId}/sse`);

  const log = (e) => {
    const li = document.createElement("li");
    li.innerHTML = `<span class="t"></span><span class="d"></span><span class="at"></span>`;
    li.querySelector(".t").textContent = e.type;
    li.querySelector(".at").textContent = `${e.at} ms`;
    li.querySelector(".d").textContent = describe(e);
    $("events").append(li);
    $("events").scrollTop = $("events").scrollHeight;
  };

  const card = (index) => {
    let c = cards.get(index);
    if (!c) {
      c = document.createElement("div");
      c.className = "seg";
      c.innerHTML = `<h3></h3><p></p><div class="stages"></div>`;
      cards.set(index, c);
      $("segments").append(c);
    }
    return c;
  };

  const stage = (index, name, cls) => {
    const stages = card(index).querySelector(".stages");
    let el = stages.querySelector(`[data-s="${name}"]`);
    if (!el) {
      el = document.createElement("span");
      el.dataset.s = name;
      stages.append(el);
    }
    el.className = `stage ${cls}`;
    el.textContent = name;
  };

  const phase = (name, cls) => {
    const el = $("phases").querySelector(`[data-phase="${name}"]`);
    if (el) el.className = `phase ${cls}`;
  };

  source.addEventListener("phase.started", (m) => { const e = JSON.parse(m.data); phase(e.phase, "active"); log(e); });
  source.addEventListener("phase.done", (m) => { const e = JSON.parse(m.data); phase(e.phase, "done"); log(e); });

  source.addEventListener("segment.planned", (m) => {
    const e = JSON.parse(m.data);
    card(e.index).querySelector("h3").textContent = `${e.index + 1}. ${e.title}`;
    log(e);
  });

  source.addEventListener("segment.content", (m) => {
    const e = JSON.parse(m.data);
    const c = card(e.index);
    c.querySelector("p").textContent = e.text;
    stage(e.index, "text", "on");
    if (e.gate && e.gate.verdict !== "clean") {
      const b = document.createElement("span");
      b.className = "badge";
      b.textContent = ` gate: ${e.gate.verdict}${e.gate.findings.length ? ` (${e.gate.findings.join(", ")})` : ""}`;
      c.querySelector("h3").append(b);
    }
    log(e);
  });

  source.addEventListener("segment.asset", (m) => {
    const e = JSON.parse(m.data);
    takeSlot(e.index);
    const c = card(e.index);
    stage(e.index, e.kind, e.reused ? "reused" : "on");
    if (e.kind === "image" && !c.querySelector("img")) {
      const img = document.createElement("img");
      img.src = `/artifacts/${e.path}`;
      img.alt = "";
      c.prepend(img);
    }
    if (e.kind === "audio" && !c.querySelector("audio")) {
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.src = `/artifacts/${e.path}`;
      c.append(audio);
    }
    log(e);
  });

  source.addEventListener("segment.rendered", (m) => {
    const e = JSON.parse(m.data);
    stage(e.index, "render", e.reused ? "reused" : "on");
    freeSlot(e.index);
    log(e);
  });

  source.addEventListener("segment.failed", (m) => {
    const e = JSON.parse(m.data);
    stage(e.index, e.stage, "fail");
    freeSlot(e.index);
    log(e);
  });

  source.addEventListener("run.started", (m) => log(JSON.parse(m.data)));

  const finish = (m) => {
    log(JSON.parse(m.data));
    source.close();
    $("go").disabled = false;
    slots.forEach((s, i) => { s.classList.remove("busy"); s.textContent = `slot ${i + 1} · idle`; });
  };
  source.addEventListener("run.done", finish);
  source.addEventListener("run.failed", finish);

  source.onerror = () => { source.close(); $("go").disabled = false; };
});

function describe(e) {
  switch (e.type) {
    case "run.started": return `hash ${e.inputHash.slice(0, 12)}`;
    case "phase.started": return e.phase;
    case "phase.done": return `${e.phase} in ${e.ms} ms`;
    case "segment.planned": return `${e.index + 1}/${e.total} ${e.title}`;
    case "segment.content": return e.gate ? `#${e.index + 1} gate:${e.gate.verdict}` : `#${e.index + 1}`;
    case "segment.asset": return `#${e.index + 1} ${e.kind} ${e.reused ? "REUSED" : "generated"} ${e.hash.slice(0, 8)}`;
    case "segment.rendered": return `#${e.index + 1} ${e.reused ? "REUSED" : "rendered"} in ${e.ms} ms`;
    case "segment.failed": return `#${e.index + 1} ${e.stage} gave up after ${e.attempts}: ${e.reason}`;
    case "run.done": return `${e.segments} segments · ${e.reused} reused · ${e.failed} failed · ${e.ms} ms`;
    case "run.failed": return e.stage ? `${e.stage} gave up after ${e.attempts}: ${e.reason}` : e.reason;
    default: return "";
  }
}
