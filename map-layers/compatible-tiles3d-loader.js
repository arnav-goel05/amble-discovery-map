import { Tiles3DLoader } from "@loaders.gl/3d-tiles";
import { TILESET_TYPE, TILE_TYPE } from "@loaders.gl/tiles";

// The pinned 3.0 metadata parser concatenates URLs and includes query strings
// in type detection. Keep its binary/codec parser and correct only URI metadata.
export function createCompatibleTiles3DLoader(baseLoader = Tiles3DLoader) {
  const loader = {
    ...baseLoader,
    // This wrapper must run for JSON even when callers enable worker parsing.
    // Nested Draco decoding remains delegated with its original worker options.
    worker: false,
    async preload(url, options = {}) {
      const inherited = (await baseLoader.preload?.(url, options)) ?? {};
      const configured = options.tileset ?? {};
      const forwarded = {};
      for (const key of ["throttleRequests", "updateTransforms"])
        if (typeof configured[key] === "boolean")
          forwarded[key] = configured[key];
      if (
        Number.isInteger(configured.maxRequests) &&
        configured.maxRequests > 0
      )
        forwarded.maxRequests = configured.maxRequests;
      for (const key of [
        "maximumMemoryUsage",
        "viewDistanceScale",
        "maximumScreenSpaceError",
      ])
        if (
          Number.isFinite(configured[key]) &&
          (key === "maximumMemoryUsage"
            ? configured[key] >= 0
            : configured[key] > 0)
        )
          forwarded[key] = configured[key];
      // Deck 8 forwards preload results to the Tileset3D constructor, whereas
      // loadOptions.tileset itself is only forwarded to the content parser.
      return { ...inherited, ...forwarded };
    },
    async parse(data, options, context) {
      let parserOptions = options;
      const dispatch = options?.["3d-tiles"]?.isTileset;
      if (dispatch === "auto" && context?.url) {
        const pathname = new URL(context.url, globalThis.location?.href)
          .pathname;
        const isTileset = pathname.toLowerCase().endsWith(".json");
        // Preserve the original options identity unless its URL heuristic is wrong.
        if (isTileset !== context.url.includes(".json"))
          parserOptions = {
            ...options,
            "3d-tiles": { ...options["3d-tiles"], isTileset },
          };
      }
      const result = await baseLoader.parse(data, parserOptions, context);
      if (result?.type !== TILESET_TYPE.TILES3D || !result.root) return result;
      const base = new URL(
        result.url ?? context?.url,
        globalThis.location?.href,
      );
      const pending = [result.root];
      while (pending.length) {
        const tile = pending.pop();
        if (tile.content) {
          const reference = tile.content.uri ?? tile.content.url;
          if (typeof reference !== "string" || !reference.trim())
            throw new Error("3D tile content URI is missing or invalid");
          const resolved = new URL(reference, base);
          tile.contentUrl = resolved.href;
          tile.id = resolved.href;
          const extension = resolved.pathname.split(".").pop().toLowerCase();
          tile.type = ["b3dm", "i3dm"].includes(extension)
            ? TILE_TYPE.SCENEGRAPH
            : extension === "pnts"
              ? TILE_TYPE.POINTCLOUD
              : extension;
        }
        pending.push(...(tile.children ?? []));
      }
      result.loader = loader;
      return result;
    },
  };
  return loader;
}

export const CompatibleTiles3DLoader = createCompatibleTiles3DLoader();

// Tileset3D 3.4 calls this option, while Deck 8.5 wires onTileLoadFail instead.
export function bridgeTilesetError(onError) {
  return (_tile, message) =>
    onError(message instanceof Error ? message : new Error(String(message)));
}
