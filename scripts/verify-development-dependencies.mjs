import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const minimums = {
  dompurify: "3.5.0",
  "cross-spawn": "7.1.1",
  glob: "14.0.6",
  ws: "8.23.0",
  sharp: "0.35.5",
  vite: "8.1.6",
  undici: "7.30.1",
  "fast-copy": "3.1.0",
  "fast-uri": "3.1.9",
  "js-yaml": "4.3.2",
  nanoid: "3.3.18",
  postcss: "8.5.23",
  "source-map-js": "1.2.2",
};
const reviewedBranches = {
  "brace-expansion": { 1: "1.1.21", 2: "2.1.7", 5: "5.1.4" },
  vite: { 8.1: "8.1.6" },
  undici: { 7: "7.30.1" },
};

function parts(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version || ""))
    throw new Error("Dependency policy requires stable semantic versions");
  return version.split(".").map(Number);
}

function atLeast(version, minimum) {
  const current = parts(version);
  const target = parts(minimum);
  for (let index = 0; index < 3; index += 1) {
    if (current[index] !== target[index]) return current[index] > target[index];
  }
  return true;
}

// Offline protection against reintroducing these known vulnerable versions.
// A full registry audit is a separate gate and detects newly published advisories.
export function verifyDevelopmentDependencies(manifest, lock) {
  if (lock.lockfileVersion !== 3 || !lock.packages)
    throw new Error("Expected a complete npm v3 lockfile");
  if (manifest.optionalDependencies?.["3d-tiles-tools"])
    throw new Error(
      "Geometry tools must use their single registry development dependency",
    );
  for (const name of ["3d-tiles-tools", "sharp", "vite", "wrangler"]) {
    if (
      !manifest.devDependencies?.[name] ||
      !lock.packages[`node_modules/${name}`]
    )
      throw new Error(`Required development tool missing: ${name}`);
  }
  const geometryVersion = manifest.devDependencies["3d-tiles-tools"];
  const geometry = lock.packages["node_modules/3d-tiles-tools"];
  if (
    !/^\d+\.\d+\.\d+$/.test(geometryVersion) ||
    geometry.version !== geometryVersion
  )
    throw new Error("Geometry tool must use an exact registry version");
  if (
    geometry.resolved !==
      `https://registry.npmjs.org/3d-tiles-tools/-/3d-tiles-tools-${geometryVersion}.tgz` ||
    !geometry.integrity?.startsWith("sha512-")
  )
    throw new Error(
      "Geometry tool lockfile must record registry provenance and integrity",
    );
  const checked = [];
  for (const [location, entry] of Object.entries(lock.packages)) {
    const name = location.split("node_modules/").at(-1);
    let minimum = minimums[name];
    if (reviewedBranches[name]) {
      const numbers = parts(entry.version);
      const branch =
        name === "vite" ? numbers.slice(0, 2).join(".") : String(numbers[0]);
      minimum = reviewedBranches[name][branch];
      if (!minimum)
        throw new Error(
          `Unreviewed dependency branch: ${location} (${entry.version}); review patched branch floors before upgrading`,
        );
    }
    if (!minimum) continue;
    if (!atLeast(entry.version, minimum))
      throw new Error(
        `Known affected dependency: ${location} (${entry.version}; requires ${minimum}+)`,
      );
    checked.push({ location, version: entry.version });
  }
  return { checkedCopies: checked.length, dependencies: checked };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const read = (filename) =>
    JSON.parse(fs.readFileSync(path.join(root, filename), "utf8"));
  const result = verifyDevelopmentDependencies(
    read("package.json"),
    read("package-lock.json"),
  );
  console.log(
    `Verified ${result.checkedCopies} patched dependency copies across the complete lockfile.`,
  );
}
