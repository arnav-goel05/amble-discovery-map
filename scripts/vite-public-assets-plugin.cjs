const fs = require("node:fs");
const path = require("node:path");

// Pristine inputs and the local R2 release cache are served independently of
// application builds. All ordinary public assets retain Vite's copy behavior.
function publicAssetsPlugin() {
  let resolved;
  let cacheRoots = [];
  const excluded = (file) => {
    const candidate = path.resolve(String(file));
    return cacheRoots.some(
      (root) => candidate === root || candidate.startsWith(root + path.sep),
    );
  };
  return {
    name: "public-assets-without-pristine-sources",
    config() {
      return { build: { copyPublicDir: false } };
    },
    configResolved(config) {
      resolved = config;
      cacheRoots = config.publicDir
        ? ["source", "releases"].map((name) =>
            path.join(config.publicDir, "poi-tiles", name),
          )
        : [];
      if (config.server.watch !== null) {
        config.server.watch ||= {};
        const previous = config.server.watch.ignored;
        config.server.watch.ignored = [
          ...(Array.isArray(previous)
            ? previous
            : previous == null
              ? []
              : [previous]),
          excluded,
        ];
      }
    },
    writeBundle(options, bundle) {
      if (!resolved.publicDir || !fs.existsSync(resolved.publicDir)) return;
      const output = options.dir
        ? path.resolve(resolved.root, options.dir)
        : options.file
          ? path.dirname(path.resolve(resolved.root, options.file))
          : path.resolve(resolved.root, resolved.build.outDir);
      if (
        output === resolved.publicDir ||
        output.startsWith(resolved.publicDir + path.sep)
      )
        throw new Error("Public assets output must be outside publicDir");
      const emitted = Object.values(bundle).map((item) =>
        item.fileName.split("/").join(path.sep),
      );
      fs.cpSync(resolved.publicDir, output, {
        recursive: true,
        dereference: true,
        mode: fs.constants.COPYFILE_FICLONE,
        filter(source, destination) {
          if (excluded(source)) return false;
          const relative = path.relative(output, destination);
          if (!relative) return true;
          // Vite normally copies public files before generated bundles. This
          // later hook preserves that priority, including ancestor conflicts.
          if (
            emitted.some(
              (name) =>
                name === relative || relative.startsWith(name + path.sep),
            )
          )
            return false;
          return (
            fs.statSync(source).isDirectory() ||
            !emitted.some((name) => name.startsWith(relative + path.sep))
          );
        },
      });
    },
  };
}
module.exports = { publicAssetsPlugin };
