/**
 * Loads a list page by page: the first page shows at once, the rest follow in the background. A refresh (keep: true)
 * leaves the old list on screen and swaps in the new one only when it is complete. fetchPage({ skip, limit }) -> rows.
 * onRows(rows, more) gets the list so far and whether more is coming. Returns a function that cancels the load.
 */
export function loadPages(fetchPage, onRows, { first = 50, size = 100, keep = false, onError } = {}) {
  let stop = false;
  (async () => {
    let all = [], skip = 0, limit = first;
    for (;;) {
      const page = await fetchPage({ skip, limit });
      if (stop) return;
      all = all.concat(page);
      const more = page.length === limit;
      if (!keep || !more) onRows(all, more);
      if (!more) return;
      skip += limit; limit = size;
    }
  })().catch((e) => { if (!stop) onError?.(e); });
  return () => { stop = true; };
}
