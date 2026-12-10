import sharp from "sharp";
import {
  buildGlb,
  glbChunks,
  paddedChunk,
  readB3dm,
  writeB3dm,
} from "./background-lite-b3dm-container.mjs";

export async function capHighlightedTextures(source, maximumDimension) {
  const parts = readB3dm(source);
  if (parts.header.declaredByteLength !== source.length)
    throw new Error("Highlighted geometry is not a complete B3DM");
  const { json, binary } = glbChunks(parts.glb);
  if (!json.images?.length) return source;
  if (json.buffers?.length !== 1 || json.buffers[0].uri !== undefined)
    throw new Error(
      "Highlighted tile textures must use one embedded GLB buffer",
    );

  const replacements = new Map();
  let changed = false;
  for (const image of json.images) {
    const view = json.bufferViews?.[image.bufferView];
    const offset = view?.byteOffset ?? 0;
    if (view?.buffer !== 0 || offset + view.byteLength > binary.length)
      throw new Error(
        "Highlighted tile image has no valid embedded buffer view",
      );
    if (!replacements.has(image.bufferView)) {
      const pixels = binary.subarray(offset, offset + view.byteLength);
      const pipeline = sharp(pixels);
      const { format, width, height } = await pipeline.metadata();
      if (format !== "png" && format !== "jpeg")
        throw new Error(
          `Unsupported highlighted tile texture format: ${format}`,
        );
      const resize = Math.max(width, height) > maximumDimension;
      const data = resize
        ? await pipeline
            .keepIccProfile()
            .resize(maximumDimension, maximumDimension, {
              fit: "inside",
              withoutEnlargement: true,
            })
            .png({ compressionLevel: 6, adaptiveFiltering: true })
            .toBuffer()
        : pixels;
      replacements.set(image.bufferView, {
        data,
        mimeType: resize || format === "png" ? "image/png" : "image/jpeg",
      });
      changed ||= resize;
    }
    const { mimeType } = replacements.get(image.bufferView);
    changed ||= image.mimeType !== mimeType;
    image.mimeType = mimeType;
  }
  if (!changed) return source;

  let offset = 0;
  const chunks = json.bufferViews.map((view, index) => {
    const start = view.byteOffset ?? 0;
    const data =
      replacements.get(index)?.data ??
      binary.subarray(start, start + view.byteLength);
    const chunk = paddedChunk(data, 0);
    view.byteOffset = offset;
    view.byteLength = data.length;
    offset += chunk.length;
    return chunk;
  });
  json.buffers[0].byteLength = offset;
  return writeB3dm(parts, buildGlb(json, Buffer.concat(chunks)));
}
