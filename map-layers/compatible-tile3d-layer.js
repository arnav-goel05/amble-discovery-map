import { Tile3DLayer } from "@deck.gl/geo-layers";

// Deck 8 can consume the initial viewport while awaiting tileset metadata.
// Its metadata callback then sees an empty map, and an unchanged camera never
// schedules another traversal. Bootstrap only that unvisited initial tileset.
export class CompatibleTile3DLayer extends Tile3DLayer {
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
