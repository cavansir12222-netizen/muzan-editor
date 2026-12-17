"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const config = require("../lib/config");
const { createLimiter } = require("../lib/limiter");
const planner = require("../lib/planner");
const { PLAN_VERSION, validatePlan } = require("../lib/planSchema");
const { buildVideoGraph, flashExpression } = require("../lib/effects");
const { buildPlanArgs } = require("../lib/render");
const analyze = require("../lib/analyze");

const ff = require("../lib/ffmpeg");

function fixtureWav() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muzan-unit-"));
  const { writeClickWav } = require("./helpers");
  return writeClickWav(path.join(dir, "click.wav"), { seconds: 6, bpm: 120 });
}

test("config defaults enforce hard limits", () => {
  assert.strictEqual(config.MAX_DURATION, 20);
  assert.strictEqual(config.MAX_UPLOAD_BYTES, 500 * 1024 * 1024);
  assert.strictEqual(config.RENDER_CONCURRENCY, 1);
  assert.ok(config.ANALYSIS_ENABLED === true);
  assert.strictEqual(config.RENDER_ENGINE, "plan");
  assert.strictEqual(config.TIMEOUTS.render, 5 * 60 * 1000);
  assert.strictEqual(config.TIMEOUTS.legacyRender, 3 * 60 * 1000);
  assert.strictEqual(config.TIMEOUTS.jobDeadline, 7 * 60 * 1000);
});

test("limiter enforces maximum concurrency and queue order", async () => {
  const limiter = createLimiter(1);
  const events = [];
  const first = (async () => {
    await limiter.acquire();
    events.push("first-start");
    await new Promise(resolve => setTimeout(resolve, 30));
    events.push("first-end");
    limiter.release();
  })();
  const second = (async () => {
    await limiter.acquire();
    events.push("second-start");
    events.push("second-end");
    limiter.release();
  })();

  await Promise.all([first, second]);
  assert.deepStrictEqual(events, ["first-start", "first-end", "second-start", "second-end"]);
  assert.strictEqual(limiter.active, 0);
});

test("planner: phonk prompt maps to real effects and beat sync", async () => {
  const plan = await planner.buildPlan({
    prompt: "Bu videoya karanlık phonk tarzı, hızlı zoomlar, shake, velocity ve beat sync uygula.",
    format: "tiktok",
    duration: 20,
    beats: { bpm: 140, beats: [0.4, 0.85, 1.3, 1.75, 2.2, 2.65] }
  });

  assert.ok(plan.effects.includes("zoom"));
  assert.ok(plan.effects.includes("shake"));
  assert.ok(plan.effects.includes("colorGrade"));
  assert.ok(plan.effects.includes("beatSync"));
  assert.ok(plan.speed > 1);
  assert.strictEqual(plan.beatSync.bpm, 140);
  assert.ok(plan.timeline.length >= 2);
  assert.strictEqual(plan.source, "rules");
  assert.ok(validatePlan(plan).ok);
});

test("planner: slow motion changes speed to 0.5", async () => {
  const plan = await planner.buildPlan({
    prompt: "sinematik yavaş çekim renk düzenlemesi",
    format: "tiktok",
    duration: 12
  });
  assert.strictEqual(plan.speed, 0.5);
  assert.ok(plan.effects.includes("colorGrade"));
});

test("planner: duration is clamped 1..20 and empty prompt yields valid fallback", async () => {
  const long = await planner.buildPlan({ prompt: "zoom", format: "youtube", duration: 99 });
  assert.strictEqual(long.duration, 20);
  assert.ok(validatePlan(long).ok);

  const empty = await planner.buildPlan({ prompt: "   ", format: "tiktok", duration: 20 });
  assert.deepStrictEqual(empty.effects, []);
  assert.ok(validatePlan(empty).ok);
});

test("plan schema rejects invalid plan", () => {
  assert.strictEqual(validatePlan({ version: 1, duration: 20, format: "tiktok", effects: [], timeline: [{ start: 0, end: 20 }] }).ok, true);
  assert.strictEqual(validatePlan({ version: 2, duration: 20, format: "tiktok", effects: [], timeline: [] }).ok, false);
  assert.strictEqual(validatePlan({ version: 1, duration: 21, format: "tiktok", effects: [], timeline: [] }).ok, false);
  assert.strictEqual(validatePlan({ version: 1, duration: 20, format: "tiktok", effects: ["nope"], timeline: [] }).ok, false);
});

test("effects: graph contains real filters for each requested effect", () => {
  const plan = {
    version: PLAN_VERSION,
    duration: 10,
    format: "tiktok",
    intent: { style: "phonk", mood: "dark", energy: "high" },
    effects: ["colorGrade", "glow", "rgbSplit", "motionBlur", "zoom", "shake", "flash", "mirror"],
    timeline: [],
    beatSync: { enabled: true, bpm: 120, anchorBeats: [0.5, 1.0, 1.5] },
    speed: 1,
    source: "rules"
  };

  const graph = buildVideoGraph(plan, "tiktok");
  assert.match(graph.filterComplex, /zoompan=/);
  assert.match(graph.filterComplex, /crop=w=720:h=1280:x=/);
  assert.match(graph.filterComplex, /drawbox=.*color=white/);
  assert.match(graph.filterComplex, /rgbashift=rh=3:bh=-3/);
  assert.match(graph.filterComplex, /tmix=frames=3/);
  assert.match(graph.filterComplex, /blend=all_mode=screen/);
  assert.match(graph.filterComplex, /hflip/);
  assert.match(graph.filterComplex, /colorcorrect=rl=0\.02:bl=0\.07/);
  assert.ok(!graph.filterComplex.includes("colorbalance"));
  assert.match(graph.filterComplex, /scale=720:1280,setsar=1\[vout\]/);
  assert.deepStrictEqual(graph.applied, ["colorGrade", "glow", "rgbSplit", "motionBlur", "zoom", "shake", "flash", "mirror"]);
});

test("effects: grade presets use fast colorcorrect instead of colorbalance", () => {
  const { gradeFilters } = require("../lib/effects");
  const cases = [
    ["neutral", "vintage"],
    ["dark", "custom"],
    ["warm", "custom"],
    ["cold", "custom"],
    ["neutral", "cinematic"]
  ];

  for (const [mood, style] of cases) {
    const filters = gradeFilters(mood, style);
    assert.ok(filters.length >= 2, mood + "/" + style + " için eq + renk filtresi olmalı");
    assert.match(filters[0], /^eq=/);
    assert.match(filters[1], /^format=rgb24,colorcorrect=rl=.*:bl=.*,format=yuv420p$/);
    assert.ok(!filters.join(",").includes("colorbalance"));
  }

  const neutral = gradeFilters("neutral", "custom");
  assert.match(neutral[0], /^eq=/);
  assert.ok(!neutral.join(",").includes("colorbalance"));
});

test("effects: setpts speed is applied after zoompan and no setpts when speed=1", () => {
  const base = {
    version: PLAN_VERSION,
    duration: 8,
    format: "tiktok",
    intent: { style: "custom", mood: "neutral", energy: "medium" },
    timeline: [],
    beatSync: { enabled: false, bpm: null, anchorBeats: [] },
    source: "rules"
  };

  const normal = buildVideoGraph({ ...base, effects: ["zoom"], speed: 1 }, "tiktok");
  assert.ok(!normal.filterComplex.includes("setpts="));

  const fast = buildVideoGraph({ ...base, effects: ["zoom"], speed: 1.15 }, "tiktok");
  const zoomIndex = fast.filterComplex.indexOf("zoompan=");
  const setptsIndex = fast.filterComplex.indexOf("setpts=PTS/1.15");
  assert.ok(zoomIndex >= 0 && setptsIndex > zoomIndex, "setpts must come after zoompan");
  assert.ok(fast.applied.includes("speed"));
});

test("effects: youtube uses 1280x720, others 720x1280", () => {
  const plan = {
    version: PLAN_VERSION,
    duration: 5,
    format: "youtube",
    intent: {},
    effects: [],
    timeline: [],
    beatSync: {},
    speed: 1,
    source: "rules"
  };
  assert.match(buildVideoGraph(plan, "youtube").filterComplex, /scale=1280:720/);
  assert.match(buildVideoGraph(plan, "tiktok").filterComplex, /scale=720:1280/);
  assert.match(buildVideoGraph(plan, "shorts").filterComplex, /scale=720:1280/);
  assert.match(buildVideoGraph(plan, "reels").filterComplex, /scale=720:1280/);
});

test("effects: flash expression uses beat anchors and caps at 40 intervals", () => {
  const anchors = Array.from({ length: 60 }, (_, i) => i * 0.2 + 0.1);
  const expression = flashExpression({
    duration: 20,
    beatSync: { anchorBeats: anchors },
    speed: 1.15
  });
  assert.strictEqual(expression.split("+").length, 40);
  assert.match(expression, /^between\(t,0\.100,0\.170\)/);
});

test("render args: -shortest, input limit scaled by speed, atempo only when audio", () => {
  const plan = {
    version: PLAN_VERSION,
    duration: 20,
    format: "tiktok",
    intent: {},
    effects: ["zoom"],
    timeline: [],
    beatSync: { anchorBeats: [] },
    speed: 1.15,
    source: "rules"
  };

  const withAudio = buildPlanArgs({
    video: "/tmp/v.mp4",
    audio: "/tmp/a.wav",
    plan,
    format: "tiktok",
    duration: 20,
    output: "/tmp/out.mp4"
  });
  const args = withAudio.args;
  assert.ok(args.includes("-shortest"));
  const tIndex = args.indexOf("-t");
  assert.strictEqual(args[tIndex + 1], "23");
  assert.ok(args.includes("atempo=1.15"));
  assert.deepStrictEqual(args.slice(args.indexOf("-map", args.indexOf("-filter_complex")), args.indexOf("-map", args.indexOf("-filter_complex")) + 2), ["-map", "[vout]"]);

  const noAudioPlan = { ...plan, speed: 1 };
  const noAudio = buildPlanArgs({
    video: "/tmp/v.mp4",
    audio: null,
    plan: noAudioPlan,
    format: "tiktok",
    duration: 20,
    output: "/tmp/out.mp4",
    hasAudio: false
  });
  assert.ok(!noAudio.args.includes("atempo=1"));
  assert.ok(!noAudio.args.includes("-filter:a"));
  assert.ok(noAudio.args.includes("-shortest"));
  assert.ok(noAudio.args.includes("0:a?"));
});

test("analyze parsers: scenes, motion samples, static segments", () => {
  const scenes = analyze.parseScenes("[scdet @ 0x1] lavfi.scd.score: 15.625, lavfi.scd.time: 2\n[scdet @ 0x1] lavfi.scd.score: 4.5, lavfi.scd.time: 5.2");
  assert.strictEqual(scenes.length, 2);
  assert.strictEqual(scenes[0].time, 2);
  assert.strictEqual(scenes[1].score, 4.5);

  const text = "frame:0 pts:1 pts_time:0.2\nlavfi.signalstats.YAVG=0\nframe:1 pts:2 pts_time:0.4\nlavfi.signalstats.YAVG=0\nframe:2 pts:3 pts_time:0.6\nlavfi.signalstats.YAVG=5\n";
  const samples = analyze.parseMotionSamples(text);
  assert.strictEqual(samples.length, 3);
  const summary = analyze.summarizeMotion(samples);
  assert.strictEqual(summary.samples, 3);
  assert.strictEqual(summary.peak, 5);

  const statics = analyze.deriveStatic(
    [
      { time: 0.2, value: 0 },
      { time: 0.4, value: 0 },
      { time: 0.6, value: 0 },
      { time: 0.8, value: 4 },
      { time: 1.0, value: 0 },
      { time: 1.2, value: 0 }
    ],
    0.2,
    2
  );
  assert.strictEqual(statics.length, 1);
  assert.strictEqual(statics[0].start, 0.2);
  assert.ok(statics[0].end >= 0.8);
});

test("beat detection: 120 BPM click track", async t => {
  if (!ff.hasFfmpeg()) {
    t.skip("ffmpeg yok");
    return;
  }
  const wav = fixtureWav();
  const { detectBeats } = require("../lib/beat");
  const result = await detectBeats(wav);
  assert.strictEqual(result.error, null);
  assert.ok(Math.abs(result.bpm - 120) <= 3, "bpm beklenen ~120, gelen " + result.bpm);
  assert.ok(result.beats.length >= 8);
});

test("pipeline: analysis/beat/plan failures never throw and plan still produced", async () => {
  const { analyzeAndPlan } = require("../lib/pipeline");
  const job = { phase: "queued" };

  const ok = await analyzeAndPlan(
    job,
    { video: "/x.mp4", audio: "/a.wav", prompt: "zoom", format: "tiktok", duration: 10 },
    {
      analyzeVideo: async () => { throw new Error("analiz patladı"); },
      detectBeats: async () => { throw new Error("beat patladı"); },
      buildPlan: async () => ({ version: 1, duration: 10, format: "tiktok", effects: [], timeline: [], source: "rules" })
    }
  );
  assert.ok(ok.plan);
  assert.match(job.analysisError, /analiz patladı/);
  assert.match(job.analysisError, /beat patladı/);
  assert.strictEqual(job.phase, "processing");

  const job2 = { phase: "queued" };
  await analyzeAndPlan(
    job2,
    { video: "/x.mp4", audio: null, prompt: "zoom", format: "tiktok", duration: 10 },
    {
      analyzeVideo: async () => ({ duration: 10, hasAudio: false, scenes: [] }),
      buildPlan: async () => { throw new Error("plan patladı"); }
    }
  );
  assert.match(job2.analysisError, /plan patladı/);
  assert.strictEqual(job2.plan, undefined);
});

test("quality: pink cast and shake risk calibration", () => {
  const quality = require("../lib/quality");
  const magenta = quality.pinkScoreFromColor({ yAvg: 106, uAvg: 202, vAvg: 222, satAvg: 119 });
  const neutral = quality.pinkScoreFromColor({ yAvg: 125, uAvg: 127.5, vAvg: 126, satAvg: 110 });
  assert.ok(magenta >= 0.8, "magenta pembe riski yüksek olmalı: " + magenta);
  assert.ok(neutral <= 0.2, "nötr görüntü pembe riski düşük olmalı: " + neutral);

  const shaky = quality.shakeScoreFromMotion([2, 20, 1, 25, 0, 18, 3, 22].map((value, index) => ({ time: index * 0.2, value })));
  const smooth = quality.shakeScoreFromMotion([5, 6, 7, 8, 9, 10].map((value, index) => ({ time: index * 0.2, value })));
  assert.ok(shaky >= 0.6, "sarsıntılı örnek yüksek risk: " + shaky);
  assert.ok(smooth <= 0.15, "düzgün hareket düşük risk: " + smooth);
});

test("analyze: color samples and per-shot metrics are computed", () => {
  const text = [
    "frame:0 pts:0 pts_time:0",
    "lavfi.signalstats.YAVG=106",
    "lavfi.signalstats.UAVG=202",
    "lavfi.signalstats.VAVG=222",
    "lavfi.signalstats.SATAVG=119",
    "lavfi.signalstats.HUEAVG=218",
    "frame:1 pts:5 pts_time:1",
    "lavfi.signalstats.YAVG=120",
    "lavfi.signalstats.UAVG=128",
    "lavfi.signalstats.VAVG=128",
    "lavfi.signalstats.SATAVG=40",
    "lavfi.signalstats.HUEAVG=180"
  ].join("\n");
  const colors = analyze.parseColorSamples(text);
  assert.strictEqual(colors.length, 2);
  assert.strictEqual(colors[0].uAvg, 202);
  assert.strictEqual(colors[1].time, 1);

  const analysis = {
    duration: 2,
    analyzedSeconds: 2,
    scenes: [{ time: 1, score: 10 }],
    staticSegments: []
  };
  const motionSamples = [
    { time: 0.2, value: 10 },
    { time: 0.4, value: 14 },
    { time: 1.2, value: 1 },
    { time: 1.4, value: 1 }
  ];
  analyze.attachShots(analysis, { motionSamples, colorSamples: colors, minShot: 0.5 });
  assert.strictEqual(analysis.shots.length, 2);
  assert.ok(analysis.shots[0].motionAvg > analysis.shots[1].motionAvg);
  assert.ok(analysis.shots[0].pinkScore > 0.5);
  assert.ok(analysis.shots[1].qualityScore > 0);
});

function fakeShots() {
  return [
    {
      id: 0, start: 0, end: 6, duration: 6, motionAvg: 12, motionPeak: 28, peakTime: 3,
      staticRatio: 0, color: { yAvg: 120, uAvg: 126, vAvg: 130 }, pinkScore: 0, shakeScore: 0.08,
      qualityScore: 0.82, energyScore: 0.62
    },
    {
      id: 1, start: 6, end: 12, duration: 6, motionAvg: 4, motionPeak: 9, peakTime: 8,
      staticRatio: 0.2, color: { yAvg: 115, uAvg: 130, vAvg: 126 }, pinkScore: 0, shakeScore: 0.12,
      qualityScore: 0.68, energyScore: 0.28
    },
    {
      id: 2, start: 12, end: 20, duration: 8, motionAvg: 16, motionPeak: 34, peakTime: 15,
      staticRatio: 0, color: { yAvg: 122, uAvg: 127, vAvg: 128 }, pinkScore: 0, shakeScore: 0.1,
      qualityScore: 0.86, energyScore: 0.72
    }
  ];
}

function fakeBeatList(seconds, bpm) {
  const interval = 60 / bpm;
  const beats = [];
  for (let time = 0.01; time < seconds; time += interval) beats.push(Number(time.toFixed(3)));
  return {
    bpm,
    beats,
    downbeats: beats.filter((_, index) => index % 4 === 0),
    analyzedSeconds: seconds,
    beatEnergies: beats.map(() => 0.8)
  };
}

test("select: audio duration caps target, beat cuts and per-scene safety", () => {
  const { buildEdl } = require("../lib/select");
  const analysis = {
    duration: 30,
    analyzedSeconds: 30,
    scenes: [{ time: 6 }, { time: 12 }],
    shots: fakeShots(),
    staticSegments: [],
    pinkScore: 0.75,
    shakeScore: 0.8
  };
  const beats = fakeBeatList(30, 120);
  const edl = buildEdl({
    analysis,
    beats,
    duration: 20,
    audioDuration: 10,
    effects: ["zoom", "shake", "rgbSplit"],
    flags: {},
    intent: { style: "custom", mood: "neutral", energy: "medium" }
  });

  assert.ok(Math.abs(edl.targetDuration - 10) <= 0.01, "ses 10 sn ise hedef 10 olmalı: " + edl.targetDuration);
  assert.ok(edl.beatAligned);
  assert.ok(edl.segments.length >= 2);
  const total = edl.segments.reduce((sum, segment) => sum + (segment.outEnd - segment.outStart), 0);
  assert.ok(Math.abs(total - edl.targetDuration) <= 0.02, "segment toplamı hedefe eşit olmalı: " + total);
  for (const segment of edl.segments) {
    assert.ok(segment.srcEnd > segment.srcStart);
    assert.ok(segment.srcEnd <= 30.001);
    assert.ok(segment.effects.includes("zoomIn") || segment.effects.includes("zoomOut"));
    assert.ok(!segment.effects.includes("shake"), "yüksek shake riskinde sentetik shake yok");
    assert.ok(!segment.effects.includes("rgbSplit"), "yüksek pembe riskte rgb split yok");
  }
  assert.strictEqual(edl.safety.pinkGuard, true);
  assert.strictEqual(edl.safety.shakeGuard, true);
  assert.strictEqual(edl.safety.useDeshake, true);

  const edl4 = buildEdl({ analysis, beats, duration: 20, audioDuration: 4, effects: ["zoom"], flags: {}, intent: {} });
  assert.ok(Math.abs(edl4.targetDuration - 4) <= 0.01);
  const edl20 = buildEdl({ analysis, beats, duration: 20, audioDuration: 25, effects: ["zoom"], flags: {}, intent: {} });
  assert.strictEqual(edl20.targetDuration, 20);
});

test("effects: safe edit graph includes real cuts, guards pink/shake and deshake", () => {
  const { buildEdl } = require("../lib/select");
  const { buildEditGraph } = require("../lib/effects");
  const analysis = {
    duration: 20,
    analyzedSeconds: 20,
    scenes: [],
    shots: fakeShots(),
    staticSegments: [],
    pinkScore: 0.8,
    shakeScore: 0.75
  };
  const beats = fakeBeatList(20, 120);
  const edl = buildEdl({
    analysis,
    beats,
    duration: 5,
    audioDuration: 5,
    effects: ["zoom", "shake", "rgbSplit"],
    flags: {},
    intent: { style: "custom", mood: "neutral", energy: "medium" }
  });
  const plan = {
    version: PLAN_VERSION,
    duration: 5,
    format: "tiktok",
    intent: { style: "custom", mood: "neutral", energy: "medium" },
    effects: ["zoom", "shake", "rgbSplit"],
    timeline: edl.segments.map(segment => ({ start: segment.outStart, end: segment.outEnd, speed: segment.speed, effects: segment.effects })),
    beatSync: { enabled: true, bpm: 120, anchorBeats: edl.flashAnchors },
    speed: 1,
    source: "rules",
    edl
  };
  const graph = buildEditGraph(plan, "tiktok");
  assert.match(graph.filterComplex, /trim=start=/);
  assert.match(graph.filterComplex, /concat=n=\d+:v=1:a=0/);
  assert.match(graph.filterComplex, /zoompan=/);
  assert.match(graph.filterComplex, /colorbalance=rm=-0\.05/);
  assert.match(graph.filterComplex, /deshake=rx=16/);
  assert.ok(!graph.filterComplex.includes("rgbashift="));
  assert.ok(graph.applied.includes("zoom"));
  assert.ok(graph.applied.includes("pinkGuard"));
  assert.ok(graph.applied.includes("deshake"));
  assert.ok(!graph.applied.includes("shake"));
});

test("render: edit args use EDL trims, concat and audio length", () => {
  const { buildEdl } = require("../lib/select");
  const { buildEditArgs, buildEditAudioGraph } = require("../lib/render");
  const analysis = { duration: 20, analyzedSeconds: 20, scenes: [], shots: fakeShots(), staticSegments: [] };
  const beats = fakeBeatList(20, 120);
  const edl = buildEdl({ analysis, beats, duration: 20, audioDuration: 8, effects: ["zoom"], flags: {}, intent: {} });
  const plan = {
    version: PLAN_VERSION,
    duration: 8,
    format: "tiktok",
    intent: {},
    effects: ["zoom"],
    timeline: [],
    beatSync: { enabled: true, bpm: 120, anchorBeats: [] },
    speed: 1,
    source: "rules",
    edl
  };
  const built = buildEditArgs({
    video: "/tmp/in.mp4",
    audio: "/tmp/music.wav",
    plan,
    format: "tiktok",
    output: "/tmp/out.mp4",
    hasAudio: false
  });
  const filter = built.args[built.args.indexOf("-filter_complex") + 1];
  assert.match(filter, /trim=start=/);
  assert.match(filter, /concat=n=\d+:v=1:a=0/);
  const atrim = filter.match(/\[1:a\]atrim=start=([0-9.]+):end=([0-9.]+)/);
  assert.ok(atrim, "müzik atrim grafiği olmalı");
  assert.ok(Math.abs((Number(atrim[2]) - Number(atrim[1])) - 8) <= 0.01, "müzik penceresi 8 sn olmalı");
  assert.ok(built.args.includes("-shortest"));
  assert.strictEqual(built.target, 8);

  const original = buildEditAudioGraph(edl, null, true);
  assert.strictEqual(original.source, "original");
  assert.match(original.filterGraph, /\[0:a\]asplit=/);
  assert.match(original.filterGraph, /concat=n=\d+:v=0:a=1\[aout\]/);
  const silent = buildEditAudioGraph(edl, null, false);
  assert.strictEqual(silent.audioOut, null);
});
