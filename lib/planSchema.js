"use strict";

const PLAN_VERSION = 1;

const KNOWN_EFFECTS = new Set([
  "zoom",
  "shake",
  "flash",
  "glow",
  "motionBlur",
  "rgbSplit",
  "colorGrade",
  "grayscale",
  "vignette",
  "sharp",
  "blur",
  "mirror",
  "beatSync"
]);

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function validatePlan(plan) {
  const errors = [];

  if (!plan || typeof plan !== "object") {
    return { ok: false, errors: ["plan nesnesi değil"] };
  }

  if (plan.version !== PLAN_VERSION) {
    errors.push("version " + PLAN_VERSION + " olmalı");
  }

  if (!isFiniteNumber(plan.duration) || plan.duration < 1 || plan.duration > 20) {
    errors.push("duration 1-20 arası olmalı");
  }

  if (typeof plan.format !== "string" || !plan.format) {
    errors.push("format eksik");
  }

  if (!Array.isArray(plan.effects)) {
    errors.push("effects dizi olmalı");
  } else {
    for (const effect of plan.effects) {
      if (!KNOWN_EFFECTS.has(effect)) errors.push("bilinmeyen efekt: " + effect);
    }
  }

  if (!Array.isArray(plan.timeline)) {
    errors.push("timeline dizi olmalı");
  } else {
    let previousEnd = -1;
    for (const segment of plan.timeline) {
      if (!segment || !isFiniteNumber(segment.start) || !isFiniteNumber(segment.end)) {
        errors.push("timeline segmenti geçersiz");
        break;
      }
      if (segment.end <= segment.start) {
        errors.push("timeline segmenti ters");
        break;
      }
      if (segment.start < previousEnd - 0.001) {
        errors.push("timeline segmentleri çakışıyor");
        break;
      }
      previousEnd = segment.end;
    }
  }

  if (plan.speed !== undefined && (!isFiniteNumber(plan.speed) || plan.speed < 0.5 || plan.speed > 2)) {
    errors.push("speed 0.5-2 arası olmalı");
  }

  return { ok: errors.length === 0, errors };
}

module.exports = { PLAN_VERSION, KNOWN_EFFECTS, validatePlan };
