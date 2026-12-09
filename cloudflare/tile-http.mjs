// HTTP semantics for public R2 geometry. No origin/provider calls occur here.
const etags = (value) => value?.match(/(?:W\/)?"[^"\r\n]*"/g) ?? [];
const weak = (value) => value?.replace(/^W\//, "");
const matches = (value, etag, strong = false) =>
  value?.trim() === "*" ||
  etags(value).some((candidate) =>
    strong
      ? !candidate.startsWith("W/") &&
        !etag?.startsWith("W/") &&
        candidate === etag
      : weak(candidate) === weak(etag),
  );
const seconds = (date) => Math.floor(Number(date) / 1000);

export function normalizedConditions(headers) {
  const result = new Headers(headers);
  if (result.has("if-match")) result.delete("if-unmodified-since");
  if (result.has("if-none-match")) result.delete("if-modified-since");
  result.delete("if-range");
  return result;
}

export function conditionalStatus(headers, object) {
  const modified =
    object.uploaded instanceof Date ? seconds(object.uploaded) : NaN;
  const match = headers.get("if-match");
  if (match && !matches(match, object.httpEtag, true)) return 412;
  const unmodified = Date.parse(headers.get("if-unmodified-since") || "");
  if (!match && Number.isFinite(unmodified) && modified > seconds(unmodified))
    return 412;
  const none = headers.get("if-none-match");
  if (none && matches(none, object.httpEtag)) return 304;
  const since = Date.parse(headers.get("if-modified-since") || "");
  if (!none && Number.isFinite(since) && modified <= seconds(since)) return 304;
  return null;
}

export function ifRangeMatches(value, object) {
  // Dates cannot be assumed strong validators for objects that may update twice
  // in one second. A full 200 is the safe permitted fallback for those requests.
  return value && !value.startsWith("W/") && value === object.httpEtag;
}

export function rangeDisposition(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value || "");
  if (!match || (!match[1] && !match[2])) return "ignore";
  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if (
    (first !== null && !Number.isSafeInteger(first)) ||
    (last !== null && !Number.isSafeInteger(last))
  )
    return "ignore";
  if (
    size === 0 ||
    (first === null && last === 0) ||
    (first !== null && first >= size)
  )
    return "unsatisfiable";
  if (first !== null && last !== null && first > last) return "ignore";
  return "range";
}
