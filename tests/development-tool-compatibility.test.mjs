import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);

test("patched glob preserves archive utility expansion and excludes ignored files in a brace-containing path", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "amble-{archive}-"));
  try {
    await fs.writeFile(path.join(root, "keep.txt"), "keep");
    await fs.writeFile(path.join(root, "private.txt"), "private");
    const archiveRequire = createRequire(require.resolve("archiver"));
    const zipRequire = createRequire(archiveRequire.resolve("zip-stream"));
    for (const owner of [archiveRequire, zipRequire]) {
      const utils = owner("archiver-utils");
      assert.deepEqual(
        utils.file.expand({ cwd: root }, ["*.txt", "!private.txt"]),
        ["keep.txt"],
      );
      assert.deepEqual(
        utils.file.expand(
          { cwd: root, ignore: path.join(root, "private.txt") },
          "*.txt",
        ),
        ["keep.txt"],
      );
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("geometry archive tool still writes readable zip entries after the glob patch", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "amble-archive-"));
  try {
    const filename = path.join(root, "fixture.zip");
    const archiver = require("archiver");
    const { createWriteStream } = await import("node:fs");
    const destination = createWriteStream(filename);
    const archive = archiver("zip");
    const complete = new Promise((resolve, reject) => {
      destination.on("close", resolve);
      destination.on("error", reject);
      archive.on("error", reject);
    });
    archive.pipe(destination);
    archive.append(Buffer.from('{"asset":{"version":"1.1"}}'), {
      name: "tileset.json",
    });
    await archive.finalize();
    await complete;
    const StreamZip = require("node-stream-zip");
    const zip = new StreamZip.async({ file: filename });
    try {
      assert.equal(
        (await zip.entryData("tileset.json")).toString(),
        '{"asset":{"version":"1.1"}}',
      );
    } finally {
      await zip.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
