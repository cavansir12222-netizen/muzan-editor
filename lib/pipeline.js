"use strict";

const config = require("./config");

async function analyzeAndPlan(job, context, deps = {}) {
  if (!config.ANALYSIS_ENABLED) {
    job.analysis = null;
    job.plan = null;
    job.phase = "processing";
    return { skipped: true };
  }

  const analyzeVideo = deps.analyzeVideo || require("./analyze").analyzeVideo;
  const detectBeats = deps.detectBeats || require("./beat").detectBeats;
  const buildPlan = deps.buildPlan || require("./planner").buildPlan;

  job.phase = "analyzing";
  if (job.progress !== undefined) job.progress = Math.max(job.progress, 5);

  let analysis = null;
  let beats = null;

  try {
    analysis = await analyzeVideo(context.video, { maxSeconds: config.ANALYZE_MAX_SECONDS });
    job.analysis = analysis;
  } catch (error) {
    job.analysisError = "analysis: " + error.message;
  }
  if (job.progress !== undefined) job.progress = Math.max(job.progress, 25);

  if (context.audio) {
    try {
      beats = await detectBeats(context.audio);
      job.beats = beats;
    } catch (error) {
      job.analysisError = appendError(job.analysisError, "beat: " + error.message);
    }
  }
  if (job.progress !== undefined) job.progress = Math.max(job.progress, 32);

  try {
    job.plan = await buildPlan({
      prompt: context.prompt,
      format: context.format,
      duration: context.duration,
      audioDuration: context.audioDuration || null,
      analysis,
      beats
    });
  } catch (error) {
    job.analysisError = appendError(job.analysisError, "plan: " + error.message);
  }
  if (job.progress !== undefined) job.progress = Math.max(job.progress, 35);

  job.phase = "processing";
  return { analysis, beats, plan: job.plan };
}

function appendError(existing, message) {
  return existing ? existing + "; " + message : message;
}

module.exports = { analyzeAndPlan };
