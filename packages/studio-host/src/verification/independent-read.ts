/**
 * Only for read-only requests with detached inputs. The caller retains any
 * private files until the transport settles, even if it ignores cancellation.
 */
export async function independentRead<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return send();
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = await Promise.race([send(), cancelled]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
