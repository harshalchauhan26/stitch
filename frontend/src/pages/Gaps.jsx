import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { dayLabel, plural } from '../lib/format.js';

/**
 * The to-do list: every required field still empty on an open lead. One row per lead with the NUMBER of missing details (and how many
 * of them block the lead), and a dropdown that lists exactly what is left. Leads with a blocking gap come first, then the nearest
 * event (the API already sorts the gaps that way, so leads keep the order of their first gap).
 */
export default function Gaps() {
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const { brand, say } = useApp();
  const [gaps, setGaps] = useState(null);
  const [open, setOpen] = useState(() => new Set());          // lead ids whose dropdown is open
  const level = params.get('level') || '';
  const owner = params.get('owner') || '';
  const set = (k, v) => { const n = new URLSearchParams(params); if (v) n.set(k, v); else n.delete(k); setParams(n, { replace: true }); };

  const load = useCallback(() => api.gaps({ brand: brand === 'ALL' ? undefined : brand, level: level || undefined, owner: owner || undefined }).then(setGaps).catch((e) => say(e.message)), [brand, level, owner, say]);
  useEffect(() => { setGaps(null); load(); }, [load]);

  // one entry per lead: its gaps, how many block it, and the lead's own details (taken from its first gap)
  const leads = useMemo(() => {
    const m = new Map();
    for (const g of gaps ?? []) {
      if (!m.has(g.record_id)) m.set(g.record_id, { id: g.record_id, first: g, gaps: [], blocking: 0 });
      const l = m.get(g.record_id);
      l.gaps.push(g);
      if (g.level === 'blocking') l.blocking++;
    }
    return [...m.values()];
  }, [gaps]);
  const blockingTotal = (gaps ?? []).filter((g) => g.level === 'blocking').length;
  const toggle = (id) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allOpen = leads.length > 0 && leads.every((l) => open.has(l.id));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flexGrow: 1 }}>
      <div style={{ padding: '24px 28px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <h1 className="ttl">Gaps</h1>
          <span style={{ color: 'var(--ink2)' }}>{gaps ? `${plural(gaps.length, 'missing detail')} on ${plural(leads.length, 'lead')}. Blocking ones stop a lead moving on.` : 'Loading…'}</span>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <div className="seg">{[['', 'All'], ['blocking', 'Blocking'], ['needed', 'Needed']].map(([k, l]) => <button key={k} type="button" className={level === k ? 'on' : ''} onClick={() => set('level', k)}>{l}</button>)}</div>
          <div className="seg">{[['', 'Everyone'], ['me', 'Mine']].map(([k, l]) => <button key={k} type="button" className={owner === k ? 'on' : ''} onClick={() => set('owner', k)}>{l}</button>)}</div>
          {gaps && gaps.length > 0 && <>
            <span className="chip" style={{ height: 24 }}><b className="m">{gaps.length}</b>&nbsp;missing</span>
            <span className="chip red" style={{ height: 24 }}><b className="m">{blockingTotal}</b>&nbsp;blocking</span>
            <span className="chip amb" style={{ height: 24 }}><b className="m">{gaps.length - blockingTotal}</b>&nbsp;needed</span>
            <span style={{ flexGrow: 1 }} />
            <button type="button" className="btn gh sm" onClick={() => setOpen(allOpen ? new Set() : new Set(leads.map((l) => l.id)))}>{allOpen ? 'Collapse all' : 'Expand all'}</button>
          </>}
        </div>
      </div>
      <div style={{ flexGrow: 1, overflow: 'auto', padding: '0 28px 28px' }}>
        <div className="tbl gp">
          <div className="r h gp-r"><span>Lead</span><span>What is left</span><span>Stage</span><span>Event</span><span /></div>
          {leads.map((l) => {
            const g = l.first, isOpen = open.has(l.id), needed = l.gaps.length - l.blocking;
            return (
              <div key={l.id} className="gp-lead">
                <div className="r gp-r" role="button" tabIndex={0} aria-expanded={isOpen} onClick={() => toggle(l.id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(l.id); } }} style={{ cursor: 'pointer' }}>
                  <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                    <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}><b style={{ fontWeight: 500 }}>{g.client_name}</b><span className="bd">{g.brand}</span></span>
                    <span className="m mut" style={{ fontSize: 11 }}>{g.record_no}</span>
                  </span>
                  <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span className="chip" style={{ height: 24, fontSize: 12 }}><b className="m">{l.gaps.length}</b>&nbsp;missing</span>
                    {l.blocking > 0 && <span className="chip red" style={{ height: 24, fontSize: 12 }}><Icon name="lock" className="s" /><b className="m">{l.blocking}</b>&nbsp;blocking</span>}
                    {needed > 0 && <span className="chip amb" style={{ height: 24, fontSize: 12 }}><b className="m">{needed}</b>&nbsp;needed</span>}
                  </span>
                  <span className="mut gp-stage" style={{ fontSize: 12 }}>{g.stage}</span>
                  <span className="m gp-event" style={{ fontSize: 12, color: g.days_to_event != null && g.days_to_event <= 14 ? 'var(--red)' : 'var(--ink2)' }}>{g.event_date ? `${dayLabel(g.event_date)} · ${g.days_to_event}d` : '—'}</span>
                  <span className="mut" style={{ justifySelf: 'end' }}><Icon name={isOpen ? 'up' : 'down'} /></span>
                </div>
                {/* the dropdown: everything still missing on this lead, blocking first */}
                {isOpen && (
                  <div className="gp-list">
                    {l.gaps.map((x) => (
                      <div key={`${x.field}-${x.item_id ?? ''}`} className="gp-item" style={{ color: x.level === 'blocking' ? 'var(--red)' : 'var(--ink)' }}>
                        <span className="rd" style={{ background: x.level === 'blocking' ? 'var(--red)' : 'var(--amb)' }} />
                        <span>{x.level === 'blocking' && <Icon name="lock" className="s" style={{ marginRight: 4 }} />}{x.item_label ? `${x.item_label}: ` : ''}{x.label}</span>
                        <span className="mut" style={{ fontSize: 11, marginLeft: 'auto' }}>{x.level === 'blocking' ? 'blocks the next stage' : 'needed'}</span>
                      </div>
                    ))}
                    <div style={{ paddingTop: 6 }}><button type="button" className="btn sm" onClick={() => nav(`/leads/${l.id}`)}>Open {g.record_no}</button></div>
                  </div>
                )}
              </div>
            );
          })}
          {gaps && gaps.length === 0 && <div className="r" style={{ gridTemplateColumns: '1fr' }}><span className="chip grn" style={{ justifySelf: 'start' }}><Icon name="check" small />Nothing missing</span></div>}
        </div>
      </div>
    </div>
  );
}
