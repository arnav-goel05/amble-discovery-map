import { AJAXError, ErrorEvent } from "maplibre-gl";

export function mapResourceError(url) {
  return new ErrorEvent(new AJAXError(403, "Forbidden", url, new Blob()));
}
