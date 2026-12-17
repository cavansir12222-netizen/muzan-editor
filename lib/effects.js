"use strict";

const config = require("./config");

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function even(value) {
  return Math.max(2, Math.round(value / 2) * 2);
}

function dimsFor(format) {
  if (format === "youtube") return { width: 1280, height: 720 };
  return { width: 720, height: 1280 };
}

function gradeFilters(mood, style) {
  if (style === "vintage") {
    return ["eq=contrast=1.05:saturation=0.85:brightness=0.02", "format=rgb24,colorcorrect=rl=0.06:bl=-0.05,format=yuv420p"];
  }
  if (mood === "dark") {
    return ["eq=contrast=1.2:saturation=1.02:brightness=-0.06", "format=rgb24,colorcorrect=rl=0.02:bl=0.07,format=yuv420p"];
  }
  if (mood === "warm") {
    return ["eq=contrast=1.1:saturation=1.18:brightness=0.01", "format=rgb24,colorcorrect=rl=0.06:bl=-0.04,format=yuv420p"];
  }
  if (mood === "cold") {
    return ["eq=contrast=1.12:saturation=1.05:brightness=-0.02", "format=rgb24,colorcorrect=rl=-0.04:bl=0.08,format=yuv420p"];
  }
  if (style === "cinematic") {
    return ["eq=contrast=1.14:saturation=1.08:brightness=-0.02", "format=rgb24,colorcorrect=rl=0.02:bl=0.04,format=yuv420p"];
  }
  return ["eq=contrast=1.12:saturation=1.15:brightness=-0.01"];
}

function flashExpression(plan) {
  const duration = clamp(Number(plan.duration) || config.MAX_DURATION, 1, config.MAX_DURATION);

  let anchors = plan.beatSync && Array.isArray(plan.beatSync.anchorBeats) ? plan.beatSync.anchorBeats.slice() : [];
  if (!anchors.length) {
    anchors = [];
    for (let time = 0.4; time < duration; time += 1.2) anchors.push(time);
  }

  const intervals = anchors
    .map(time => Number(time))
    .filter(time => Number.isFinite(time) && time >= 0 && time < duration)
    .slice(0, 40)
    .map(time => `between(t,${time.toFixed(3)},${(time + 0.07).toFixed(3)})`);

  if (!intervals.length) return null;
  return intervals.join("+");
}

function buildVideoGraph(plan, format) {
  const { width, height } = dimsFor(format);
  const duration = clamp(Number(plan.duration) || config.MAX_DURATION, 1, config.MAX_DURATION);
  const speed = clamp(Number(plan.speed) || 1, 0.5, 2);
  const effects = Array.isArray(plan.effects) ? plan.effects : [];
  const has = name => effects.includes(name);
  const applied = [];

  let counter = 0;
  const next = prefix => prefix + counter++;
  const parts = [];

  parts.push(
    `[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,fps=30,eq=contrast=1.06:saturation=1.06:brightness=-0.005[base]`
  );
  let current = "base";

  function chain(filters, name) {
    const out = next("v");
    parts.push(`[${current}]${filters.join(",")}[${out}]`);
    current = out;
    if (name) applied.push(name);
  }

  for (const effect of effects) {
    switch (effect) {
      case "grayscale":
        chain(["hue=s=0"], "grayscale");
        break;
      case "colorGrade":
        chain(gradeFilters(plan.intent && plan.intent.mood, plan.intent && plan.intent.style), "colorGrade");
        break;
      case "vignette":
        chain(["vignette=PI/5"], "vignette");
        break;
      case "glow": {
        const main = next("gm");
        const blurred = next("gg");
        const blurredOut = next("ggb");
        const out = next("glow");
        parts.push(`[${current}]split=2[${main}][${blurred}]`);
        parts.push(`[${blurred}]gblur=sigma=6[${blurredOut}]`);
        parts.push(`[${main}][${blurredOut}]blend=all_mode=screen:all_opacity=0.3[${out}]`);
        current = out;
        applied.push("glow");
        break;
      }
      case "rgbSplit":
        chain(["rgbashift=rh=3:bh=-3"], "rgbSplit");
        break;
      case "motionBlur":
        chain(["tmix=frames=3:weights='1 1 1'"], "motionBlur");
        break;
      case "blur":
        chain(["gblur=sigma=2"], "blur");
        break;
      case "sharp":
        chain(["unsharp=5:5:0.8:3:3:0.4"], "sharp");
        break;
      case "mirror":
        chain(["hflip"], "mirror");
        break;
      case "zoom": {
        const zoomMax = 1.12;
        const frames = Math.max(1, Math.round(duration * 30));
        const step = clamp((zoomMax - 1) / frames, 0.0004, 0.004);
        chain(
          [
            `zoompan=z='min(zoom+${step.toFixed(6)},${zoomMax})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${width}x${height}:fps=30`
          ],
          "zoom"
        );
        break;
      }
      case "shake": {
        const scaleW = even(width * 1.08);
        const scaleH = even(height * 1.08);
        const ampX = Math.max(6, Math.round(width * 0.018));
        const ampY = Math.max(6, Math.round(height * 0.018));
        chain(
          [
            `scale=${scaleW}:${scaleH}`,
            `crop=w=${width}:h=${height}:x='(in_w-${width})/2+${ampX}*sin(2*PI*t*13)':y='(in_h-${height})/2+${ampY}*sin(2*PI*t*17+1.3)'`,
            `scale=${width}:${height}`
          ],
          "shake"
        );
        break;
      }
      case "flash": {
        const expression = flashExpression(plan);
        if (expression) {
          chain(
            [`drawbox=x=0:y=0:w=iw:h=ih:color=white@0.55:t=fill:enable='${expression}'`],
            "flash"
          );
        }
        break;
      }
      default:
        break;
    }
  }

  if (has("beatSync") && !has("flash")) {
    const expression = flashExpression(plan);
    if (expression) {
      chain(
        [`drawbox=x=0:y=0:w=iw:h=ih:color=white@0.4:t=fill:enable='${expression}'`],
        "beatSync"
      );
    }
  }

  if (speed !== 1) {
    chain([`setpts=PTS/${speed}`], "speed");
  }

  parts.push(`[${current}]scale=${width}:${height},setsar=1[vout]`);

  return {
    filterComplex: parts.join(";"),
    videoOut: "vout",
    width,
    height,
    speed,
    applied
  };
}

function gradeFilters(mood, style) {
  if (style === "vintage") {
    return ["eq=contrast=1.05:saturation=0.85:brightness=0.02", "format=rgb24,colorcorrect=rl=0.06:bl=-0.05,format=yuv420p"];
  }
  if (mood === "dark") {
    return ["eq=contrast=1.2:saturation=1.02:brightness=-0.06", "format=rgb24,colorcorrect=rl=0.02:bl=0.07,format=yuv420p"];
  }
  if (mood === "warm") {
    return ["eq=contrast=1.1:saturation=1.18:brightness=0.01", "format=rgb24,colorcorrect=rl=0.06:bl=-0.04,format=yuv420p"];
  }
  if (mood === "cold") {
    return ["eq=contrast=1.12:saturation=1.05:brightness=-0.02", "format=rgb24,colorcorrect=rl=-0.04:bl=0.08,format=yuv420p"];
  }
  if (style === "cinematic") {
    return ["eq=contrast=1.14:saturation=1.08:brightness=-0.02", "format=rgb24,colorcorrect=rl=0.02:bl=0.04,format=yuv420p"];
  }
  return ["eq=contrast=1.12:saturation=1.15:brightness=-0.01"];
}

function safeGradeFilters(mood, style, pinkRisk) {
  if (Number(pinkRisk) >= 0.35) {
    return ["eq=contrast=1.06:saturation=1.02:brightness=-0.005", "colorbalance=rm=-0.05:gm=0.01:bm=0.03"];
  }
  return gradeFilters(mood, style);
}

function flashExpressionFromAnchors(anchors, duration) {
  const safeDuration = clamp(Number(duration) || config.MAX_DURATION, 0.5, config.MAX_DURATION);
  const intervals = (Array.isArray(anchors) ? anchors : [])
    .map(value => Number(value))
    .filter(time => Number.isFinite(time) && time >= 0 && time < safeDuration)
    .slice(0, 4)
    .map(time => `between(t,${time.toFixed(3)},${(time + 0.07).toFixed(3)})`);
  return intervals.length ? intervals.join("+") : null;
}

function buildEditGraph(plan, format, options = {}) {
  const { width, height } = dimsFor(format);
  const edl = options.edl || (plan && plan.edl);
  if (!edl || !Array.isArray(edl.segments) || !edl.segments.length) {
    throw new Error("Düzenleme planı (EDL) boş.");
  }

  const target = clamp(Number(edl.targetDuration) || Number(plan.duration) || config.MAX_DURATION, 0.1, config.MAX_DURATION);
  const planEffects = Array.isArray(plan.effects) ? plan.effects : [];
  const has = name => planEffects.includes(name);
  const safety = edl.safety || {};
  const segments = edl.segments;
  const parts = [];
  const applied = [];
  const appliedSet = new Set();
  let counter = 0;
  const next = prefix => prefix + counter++;

  const markApplied = name => {
    if (!appliedSet.has(name)) {
      appliedSet.add(name);
      applied.push(name);
    }
  };

  if (segments.length === 1) {
    parts.push(`[0:v]null[sv0]`);
  } else {
    const labels = segments.map((_, index) => `[sv${index}]`).join("");
    parts.push(`[0:v]split=${segments.length}${labels}`);
  }

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const srcStart = Number(segment.srcStart);
    const srcEnd = Number(segment.srcEnd);
    const speed = clamp(Number(segment.speed) || 1, 0.5, 2);
    const outDuration = Math.max(0.05, Number(segment.outEnd) - Number(segment.outStart) || Number(segment.duration) || 1);
    if (!Number.isFinite(srcStart) || !Number.isFinite(srcEnd) || srcEnd <= srcStart) {
      throw new Error("Geçersiz EDL segmenti: " + index);
    }

    const segmentEffects = Array.isArray(segment.effects) ? segment.effects : [];
    const chain = [
      `trim=start=${srcStart.toFixed(3)}:end=${srcEnd.toFixed(3)}`,
      `setpts=(PTS-STARTPTS)/${speed}`,
      `scale=${width}:${height}:force_original_aspect_ratio=increase`,
      `crop=${width}:${height}`,
      "setsar=1",
      "fps=30"
    ];

    for (const effect of segmentEffects) {
      if (effect === "zoomIn" || effect === "zoomOut") {
        const zoomMax = 1.12;
        const frames = Math.max(1, Math.round(outDuration * 30));
        const step = clamp((zoomMax - 1) / frames, 0.0004, 0.004);
        if (effect === "zoomIn") {
          chain.push(`zoompan=z='min(zoom+${step.toFixed(6)},${zoomMax})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${width}x${height}:fps=30`);
        } else {
          chain.push(`zoompan=z='if(lte(on,1),${zoomMax},max(zoom-${step.toFixed(6)},1))':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${width}x${height}:fps=30`);
        }
        markApplied("zoom");
      } else if (effect === "shake") {
        const scaleW = even(width * 1.06);
        const scaleH = even(height * 1.06);
        const maxAmpX = Math.max(1, Math.floor((scaleW - width) / 2));
        const maxAmpY = Math.max(1, Math.floor((scaleH - height) / 2));
        const ampX = Math.min(maxAmpX, Math.max(2, Math.round(width * 0.006)));
        const ampY = Math.min(maxAmpY, Math.max(2, Math.round(height * 0.006)));
        chain.push(
          `scale=${scaleW}:${scaleH}`,
          `crop=w=${width}:h=${height}:x='(in_w-${width})/2+${ampX}*sin(2*PI*t*9)':y='(in_h-${height})/2+${ampY}*sin(2*PI*t*12+1.1)'`,
          `scale=${width}:${height}`
        );
        markApplied("shake");
      } else if (effect === "motionBlur") {
        chain.push("tmix=frames=2:weights='1 1'");
        markApplied("motionBlur");
      } else if (effect === "rgbSplit") {
        chain.push("rgbashift=rh=2:bh=-2");
        markApplied("rgbSplit");
      } else if (effect === "mirror") {
        chain.push("hflip");
        markApplied("mirror");
      }
    }

    chain.push("format=yuv420p");
    const outLabel = `seg${index}`;
    parts.push(`[sv${index}]${chain.join(",")}[${outLabel}]`);
  }

  let current = "vcat";
  if (segments.length === 1) {
    parts.push(`[seg0]null[vcat]`);
  } else {
    parts.push(`${segments.map((_, index) => `[seg${index}]`).join("")}concat=n=${segments.length}:v=1:a=0[vcat]`);
  }

  const chainGlobal = (filters, name) => {
    const out = next("g");
    parts.push(`[${current}]${filters.join(",")}[${out}]`);
    current = out;
    if (name) markApplied(name);
  };

  for (const effect of planEffects) {
    switch (effect) {
      case "grayscale":
        chainGlobal(["hue=s=0"], "grayscale");
        break;
      case "colorGrade":
        chainGlobal(safeGradeFilters(plan.intent && plan.intent.mood, plan.intent && plan.intent.style, safety.pinkRisk), "colorGrade");
        break;
      case "vignette":
        chainGlobal(["vignette=PI/5"], "vignette");
        break;
      case "glow": {
        const main = next("gm");
        const blurred = next("gg");
        const blurredOut = next("ggb");
        const out = next("glow");
        parts.push(`[${current}]split=2[${main}][${blurred}]`);
        parts.push(`[${blurred}]gblur=sigma=6[${blurredOut}]`);
        parts.push(`[${main}][${blurredOut}]blend=all_mode=screen:all_opacity=0.3[${out}]`);
        current = out;
        markApplied("glow");
        break;
      }
      case "blur":
        chainGlobal(["gblur=sigma=2"], "blur");
        break;
      case "sharp":
        chainGlobal(["unsharp=5:5:0.8:3:3:0.4"], "sharp");
        break;
      case "mirror":
        chainGlobal(["hflip"], "mirror");
        break;
      default:
        break;
    }
  }

  if (!appliedSet.has("colorGrade") && Number(safety.pinkRisk) >= 0.35) {
    chainGlobal(safeGradeFilters(null, null, safety.pinkRisk), "pinkGuard");
  }

  if (safety.useDeshake) {
    chainGlobal(["deshake=rx=16:ry=16:edge=mirror"], "deshake");
  }

  if (has("flash") || has("beatSync")) {
    const expression = flashExpressionFromAnchors(edl.flashAnchors, target);
    if (expression) {
      const opacity = has("flash") ? "0.5" : "0.38";
      const out = next("fl");
      parts.push(
        `[${current}]drawbox=x=0:y=0:w=iw:h=ih:color=white@${opacity}:t=fill:enable='${expression}'[${out}]`
      );
      current = out;
      markApplied(has("flash") ? "flash" : "beatSync");
    }
  }

  parts.push(`[${current}]scale=${width}:${height},setsar=1[vout]`);

  return {
    filterComplex: parts.join(";"),
    videoOut: "vout",
    width,
    height,
    speed: 1,
    targetDuration: target,
    segments: segments.length,
    applied,
    safety
  };
}

module.exports = {
  dimsFor,
  buildVideoGraph,
  buildEditGraph,
  safeGradeFilters,
  flashExpression,
  flashExpressionFromAnchors,
  gradeFilters,
  clamp,
  even
};
