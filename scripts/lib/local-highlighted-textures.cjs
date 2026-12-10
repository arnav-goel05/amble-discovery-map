"use strict";

const { createHash, randomUUID } = require("node:crypto");
const {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} = require("node:fs/promises");
const path = require("node:path");
const { highlightedTextureCap } = require("./highlighted-texture-config.cjs");

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function localHighlightedTextures(root) {
  const maximum = highlightedTextureCap();
  const version = `v1-${maximum}`;
  const query = `?highlightTextures=${version}`;
  const cache = path.join(root, "outputs/highlighted-textures", version);
  const pending = new Map();

  function project(tileset, references) {
    const visit = (tile) => {
      const content = tile.content;
      const key = content?.uri != null ? "uri" : "url";
      const reference = content?.[key];
      if (/^geometry\/[a-f0-9]{64}\.b3dm$/.test(reference)) {
        references.add(reference);
        content[key] += query;
      }
      for (const child of tile.children ?? []) visit(child);
    };
    visit(tileset.root);
    return tileset;
  }

  async function prepare(source, asset) {
    const file = path.join(cache, `${asset.sha256}.b3dm`);
    try {
      return { file, bytes: (await stat(file)).size };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const original = await readFile(source);
    if (original.length !== asset.bytes || digest(original) !== asset.sha256)
      throw new Error("Highlighted tile source hash mismatch");
    const { capHighlightedTextures } =
      await import("./highlighted-textures.mjs");
    const bytes = await capHighlightedTextures(original, maximum);
    await mkdir(cache, { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, bytes, { flag: "wx" });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
    return { file, bytes: bytes.length };
  }

  async function assetFor(source, asset) {
    if (!pending.has(asset.sha256)) {
      pending.set(
        asset.sha256,
        prepare(source, asset).finally(() => {
          pending.delete(asset.sha256);
        }),
      );
    }
    const { file, bytes } = await pending.get(asset.sha256);
    return {
      file,
      asset: { bytes, sha256: digest(`${version}:${asset.sha256}`) },
    };
  }

  return { maximum, version, query, project, assetFor };
}

module.exports = { localHighlightedTextures };
