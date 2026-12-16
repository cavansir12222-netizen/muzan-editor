"use strict";

// LLM adaptörü için sabit arayüz. Faz 3'te OpenAI/başka sağlayıcı ile doldurulacak.
// Anahtar asla koda yazılmaz; yalnızca ortam değişkeninden okunur.

function isEnabled() {
  return false;
}

async function plan() {
  return null;
}

module.exports = { isEnabled, plan };
