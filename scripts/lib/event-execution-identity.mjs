import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const own = (object, key) => Object.hasOwn(object, key);
const ignored = (ref) =>
  ref.startsWith("specs/") ||
  ref.startsWith("data/snapshots/") ||
  ref === "data/approved-snapshot.json";
const keyFor = (root, file) => {
  const relative = path
    .relative(root, path.resolve(root, file))
    .split(path.sep)
    .join("/");
  return relative.startsWith("../") || path.isAbsolute(relative)
    ? `external:${path.resolve(root, file)}`
    : relative;
};
const fileFor = (root, key) =>
  key.startsWith("external:") ? key.slice(9) : path.join(root, key);
const digest = (file) => {
  try {
    const info = fs.lstatSync(file);
    if (info.isSymbolicLink())
      throw new Error("Execution inputs cannot be symlinks");
    if (!info.isFile())
      throw new Error("Execution input is not a regular file");
    return hash(fs.readFileSync(file));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
const git = (root, args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
const inventory = (root) =>
  [
    ...new Set(
      git(root, [
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ])
        .split("\0")
        .filter(Boolean),
    ),
  ]
    .filter((ref) => !ignored(ref))
    .sort();

// Preserve every byte outside this one telemetry cell in the source schedule.
export function semanticSourceManifest(markdown, sourceNames) {
  const names = new Set(sourceNames);
  let table = false;
  return markdown
    .split("\n")
    .map((line) => {
      const cells = line.split("|");
      if (
        cells[1]?.trim() === "Source" &&
        cells[5]?.trim() === "Last successful use"
      )
        table = true;
      else if (table && !line.startsWith("|")) table = false;
      if (table && cells.length === 7 && names.has(cells[1]?.trim()))
        cells[5] = " <pipeline-telemetry> ";
      return cells.join("|");
    })
    .join("\n");
}

export function replaceLastSuccessfulUse(markdown, sourceName, timestamp) {
  let updated = false;
  const next = markdown.split(/\r?\n/).map((line) => {
    const cells = line.split("|");
    if (cells.length < 7 || cells[1]?.trim() !== sourceName) return line;
    const previous = cells[5] ?? " ";
    const leading = previous.match(/^\s*/)?.[0] || " ";
    const trailing = previous.match(/\s*$/)?.[0] || " ";
    cells[5] = `${leading}\`${timestamp}\`${trailing}`;
    updated = true;
    return cells.join("|");
  });
  return { markdown: next.join("\n"), updated };
}

const fingerprint = (root, ref, base) => {
  const raw = digest(fileFor(root, ref));
  return ref === base.manifestRef && raw !== null
    ? hash(
        semanticSourceManifest(
          fs.readFileSync(fileFor(root, ref), "utf8"),
          base.sourceNames,
        ),
      )
    : raw;
};

export function validateRuntimePaths({
  root,
  manifestPath = "pull_data.md",
  configurationPath = "data/event-pipeline-config.json",
  runtimePaths = {},
}) {
  root = path.resolve(root);
  const refs = Object.fromEntries(
    Object.entries(runtimePaths).map(([name, file]) => [
      name,
      keyFor(root, file),
    ]),
  );
  const runtimeRefs = Object.values(refs);
  if (new Set(runtimeRefs).size !== runtimeRefs.length)
    throw new Error("Managed runtime paths must not collide");
  for (const ref of runtimeRefs) {
    if (
      [keyFor(root, manifestPath), keyFor(root, configurationPath)].includes(
        ref,
      ) ||
      !ref.endsWith(".json")
    )
      throw new Error("Managed runtime path collides with code/configuration");
    if (
      !ref.startsWith("external:") &&
      ref !== "data/venue-alias-registry.json"
    ) {
      try {
        git(root, ["check-ignore", "--quiet", "--", ref]);
      } catch {
        throw new Error(
          "Custom managed runtime paths must be ignored or outside the source workspace",
        );
      }
    }
  }
  return refs;
}

export function captureExecutionIdentity({
  root,
  sourceNames,
  manifestPath = "pull_data.md",
  configurationPath = "data/event-pipeline-config.json",
  runtimePaths = {},
  publicationRoot = root,
}) {
  root = path.resolve(root);
  const base = {
    head: git(root, ["rev-parse", "HEAD"]).trim(),
    manifestRef: keyFor(root, manifestPath),
    manifestRawSha256: digest(path.resolve(root, manifestPath)),
    configurationRef: keyFor(root, configurationPath),
    publicationRoot: path.resolve(publicationRoot),
    sourceNames: [...sourceNames].sort(),
    runtimePaths: validateRuntimePaths({
      root,
      manifestPath,
      configurationPath,
      runtimePaths,
    }),
    files: {},
  };
  for (const ref of [
    ...new Set([
      ...inventory(root),
      base.manifestRef,
      base.configurationRef,
      ...Object.values(base.runtimePaths),
    ]),
  ].sort())
    base.files[ref] = fingerprint(root, ref, base);
  return {
    schemaVersion: "2.0",
    base,
    sha256: hash(JSON.stringify(base)),
    managedWrites: {},
  };
}

export function assertExecutionIdentity(root, identity) {
  if (
    identity?.schemaVersion !== "2.0" ||
    !identity.base ||
    identity.sha256 !== hash(JSON.stringify(identity.base))
  )
    throw new Error(
      "Pipeline execution identity schema changed; start a fresh run after code changes are complete",
    );
  const { base, managedWrites = {} } = identity;
  const ledger = managedWrites[base.manifestRef];
  if (
    digest(fileFor(root, base.manifestRef)) !==
    (ledger?.kind === "ledger" ? ledger.sha256 : base.manifestRawSha256)
  )
    throw new Error(
      "Pipeline source ledger changed outside a validated source success",
    );
  if (git(root, ["rev-parse", "HEAD"]).trim() !== base.head)
    throw new Error("Pipeline execution HEAD changed");
  const refs = new Set([
    ...inventory(root),
    ...Object.keys(base.files),
    ...Object.keys(managedWrites),
  ]);
  for (const ref of refs) {
    const expected =
      own(managedWrites, ref) && managedWrites[ref].kind !== "ledger"
        ? managedWrites[ref].sha256
        : base.files[ref];
    if (
      (!own(base.files, ref) && !own(managedWrites, ref)) ||
      fingerprint(root, ref, base) !== expected
    )
      throw new Error(
        `Pipeline execution input changed: ${ref}; preserve the candidate and start a fresh run`,
      );
  }
  return true;
}

export function assertImmutableRunInputs(runDir, run) {
  for (const descriptor of [
    run.manifestSnapshot,
    run.adapterDefinitionsSnapshot,
  ]) {
    if (
      !descriptor ||
      !["manifest.snapshot.md", "pipeline-config.snapshot.json"].includes(
        descriptor.path,
      ) ||
      digest(path.join(runDir, descriptor.path)) !== descriptor.sha256
    )
      throw new Error(
        "Pipeline immutable manifest/configuration snapshot hash mismatch",
      );
  }
}

function validPublicationRef(ref) {
  return (
    !ref.startsWith("external:") &&
    !ref.split("/").some((part) => !part || part === "." || part === "..") &&
    (/^public\/poi-tiles\/[^/]+\/(?:[^/]+\/)*(?:tileset\.json|extraction-manifest\.json|[^/]+\.(?:b3dm|glb|png|jpe?g))$/.test(
      ref,
    ) ||
      /^optimized-tiles\/(?:[^/]+\/)*[^/]+\.b3dm$/.test(ref))
  );
}

// Prospective receipts never refresh unrelated file baselines. The caller must
// assert this prospective identity after its exact writes, before persisting it.
export function prepareManagedWrites(root, identity, writes) {
  assertExecutionIdentity(root, identity);
  const next = structuredClone(identity);
  for (const write of writes) {
    const ref = keyFor(root, write.file);
    let allowed =
      write.kind === "publication"
        ? validPublicationRef(write.relative) &&
          path.resolve(write.file) ===
            path.resolve(identity.base.publicationRoot, write.relative)
        : write.kind === "alias"
          ? ref === identity.base.runtimePaths.aliasRegistry
          : write.kind === "cache" &&
            ref === identity.base.runtimePaths.resolutionCache;
    if (write.kind === "ledger") {
      const before = fs.readFileSync(fileFor(root, ref), "utf8");
      const after = replaceLastSuccessfulUse(
        before,
        write.sourceName,
        write.timestamp,
      );
      allowed =
        ref === identity.base.manifestRef &&
        identity.base.sourceNames.includes(write.sourceName) &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(
          write.timestamp || "",
        ) &&
        Number.isFinite(Date.parse(write.timestamp)) &&
        after.updated &&
        hash(after.markdown) === write.sha256 &&
        semanticSourceManifest(before, identity.base.sourceNames) ===
          semanticSourceManifest(after.markdown, identity.base.sourceNames);
    }
    if (!allowed || !/^[a-f0-9]{64}$/.test(write.sha256 || ""))
      throw new Error(`Unapproved pipeline managed write: ${ref}`);
    next.managedWrites[ref] = { sha256: write.sha256, kind: write.kind };
  }
  return next;
}

export function publicationInventory(directory) {
  const files = [];
  const walk = (current, prefix = "") => {
    if (!fs.existsSync(current)) return;
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name),
        relative = prefix ? `${prefix}/${name}` : name;
      const info = fs.lstatSync(file);
      if (info.isSymbolicLink())
        throw new Error("Publication assets cannot be symlinks");
      if (info.isDirectory()) walk(file, relative);
      else if (info.isFile() && validPublicationRef(relative))
        files.push({ relative, sha256: digest(file) });
      else throw new Error(`Unexpected publication asset: ${relative}`);
    }
  };
  walk(directory);
  return files;
}

export function assertPublicationInventory(directory, expected) {
  if (
    JSON.stringify(publicationInventory(directory)) !== JSON.stringify(expected)
  )
    throw new Error("Verified publication asset inventory changed");
}

export const executionFileSha256 = digest;
