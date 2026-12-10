"use strict";

const routes = new Map([
  ["www.catch.sg", "/-/media/"],
  ["www.sistic.com.sg", "/sites/default/files/"],
  ["applications-media.feverup.com", "/image/upload/"],
  ["assets.content.stb.gov.sg", "/events/"],
]);

const artworkOrigins = [...routes.keys()]
  .map((host) => `https://${host}`)
  .join(" ");

function eventArtworkUrl(value, base) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim(), base);
    const path = routes.get(url.hostname);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      !path ||
      !url.pathname.startsWith(path)
    )
      return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function catchArtwork(detail = {}, listing = {}) {
  return (
    [
      ...(Array.isArray(detail.LstBannerImage)
        ? detail.LstBannerImage
        : []
      ).map((item) => item?.Image?.Url),
      detail.ThumbnailImage?.Url,
      listing.ThumbnailImage?.Url,
    ]
      .map((value) => eventArtworkUrl(value, "https://www.catch.sg/"))
      .find(Boolean) ?? null
  );
}

function sisticArtwork(detail = {}, listing = {}) {
  return (
    [
      detail.images?.[0]?.full_image,
      [].concat(detail.horizontal_image ?? [])[0],
      [].concat(detail.thumb_image ?? [])[0],
      [].concat(listing.thumb_image ?? [])[0],
    ]
      .map((value) => eventArtworkUrl(value, "https://www.sistic.com.sg/"))
      .find(Boolean) ?? null
  );
}

module.exports = {
  artworkOrigins,
  eventArtworkUrl,
  catchArtwork,
  sisticArtwork,
};
