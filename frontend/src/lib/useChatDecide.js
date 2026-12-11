import { useEffect, useRef, useState } from 'react';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { plural } from './format.js';
import { showSugg } from './inbox.js';

/**
 * Add or skip chat details, shown at once and put back if the server refuses; each add or skip can be undone for 5 seconds.
 * Shared by the Inbox panel and the Order page. local = values just added, keyed scope:field:item, shown until the lead reloads.
 */
export function useChatDecide({ run, setRun, reloadLead, onChanged }) {
  const { say } = useApp();
  const [local, setLocal] = useState(new Map());
  const [undo, setUndo] = useState(null);                   // { ids, text }
  const timer = useRef();
  useEffect(() => () => clearTimeout(timer.current), []);

  const showUndo = (u) => { clearTimeout(timer.current); setUndo(u); timer.current = setTimeout(() => setUndo(null), 5000); };
  const decide = async (action, ids) => {
    if (!run || !ids.length) return;
    const before = run;
    const keyOf = (s) => (s.scope === 'new_item' ? null : `${s.scope}:${s.field}:${s.item_id ?? ''}`);
    setRun({ ...run, suggestions: run.suggestions.map((s) => (ids.includes(s.id) ? { ...s, status: action === 'accept' ? 'accepted' : 'dismissed' } : s)) });
    if (action === 'accept') setLocal((m) => { const n = new Map(m); for (const s of run.suggestions) if (ids.includes(s.id) && keyOf(s)) n.set(keyOf(s), showSugg(s)); return n; });
    try {
      const r = await (action === 'accept' ? api.acceptExtraction : api.dismissExtraction)(run.id, ids);
      if (action === 'accept') await reloadLead();
      setLocal(new Map()); setRun(r); onChanged?.();
      if (r.failed) say(`${plural(r.failed, 'detail')} could not be added: the lead changed. Check the lead.`);
      const n = action === 'accept' ? r.applied : ids.length;
      showUndo({ ids, text: action === 'accept' ? `${plural(n, 'detail')} added` : `${plural(n, 'detail')} skipped` });
    } catch (e) { setRun(before); setLocal(new Map()); say(e.message); }
  };
  /** Returns what was undone (so the caller can focus it), or null. */
  const doUndo = async () => {
    const u = undo; setUndo(null); clearTimeout(timer.current);
    if (!u) return null;
    try {
      const r = await api.revertExtraction(run.id, u.ids);
      setRun(r); await reloadLead(); onChanged?.();
      say(r.failed ? `${plural(r.failed, 'detail')} changed since, so ${r.failed === 1 ? 'it was' : 'they were'} kept` : 'Undone');
      return u;
    } catch (e) { say(e.message); return null; }
  };
  const reset = () => { setLocal(new Map()); setUndo(null); };
  return { local, undo, decide, doUndo, reset };
}

