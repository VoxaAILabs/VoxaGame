// Vitest rejects a timed-out case without cancelling its async body. Wait
// for its finally blocks before deleting a workspace or reusing an IPC pair.
export function serialCases() {
  let settled = Promise.resolve();
  return {
    run<Args extends unknown[]>(fn: (...args: Args) => Promise<void>) {
      return (...args: Args) => {
        const result = settled.then(() => fn(...args));
        settled = result.catch(() => {});
        return result;
      };
    },
    drain: () => settled,
  };
}
