"use strict";

function highlightedTextureCap(env = process.env) {
  const value = env.HIGHLIGHTED_BUILDING_TEXTURE_MAX_PX ?? "512";
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 4096)
    throw new Error(
      "HIGHLIGHTED_BUILDING_TEXTURE_MAX_PX must be an integer from 1 to 4096",
    );
  return Number(value);
}

module.exports = { highlightedTextureCap };
