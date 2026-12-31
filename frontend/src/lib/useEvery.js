import { useEffect, useRef } from 'react';

// Runs fn every ms while the tab is visible, so details the AI adds show up without a reload.
// Skipped while someone is typing or picking in a field, so a refresh never replaces what they are editing.
export function useEvery(fn, ms = 30_000) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const t = setInterval(() => {
      if (document.hidden || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName ?? '')) return;
      ref.current();
    }, ms);
    return () => clearInterval(t);
  }, [ms]);
}
