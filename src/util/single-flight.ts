/**
 * One run at a time of an async job: while a run is pending, `run()` hands
 * back the same promise instead of starting a second. It clears when the run
 * settles, a rejection included, so the next call starts fresh.
 */
export function singleFlight<T>(fn: () => Promise<T>): { run: () => Promise<T>; inFlight: () => Promise<T> | null } {
  let pending: Promise<T> | null = null;
  const run = (): Promise<T> => {
    if (pending) return pending;
    const p = (async () => fn())();
    pending = p;
    const clear = () => { if (pending === p) pending = null; };
    p.then(clear, clear);
    return p;
  };
  return { run, inFlight: () => pending };
}
