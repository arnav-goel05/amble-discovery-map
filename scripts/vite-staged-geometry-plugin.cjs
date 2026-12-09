const fs = require("node:fs");
const path = require("node:path");

function stagedGeometryPlugin({
  runDir = process.env.EVENT_PIPELINE_RUN_DIR,
} = {}) {
  return {
    name: "staged-snapshot-geometry-access",
    configResolved(config) {
      if (!runDir) return;
      const declaredRun = path.resolve(runDir);
      let canonicalRun, canonicalGeometry;
      try {
        canonicalRun = fs.realpathSync(declaredRun);
        canonicalGeometry = fs.realpathSync(
          path.join(declaredRun, "frontend/snapshot-geometry"),
        );
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      const expected = path.join(canonicalRun, "frontend/snapshot-geometry");
      if (
        canonicalGeometry !== expected ||
        !fs.statSync(canonicalGeometry).isDirectory()
      )
        throw new Error("Staged geometry must remain within the declared run");
      // Retain Vite's resolved workspace boundary. Never grant the whole run or
      // temporary directory; only this run's already-created geometry graph.
      const declaredGeometry = path.join(
        declaredRun,
        "frontend/snapshot-geometry",
      );
      for (const directory of new Set([canonicalGeometry, declaredGeometry]))
        if (!config.server.fs.allow.includes(directory))
          config.server.fs.allow.push(directory);
    },
  };
}
module.exports = { stagedGeometryPlugin };
