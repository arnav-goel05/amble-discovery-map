import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
export function fixtureRenderRelease(root, tileset) {
  const releaseId = "1111111111111111";
  const relative = `optimized-tiles/releases/${releaseId}/tileset.json`;
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(tileset));
  const releasePath = path.join(root, "fixture-render-release.json");
  fs.writeFileSync(
    releasePath,
    JSON.stringify({
      releaseId,
      background: {
        tilesetUrl: relative,
        manifestSha256: sha(fs.readFileSync(file)),
      },
    }),
  );
  return releasePath;
}
