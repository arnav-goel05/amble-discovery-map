// Bound the entire operation (including body decoding), even if a provider ignores abort.
export async function withRequestDeadline(
  operation,
  { signal, timeoutMs = 12_000 } = {},
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new TypeError("Request timeout must be positive");
  const controller = new AbortController();
  let rejectAbort;
  const aborted = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  const cancel = (name, message) => {
    const error = new DOMException(message, name);
    controller.abort(error);
    rejectAbort(error);
  };
  const onAbort = () => cancel("AbortError", "The request was canceled.");
  const timer = setTimeout(
    () => cancel("TimeoutError", "The request timed out."),
    timeoutMs,
  );
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return operation(controller.signal);
      }),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
