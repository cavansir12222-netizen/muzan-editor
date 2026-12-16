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

module.exports = {
  dimsFor,
  buildVideoGraph,
  flashExpression,
  gradeFilters,
  clamp,
  even
};
