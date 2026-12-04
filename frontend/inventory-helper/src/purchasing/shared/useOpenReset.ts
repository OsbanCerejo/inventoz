// Runs `reset` each time a panel opens (closed → open), and never while it stays open, so data reloading behind an
// open form never wipes what the employee is typing.
import { useEffect, useRef } from "react";

export function useOpenReset(open: boolean, reset: () => void): void {
  const wasOpen = useRef(false);
  const latest = useRef(reset);
  latest.current = reset;
  useEffect(() => {
    if (open && !wasOpen.current) latest.current();
    wasOpen.current = open;
  }, [open]);
}
