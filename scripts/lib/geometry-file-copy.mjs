import {
  constants,
  copyFileSync,
  renameSync,
  unlinkSync,
  rmSync,
} from "node:fs";

// Request an independent copy-on-write clone where supported. Node falls back
// to a normal byte copy on other filesystems; this never creates hard links.
export function copyGeometryFile(source, destination) {
  copyFileSync(source, destination, constants.COPYFILE_FICLONE);
}

// Only disposable, already-verified work outputs may enter this path. Originals
// and canonical inputs remain outside it. The old destination survives failure.
export function publishDisposableGeometryFile(
  source,
  destination,
  { rename = renameSync, copy = copyGeometryFile, unlink = unlinkSync } = {},
) {
  const temporary = `${destination}.next-${process.pid}`;
  let moved = false;
  try {
    try {
      rename(source, temporary);
      moved = true;
    } catch (error) {
      if (error.code !== "EXDEV") throw error;
      copy(source, temporary);
    }
    rename(temporary, destination);
  } catch (error) {
    if (moved) rename(temporary, source);
    else rmSync(temporary, { force: true });
    throw error;
  }
  if (!moved) unlink(source);
}
