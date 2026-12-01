const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 15 * 60 * 1000;

/** Foreground only; at most one scheduled check at a time per mounted shell. */
export function watchUpdateChecks(check: () => Promise<boolean>, startupDelay = 3000): () => void {
  let due = Date.now() + startupDelay;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let stopped = false;

  function schedule() {
    clearTimeout(timer);
    if (stopped || busy || document.hidden) return;
    timer = setTimeout(() => {
      if (stopped || document.hidden) return;
      busy = true;
      void check().catch(() => false).then(ok => {
        due = Date.now() + (ok ? CHECK_INTERVAL_MS : RETRY_INTERVAL_MS);
        busy = false;
        schedule();
      });
    }, Math.max(0, due - Date.now()));
  }

  document.addEventListener("visibilitychange", schedule);
  window.addEventListener("focus", schedule);
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", schedule);
    window.removeEventListener("focus", schedule);
  };
}
