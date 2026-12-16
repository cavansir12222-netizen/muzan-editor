"use strict";

function createLimiter(max) {
  const limit = Math.max(1, Math.floor(max) || 1);
  let active = 0;
  const queue = [];

  function acquire() {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise(resolve => queue.push(resolve));
  }

  function release() {
    if (queue.length) {
      const next = queue.shift();
      next();
      return;
    }
    active = Math.max(0, active - 1);
  }

  return {
    acquire,
    release,
    get active() {
      return active;
    },
    get pending() {
      return queue.length;
    },
    get limit() {
      return limit;
    }
  };
}

const config = require("./config");

module.exports = {
  createLimiter,
  limiter: createLimiter(config.RENDER_CONCURRENCY)
};
