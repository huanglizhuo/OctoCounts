import { useEffect, useRef, useState } from "react";

// Button feedback state for copy actions. "copied"/"failed" auto-resets to
// "idle" after ~2s (a stuck label reads as a persistent state, not a
// transient result — the same cadence report/Share.tsx uses), and resets
// immediately whenever the copied value changes: feedback about the old
// URL/markdown/snippet must never sit next to the new one. The timer is
// cleared on unmount and on every re-arm.
export type CopyFeedback = "idle" | "copied" | "failed";

const RESET_DELAY_MS = 2000;

export function useCopyFeedback(value: string): [CopyFeedback, (next: "copied" | "failed") => void] {
  const [state, setState] = useState<CopyFeedback>("idle");
  const timer = useRef(0);

  useEffect(() => {
    // First mount: the state is already "idle", so this is a no-op. Later
    // runs mean the copied value changed — whatever the button said about
    // the previous value is stale.
    setState("idle");
    window.clearTimeout(timer.current);
  }, [value]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const report = (next: "copied" | "failed") => {
    setState(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), RESET_DELAY_MS);
  };

  return [state, report];
}
