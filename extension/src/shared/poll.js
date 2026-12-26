// The API holds a poll open until the job's status changes (`?wait=`), so the
// next one can follow at once. A quick answer with nothing new means the wait
// was not honoured (older backend, proxy): back off.
export function pollDelay(elapsedMs, tookMs, changed) {
  // A status only moves forward (queued, running, done), so this cannot spin.
  if (changed) return 0;
  const gap = elapsedMs < 5_000 ? 1_200 : elapsedMs < 30_000 ? 2_500 : 5_000;
  return Math.max(250, gap - tookMs);
}
