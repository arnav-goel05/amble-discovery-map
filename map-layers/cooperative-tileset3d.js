import { Tile3D, Tileset3D, TILESET_TYPE } from "@loaders.gl/tiles";

const yieldTask = () =>
  globalThis.scheduler?.postTask
    ? globalThis.scheduler.postTask(() => {}, { priority: "background" })
    : new Promise((resolve) => setTimeout(resolve, 0));

// Preserve the pinned SDK's header construction, but release the browser task
// between small batches. Traversal must wait for tilesetInitializationPromise;
// it must never see a partially initialized hierarchy.
export class CooperativeTileset3D extends Tileset3D {
  async _initializeTileSet(json) {
    if (this.type !== TILESET_TYPE.TILES3D)
      return super._initializeTileSet(json);
    this.root = new Tile3D(this, json.root, null);
    const stack = [this.root];
    let batch = 0;
    let started = performance.now();
    while (stack.length) {
      if (this._headerInitializationCancelled) return;
      const tile = stack.pop();
      this.stats.get("Tiles In Tileset(s)").incrementCount();
      for (const header of tile.header.children ?? []) {
        if (batch >= 128 || performance.now() - started >= 4) {
          await yieldTask();
          if (this._headerInitializationCancelled) return;
          batch = 0;
          started = performance.now();
        }
        const child = new Tile3D(this, header, tile);
        if (child.contentUrl?.includes("?session=")) {
          const session = new URL(child.contentUrl).searchParams.get("session");
          if (session) this._queryParams.session = session;
        }
        tile.children.push(child);
        child.depth = tile.depth + 1;
        stack.push(child);
        batch++;
      }
    }
    this._initializeTiles3DTileset(json);
    this.calculateViewPropsTiles3D();
  }

  destroy() {
    this._headerInitializationCancelled = true;
    super.destroy();
  }
}
