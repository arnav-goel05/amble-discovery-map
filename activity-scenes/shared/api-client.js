import { withRequestDeadline } from "./request-deadline.js";

export class ApiClientError extends Error {
  constructor(code, message, { status = 0, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "ApiClientError";
    this.code = code;
    this.status = status;
  }
}

function validateEnvelope(payload, response) {
  if (!payload || payload.schemaVersion !== "1.0")
    throw new ApiClientError(
      "response_contract_invalid",
      "The service returned an unsupported response.",
      { status: response.status },
    );
  if (payload.error)
    throw new ApiClientError(
      payload.error.code || "request_failed",
      payload.error.message || "The request failed.",
      { status: response.status },
    );
  if (
    !("data" in payload) ||
    typeof payload.stale !== "boolean" ||
    typeof payload.fetchedAt !== "string"
  )
    throw new ApiClientError(
      "response_contract_invalid",
      "The service returned an incomplete response.",
      { status: response.status },
    );
  return payload;
}

export async function requestJson(
  url,
  { fetchImpl = fetch, timeoutMs = 12_000, ...options } = {},
) {
  try {
    return await withRequestDeadline(
      async (signal) => {
        const response = await fetchImpl(url, {
          ...options,
          headers: {
            Accept: "application/json",
            ...(options.body ? { "Content-Type": "application/json" } : {}),
            ...options.headers,
          },
          credentials: "same-origin",
          signal,
        });
        let payload;
        try {
          payload = await response.json();
        } catch (cause) {
          throw new ApiClientError(
            "response_json_invalid",
            "The service returned an unreadable response.",
            { status: response.status, cause },
          );
        }
        if (!response.ok && !payload?.error)
          throw new ApiClientError("request_failed", "The request failed.", {
            status: response.status,
          });
        return validateEnvelope(payload, response);
      },
      { signal: options.signal, timeoutMs },
    );
  } catch (error) {
    if (error instanceof ApiClientError) throw error;
    if (error?.name === "TimeoutError")
      throw new ApiClientError("request_timeout", "The request timed out.", {
        cause: error,
      });
    if (error?.name === "AbortError")
      throw new ApiClientError(
        "request_cancelled",
        "The request was canceled.",
        {
          cause: error,
        },
      );
    throw new ApiClientError(
      "service_unavailable",
      "The service is unavailable.",
      { cause: error },
    );
  }
}

export async function loadPublicSnapshot(options = {}) {
  const snapshot = await requestJson("/api/snapshot", options);
  if (!snapshot.data.activitiesRef || snapshot.data.eventsRef)
    throw new ApiClientError(
      "activity_snapshot_contract_unsupported",
      "The service returned an unsupported event-data contract.",
    );
  const [landmarks, pois, activities] = await Promise.all([
    requestJson(snapshot.data.landmarksRef, options),
    requestJson(snapshot.data.poisRef, options),
    requestJson(snapshot.data.activitiesRef, options),
  ]);
  if (
    activities.data?.schemaVersion !== "1.0" ||
    !Array.isArray(activities.data?.records)
  )
    throw new ApiClientError(
      "activity_catalogue_contract_invalid",
      "The service returned an invalid activity catalogue.",
    );
  return {
    metadata: snapshot.data,
    landmarks: landmarks.data,
    pois: pois.data,
    activities: activities.data,
    stale: snapshot.stale,
    warning: snapshot.warning,
  };
}
