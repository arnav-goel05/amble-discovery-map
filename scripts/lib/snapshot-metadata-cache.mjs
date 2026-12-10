import fs from "node:fs";
import path from "node:path";

const freeze = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};

export function createSnapshotMetadataCache({
  readSnapshot,
  filesFor,
  contextFor,
  registerHandle,
  fail,
}) {
  const scopes = { full: new Map(), geometry: new Map(), public: new Map() };
  function signature(file, root) {
    const stat = fs.lstatSync(file, { bigint: true });
    const canonical = fs.realpathSync(file);
    const expected = path.resolve(
      fs.realpathSync(root),
      path.relative(path.resolve(root), file),
    );
    if (!stat.isFile() || stat.isSymbolicLink() || canonical !== expected)
      fail(
        "snapshot_reference_invalid",
        "Snapshot metadata must be regular files without symlink paths",
      );
    return [
      canonical,
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeNs,
      stat.ctimeNs,
    ].join(":");
  }
  function nowHandle(entry, now) {
    const stale =
      entry.context.manifestFreshness === "potentially_outdated" ||
      new Date(now ?? Date.now()) > new Date(entry.active.staleAfter);
    const active = freeze({
      ...entry.active,
      stale,
      freshness: stale
        ? "potentially_outdated"
        : entry.context.manifestFreshness,
      warning: stale
        ? `Event data may be potentially outdated; last published ${entry.active.publishedAt}.`
        : null,
    });
    registerHandle(active, entry.context);
    return active;
  }
  return (options = {}, geometryOnly = false, publicOnly = false) => {
    options = { ...options, geometryOnly, publicOnly };
    const { root, now } = options;
    if (!root) return readSnapshot({ ...options, geometryOnly });
    const pointerPath =
      options.pointerPath ?? path.join(root, "data/approved-snapshot.json");
    const cache = publicOnly
      ? scopes.public
      : geometryOnly
        ? scopes.geometry
        : scopes.full;
    const key = `${path.resolve(root)}\n${path.resolve(pointerPath)}`;
    let entry = cache.get(key);
    if (entry) {
      try {
        if (
          entry.files.some(({ file, proof }) => signature(file, root) !== proof)
        )
          entry = null;
      } catch {
        entry = null;
      }
      if (entry) {
        cache.delete(key);
        cache.set(key, entry);
        return nowHandle(entry, now);
      }
      cache.delete(key);
    }
    let files;
    try {
      files = filesFor({ ...options, pointerPath, geometryOnly });
    } catch (error) {
      // Preserve the loader's established public failure codes, rather than
      // treating a missing pointer/artifact as an unverified cache admission.
      readSnapshot({ ...options, pointerPath, geometryOnly });
      throw error;
    }
    let before;
    try {
      before = files.map((file) => ({ file, proof: signature(file, root) }));
    } catch (error) {
      readSnapshot({ ...options, pointerPath, geometryOnly });
      throw error;
    }
    const active = readSnapshot({ ...options, pointerPath, geometryOnly });
    if (before.some(({ file, proof }) => signature(file, root) !== proof))
      fail(
        "snapshot_artifact_hash_mismatch",
        "Snapshot metadata changed while its hashes were verified",
      );
    entry = {
      active: freeze(active),
      context: contextFor(active),
      files: before,
    };
    cache.set(key, entry);
    while (cache.size > 4) cache.delete(cache.keys().next().value);
    return nowHandle(entry, now);
  };
}
