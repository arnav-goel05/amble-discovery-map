export const CATEGORY_ART = new Map([
  ["Exhibitions", ["exhibitions", "images-square"]],
  ["Performances", ["performances", "microphone-stage"]],
  ["Workshops & Classes", ["workshops-classes", "paint-brush"]],
  ["Tours & Experiences", ["tours-experiences", "map-trifold"]],
]);

export function renderEventArtwork(
  container,
  { category, artworkUrl = null, lazy = false } = {},
) {
  const [name, icon] = CATEGORY_ART.get(category) ?? ["what", "shapes"];
  const categoryImage = `/event-filter-thumbnails/${name}.png`;
  const image = Object.assign(document.createElement("img"), {
    alt: "",
    decoding: "async",
    referrerPolicy: "no-referrer",
    ...(lazy ? { loading: "lazy", width: 80, height: 80 } : {}),
  });
  const fallbackIcon = document.createElement("i");
  fallbackIcon.className = `ph-bold ph-${icon}`;
  let usingEventArtwork =
    typeof artworkUrl === "string" && artworkUrl.startsWith("https://");
  image.addEventListener("error", () => {
    if (usingEventArtwork) {
      usingEventArtwork = false;
      image.src = categoryImage;
    } else image.remove();
  });
  image.src = usingEventArtwork ? artworkUrl : categoryImage;
  container.replaceChildren(image, fallbackIcon);
}
