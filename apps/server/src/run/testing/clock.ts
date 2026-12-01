/** Manual clock shared by the pty command delay and the supervisor's sleeps. */
export function clock() {
  let now = 0;
  let timers: { at: number; fn: () => void }[] = [];
  const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const schedule = (fn: () => void, ms: number): (() => void) => {
    const t = { at: now + ms, fn };
    timers.push(t);
    return () => {
      timers = timers.filter((x) => x !== t);
    };
  };
  return {
    now: () => now,
    schedule,
    sleep: (ms: number) => new Promise<void>((resolve) => void schedule(resolve, ms)),
    flush,
    /** advances in steps so timers registered by a fired timer (poll loops) run at their own time */
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await flush();
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        now = next.at;
        timers = timers.filter((t) => t !== next);
        next.fn();
      }
      now = end;
      await flush();
    },
  };
}
