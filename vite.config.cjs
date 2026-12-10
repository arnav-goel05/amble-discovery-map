const {
  stagedGeometryPlugin,
} = require("./scripts/vite-staged-geometry-plugin.cjs");
const path = require("node:path");
const {
  geometryDeliveryPlugin,
} = require("./scripts/vite-geometry-delivery-plugin.cjs");
const {
  publicAssetsPlugin,
} = require("./scripts/vite-public-assets-plugin.cjs");
const {
  compactMapContextPlugin,
} = require("./scripts/lib/compact-map-context.cjs");
const { restaurantApiPlugin } = require("./scripts/restaurant-api-plugin.cjs");
const { planGameApiPlugin } = require("./scripts/plan-game-api-plugin.cjs");
const {
  approvedSnapshotApiPlugin,
} = require("./scripts/approved-snapshot-api-plugin.cjs");
const {
  weeklyRefreshApiPlugin,
} = require("./scripts/weekly-refresh-api-plugin.cjs");
const { adminApiPlugin } = require("./scripts/admin-api-plugin.cjs");
const {
  realtimeVoiceApiPlugin,
} = require("./scripts/realtime-voice-api-plugin.cjs");
const {
  localBuildingAssetsPlugin,
} = require("./scripts/local-building-assets-plugin.cjs");

const automatedBrowser =
  process.env.FRONTEND_BENCHMARK === "1" ||
  process.env.AMBLE_BROWSER_TEST === "1";
const configuredGeometryRoot = process.env.CI_GEOMETRY_ROOT
  ? path.resolve(process.cwd(), process.env.CI_GEOMETRY_ROOT)
  : process.cwd();
const localBuildingAssetManifest = path.resolve(
  process.cwd(),
  process.env.LOCAL_BUILDING_ASSET_MANIFEST ||
    "outputs/background-lite-local/active-building-assets.json",
);
const LOCAL_TILE_ROOTS = [
  ["/optimized-tiles/", path.join(configuredGeometryRoot, "optimized-tiles")],
  [
    "/poi-tiles/",
    process.env.CI_GEOMETRY_ROOT
      ? path.join(configuredGeometryRoot, "poi-tiles")
      : path.resolve(process.cwd(), "public/poi-tiles"),
  ],
];

module.exports = {
  worker: { format: "es" },
  server: {
    hmr: automatedBrowser ? false : undefined,
    ws: automatedBrowser ? false : undefined,
    forwardConsole: automatedBrowser ? false : undefined,
  },
  optimizeDeps: {
    entries: ["index.html"],
  },
  build: {
    rollupOptions: { input: { main: "index.html", admin: "admin.html" } },
  },
  plugins: [
    stagedGeometryPlugin(),
    publicAssetsPlugin(),
    compactMapContextPlugin(),
    localBuildingAssetsPlugin({
      activeManifestPath: localBuildingAssetManifest,
      enabled: process.env.LOCAL_BUILDING_ASSETS !== "0",
    }),
    geometryDeliveryPlugin({
      roots: LOCAL_TILE_ROOTS,
      fixtureFonts: Boolean(process.env.CI_GEOMETRY_ROOT),
    }),
    approvedSnapshotApiPlugin({
      root: configuredGeometryRoot,
      capHighlightedTextures: !process.env.CI_GEOMETRY_ROOT,
    }),
    weeklyRefreshApiPlugin(),
    adminApiPlugin(),
    realtimeVoiceApiPlugin(),
    restaurantApiPlugin(),
    planGameApiPlugin(),
  ],
};
