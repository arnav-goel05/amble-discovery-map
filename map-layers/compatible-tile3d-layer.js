import { Tile3DLayer } from "@deck.gl/geo-layers";
import { load } from "@loaders.gl/core";
import { CooperativeTileset3D } from "./cooperative-tileset3d.js";

export const BUILDING_TILE_FADE_MS = 250;

// Deck 8 can consume the initial viewport while awaiting tileset metadata.
// Its metadata callback then sees an empty map, and an unchanged camera never
// schedules another traversal. Bootstrap only that unvisited initial tileset.
export class CompatibleTile3DLayer extends Tile3DLayer {
  initializeState() {
    super.initializeState();
    this.state.tileFadeStarts = new WeakMap();
    // Metadata survives payload eviction; a replacement must not fade through
    // a hole just because the cache released its previously displayed parent.
    this.state.displayedTiles = new WeakSet();
    this.state.displayedSubtrees = new WeakSet();
    this.state.tileBuildCount = 0;
    this.state.presentedLayers = new Map();
    this.state.fallbackTiles = new Set();
    this.state.blockedTiles = new Set();
    this.state.committedSelection = new Set();
    this.state.tileFadeFrame = null;
  }

  async _loadTileset(url) {
    if (this.state.pendingTilesetLoad) {
      this.state.pendingTilesetLoad.cancelled = true;
      this.state.pendingTilesetLoad.tileset?.destroy();
    }
    const pending = { cancelled: false, tileset: null };
    this.state.pendingTilesetLoad = pending;
    try {
      const loadOptions = this.props.loadOptions ?? {};
      let loader = this.props.loader || this.props.loaders;
      if (Array.isArray(loader)) loader = loader[0];
      const options = { loadOptions: { ...loadOptions } };
      if (loader.preload) {
        const inherited = await loader.preload(url, loadOptions);
        if (inherited.headers)
          options.loadOptions.fetch = {
            ...options.loadOptions.fetch,
            headers: inherited.headers,
          };
        Object.assign(options, inherited);
      }
      if (pending.cancelled) return;
      const json = await load(url, loader, options.loadOptions);
      if (pending.cancelled) return;
      const tileset = new CooperativeTileset3D(json, {
        onTileLoad: this._onTileLoad.bind(this),
        onTileUnload: this._onTileUnload.bind(this),
        onTileLoadFail: this.props.onTileError,
        ...options,
      });
      pending.tileset = tileset;
      await tileset.tilesetInitializationPromise;
      if (pending.cancelled) return;
      this.state.tileset3d?.destroy();
      this.setState({ tileset3d: tileset, layerMap: {} });
      this._updateTileset(this.state.activeViewports);
      this.props.onTilesetLoad(tileset);
    } catch (error) {
      if (pending.tileset !== this.state.tileset3d) pending.tileset?.destroy();
      if (!pending.cancelled) this.props.onTileError?.(error);
    } finally {
      if (this.state.pendingTilesetLoad === pending)
        this.state.pendingTilesetLoad = null;
    }
  }

  _hasDisplayedCoverage(tile) {
    if (
      this.state.displayedTiles.has(tile) ||
      this.state.displayedSubtrees.has(tile)
    )
      return true;
    for (let parent = tile.parent; parent; parent = parent.parent)
      if (this.state.displayedTiles.has(parent)) return true;
    return false;
  }

  _requestTileUpdate() {
    if (this.state.tileFadeFrame !== null) return;
    this.state.tileFadeFrame = requestAnimationFrame(() => {
      const current = this.getCurrentLayer();
      if (!current) return;
      current.state.tileFadeFrame = null;
      current.state.tileBuildCount = 0;
      current.setState({});
      current.setNeedsUpdate();
    });
  }

  _getSubLayer(tile, oldLayer) {
    if (!oldLayer && tile.content) {
      const budget = this.props.maxNewTilesPerFrame ?? 2;
      if (this.state.tileBuildCount >= budget) {
        this._requestTileUpdate();
        return null;
      }
      this.state.tileBuildCount++;
      this._requestTileUpdate();
    }
    return super._getSubLayer(tile, oldLayer);
  }

  _stageCoverage(layers) {
    const live = new Map(
      this.getSubLayers().map((layer) => [layer.props.tile, layer]),
    );
    const ready = (tile) => {
      const state = live.get(tile)?.state;
      return Boolean(
        state?.scenegraph || state?.model || state?.models?.length,
      );
    };
    // Tile.selected compares against the SDK's current traversal frame. That
    // frame changes before the next selection is published. Present the last
    // committed selection throughout this transient interval.
    const published = this.state.tileset3d.selectedTiles;
    const selected = (published ?? this.state.tileset3d.tiles).filter(
      (tile) => (published || tile.selected) && tile.content,
    );
    const selectedSet = new Set(selected);
    this.state.committedSelection = selectedSet;
    const descendants = new Map();
    const presented = this.state.presentedLayers;
    for (const tile of selected)
      for (let parent = tile.parent; parent; parent = parent.parent)
        if (presented.has(parent)) {
          if (!descendants.has(parent)) descendants.set(parent, []);
          descendants.get(parent).push(tile);
        }
    const fallbacks = new Set();
    const blocked = new Set();
    for (const [tile, previous] of presented) {
      if (live.has(tile)) presented.set(tile, live.get(tile));
      if (selectedSet.has(tile)) continue;
      let ancestor = tile.parent;
      while (ancestor && !selectedSet.has(ancestor)) ancestor = ancestor.parent;
      const replacements = ancestor
        ? [ancestor]
        : (descendants.get(tile) ?? []);
      if (replacements.length && !replacements.every(ready)) {
        fallbacks.add(tile);
        for (const replacement of replacements) blocked.add(replacement);
        // Retain this GPU layer even when the SDK evicted its decoded payload.
        if (!live.has(tile)) presented.set(tile, previous);
      } else presented.delete(tile);
    }
    for (const tile of selected)
      if (ready(tile) && !blocked.has(tile) && live.get(tile).props.opacity > 0)
        presented.set(tile, live.get(tile));
    this.state.fallbackTiles = fallbacks;
    this.state.blockedTiles = blocked;
    const output = new Map(layers.map((layer) => [layer.props.tile, layer]));
    for (const tile of fallbacks) {
      const layer = presented.get(tile);
      output.set(
        tile,
        layer.clone({ opacity: this.props.opacity ?? layer.props.opacity }),
      );
    }
    if (
      fallbacks.size &&
      [...blocked].some((tile) => !live.get(tile)?.state?.textureUploadFailed)
    )
      this._requestTileUpdate();
    return [...output.values()];
  }

  filterSubLayer({ layer, viewport }) {
    const tile = layer.props.tile;
    return (
      this.props.visible !== false &&
      (this.state.committedSelection.has(tile) ||
        this.state.fallbackTiles.has(tile)) &&
      !this.state.blockedTiles.has(tile) &&
      tile.viewportIds.includes(viewport.id)
    );
  }

  renderLayers() {
    const baseLayers = super.renderLayers();
    if (!baseLayers) return baseLayers;
    const layers = this._stageCoverage(baseLayers);
    const now = performance.now();
    const starts = this.state.tileFadeStarts;
    const duration = this.props.tileFadeDuration ?? BUILDING_TILE_FADE_MS;
    let animating = false;
    const result = layers.map((layer) => {
      const tile = layer.props.tile;
      if (!tile.content) return layer;
      if (this.state.blockedTiles.has(tile)) {
        const fade = starts.get(tile.content);
        if (fade) fade.lastTime = null;
        return layer.clone({ opacity: 0 });
      }
      if (!this.state.committedSelection.has(tile)) {
        const previous = starts.get(tile.content);
        if (previous) previous.elapsed = duration;
        return layer;
      }
      if (!starts.has(tile.content)) {
        // The SDK retains a REPLACE parent until children have loaded. Do not
        // fade its replacement from zero after that parent leaves selection.
        starts.set(tile.content, {
          elapsed: this._hasDisplayedCoverage(tile) ? duration : 0,
          lastTime: now,
        });
      }
      const fade = starts.get(tile.content);
      // Shader/texture initialization can block the first rendered frame. Cap
      // that step so a cold GPU upload cannot consume the entire fade unseen.
      if (fade.lastTime !== null)
        fade.elapsed += Math.min(64, Math.max(0, now - fade.lastTime));
      fade.lastTime = now;
      const progress = duration > 0 ? Math.min(1, fade.elapsed / duration) : 1;
      if (progress > 0 && !this.state.displayedTiles.has(tile)) {
        this.state.displayedTiles.add(tile);
        for (let parent = tile.parent; parent; parent = parent.parent)
          this.state.displayedSubtrees.add(parent);
      }
      if (progress === 1) return layer;
      animating = true;
      return layer.clone({
        opacity: layer.props.opacity * (1 - (1 - progress) ** 3),
      });
    });
    if (animating) this._requestTileUpdate();
    return result;
  }

  finalizeState() {
    if (this.state.pendingTilesetLoad) {
      this.state.pendingTilesetLoad.cancelled = true;
      this.state.pendingTilesetLoad.tileset?.destroy();
    }
    this.state.tileset3d?.destroy();
    this.state.presentedLayers?.clear();
    this.state.fallbackTiles?.clear();
    this.state.blockedTiles?.clear();
    this.state.committedSelection?.clear();
    if (this.state.tileFadeFrame !== null)
      cancelAnimationFrame(this.state.tileFadeFrame);
    super.finalizeState();
  }

  _updateTileset(viewports) {
    const tileset = this.state.tileset3d;
    const memory = tileset?.options?.maximumMemoryUsage;
    // The installed cache reads this property, not options.maximumMemoryUsage.
    if (tileset?.frameNumber === 0 && Number.isFinite(memory) && memory >= 0)
      tileset.maximumMemoryUsage = memory;
    const previous = this.state.lastUpdatedViewports;
    const bootstrap =
      this.state.tileset3d?.frameNumber === 0 &&
      this.props.visible !== false &&
      this.props.opacity > 0 &&
      this.state.tileset3d.options?.loadTiles !== false &&
      viewports &&
      Object.keys(viewports).length === 0 &&
      previous &&
      Object.keys(previous).length > 0;
    return super._updateTileset(bootstrap ? previous : viewports);
  }
}
CompatibleTile3DLayer.layerName = "CompatibleTile3DLayer";
CompatibleTile3DLayer.defaultProps = {
  tileFadeDuration: { type: "number", min: 0, value: BUILDING_TILE_FADE_MS },
  maxNewTilesPerFrame: { type: "number", min: 1, value: 2 },
};
