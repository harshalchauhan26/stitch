import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import { Avatar, Button, GlassPanel, Pill } from '../components/ui.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { dayLabel, inr } from '../lib/format.js';
import { who } from '../lib/inbox.js';

const TABS = [['needs', 'Needs you'], ['open', 'All open'], ['board', 'Board'], ['closed', 'Won & lost']];
const STEP = { reply: ['reply', 'Reply'], details: ['details', 'Add details'], ask: ['missing', 'Ask for info'], quote: ['quote', 'Send quote'], payment: ['ok', 'Confirm payment'] };
const daysTo = (iso) => Math.round((new Date(`${iso.slice(0, 10)}T00:00:00`) - new Date(new Date().toDateString())) / 864e5);

/** Leads: a table of who needs you, every open lead, a board per stage, or the closed ones. A row opens the lead's own page. */
export default function Leads() {
  const { user } = useApp();
  return user ? <LeadsList key={user.id} /> : null;           // the saved tab and brand are per user: wait for the user
}

function LeadsList() {
  const nav = useNavigate();
  const { brand, setBrand, brands, brandById, refreshSummary, say, user } = useApp();
  const saved = `stitch.leads.${user.id}`;                              // last tab and brand, per user
  const [init] = useState(() => JSON.parse(localStorage.getItem(saved) ?? '{}'));     // read once, before anything saves
  const [tab, setTab] = useState(init.tab ?? 'needs');
  const [rows, setRows] = useState(null);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState('');
  const [over, setOver] = useState(null);
  const [params, setParams] = useSearchParams();
  const dueWeek = params.get('due') === 'week';                         // from Home's "Due this week" tile

  useEffect(() => {                                                      // the saved brand, if this user can still see it
    const b = init.brand;
    if (b && (b === 'ALL' || brands.some((x) => x.id === b))) setBrand(b);
  }, [init, brands]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { localStorage.setItem(saved, JSON.stringify({ tab, brand })); }, [saved, tab, brand]);

  const closed = tab === 'closed';
  const seq = useRef(0);                                                 // only the latest request fills the list
  const load = useCallback(() => { const n = ++seq.current; return api.leads({ brand: brand === 'ALL' ? undefined : brand, stage_type: closed ? 'closed' : 'open', limit: 200 })
    .then((r) => { if (n === seq.current) { setRows(r.leads); setTotal(r.total); } }).catch((e) => say(e.message)); }, [brand, closed, say]);
  useEffect(() => { setRows(null); load(); }, [load]);

  // ponytail: the list is the 200 most recently changed; "need you" counts those. Page through the API if a brand outgrows it.
  const needCount = (rows ?? []).filter((l) => l.next_step).length;
  const visible = useMemo(() => (rows ?? []).filter((l) => {
    if (tab === 'needs' && !l.next_step) return false;
    if (dueWeek && !(l.days_to_event != null && l.days_to_event >= 0 && l.days_to_event <= 6)) return false;
    const s = q.trim().toLowerCase();
    return !s || `${l.client.name ?? ''} ${l.client.phone} ${l.lead_no} ${l.looking_for.join(' ')}`.toLowerCase().includes(s);
  }), [rows, tab, q, dueWeek]);

  // Board: the open and won stages, in pipeline order; with all brands, every brand's stages in turn
  const columns = useMemo(() => {
    const names = [];
    for (const b of brand === 'ALL' ? brands : [brandById(brand)].filter(Boolean)) {
      for (const s of b.lead_pipeline) if (s.type !== 'lost' && !names.some((n) => n.name === s.name)) names.push(s);
    }
    return names;
  }, [brand, brands, brandById]);
  const moveTo = async (leadId, stage) => {
    const l = rows.find((x) => x.id === leadId);
    if (!l || l.stage === stage) return;
    if (!brandById(l.brand.id)?.lead_pipeline.some((s) => s.name === stage)) { say(`${l.brand.name} has no ${stage} stage`); return; }
    try {
      const r = await api.moveLead(leadId, { version: l.version, to: stage });
      say(r.order_id ? `${who(l.client).name} is ${stage}: order created` : `${who(l.client).name} moved to ${stage}`);
      load(); refreshSummary();
    } catch (e) {
      if (e.code === 'blocked') say(`Can't move to ${stage} yet: ${e.blockers.map((b) => b.label).join(', ')}`);
      else say(e.message);
      load();
    }
  };

  const open = (l) => nav(`/leads/${l.id}`);
  const needed = (l) => {
    if (!l.needed_by) return <span className="faint">Not shared</span>;
    const d = daysTo(l.needed_by);
    return <span style={d >= 0 && d <= 3 ? { color: 'var(--goldT)', fontWeight: 500 } : undefined}>{dayLabel(l.needed_by).replace(/^0/, '')}</span>;
  };
  const customer = (l) => { const c = who(l.client); return (
    <span className="lc"><Avatar name={c.name} label={c.label} /><span className="need-t"><b>{c.name}</b><span className="mut need-r">{l.lead_no} · {l.brand.name}</span></span></span>
  ); };

  return (
    <div className="leads">
      <header className="phd gp phd-panel">
        <div className="phd-t">
          <h1 className="ttl">Leads</h1>
          <p className="mut">{!rows ? 'Loading…' : closed ? `${total} won and lost` : `${total} open · ${needCount} need you`}</p>
        </div>
        <div className="phd-tools">
          <div className="srch">
            <Icon name="search" className="mut" style={{ position: 'absolute', left: 12 }} />
            <input data-search className="inp" aria-label="Search leads" placeholder="Name, phone, LD-number or product" value={q}
              onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setQ(''), e.target.blur())} />
          </div>
          <Button to="/gaps">Follow-ups</Button>
          <Button variant="primary" icon="plus" to="/leads/new">New lead</Button>
        </div>
      </header>

      <div className="lbar">
        <div className="seg gp" role="tablist" aria-label="Show">
          {TABS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{label}</button>)}
        </div>
        {dueWeek && <button type="button" className="chip blu" onClick={() => setParams({})} aria-label="Show all leads">Needed in the next 7 days<Icon name="x" small /></button>}
        <span style={{ flexGrow: 1 }} />
        <div className="bpills" role="group" aria-label="Brand">
          {[{ id: 'ALL', name: 'All brands' }, ...brands].map((b) => <button key={b.id} type="button" className={brand === b.id ? 'on' : ''} onClick={() => setBrand(b.id)}>{b.name}</button>)}
        </div>
      </div>

      {tab === 'board' ? (
        <div className="board">
          {columns.map((col) => {
            const cards = visible.filter((l) => l.stage === col.name);
            return (
              <section key={col.name} className={`col${over === col.name ? ' over' : ''}`} aria-label={col.name}
                onDragOver={(e) => { e.preventDefault(); setOver(col.name); }} onDragLeave={() => setOver((o) => (o === col.name ? null : o))}
                onDrop={(e) => { e.preventDefault(); setOver(null); moveTo(e.dataTransfer.getData('text/plain'), col.name); }}>
                <div className="colh">{col.name}<span className="chip" style={{ marginLeft: 'auto' }}>{cards.length}</span></div>
                <div className="cards">
                  {cards.map((l) => (
                    <article key={l.id} className="card" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', l.id)} onClick={() => open(l)}>
                      {customer(l)}
                      <span className="mut need-r">{l.looking_for.join(', ') || '—'}</span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>{needed(l)}<span style={{ flexGrow: 1 }} />{l.next_step && <Pill tone={STEP[l.next_step][0]}>{STEP[l.next_step][1]}</Pill>}</span>
                    </article>
                  ))}
                  {cards.length === 0 && <div className="mut" style={{ fontSize: 12, padding: '6px 4px' }}>No leads here</div>}
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        <GlassPanel className="ltbl">
          <table>
            <thead><tr><th>Customer</th><th>Looking for</th><th>Stage</th><th>Needed by</th><th className="num">Value</th><th>Next step</th></tr></thead>
            <tbody>
              {visible.map((l) => (
                <tr key={l.id} tabIndex={0} onClick={() => open(l)} onKeyDown={(e) => e.key === 'Enter' && open(l)}>
                  <td>{customer(l)}</td>
                  <td className="lf">{l.looking_for.join(', ') || '—'}</td>
                  <td><Pill tone={l.stage_type === 'won' ? 'ok' : undefined}>{l.stage}</Pill></td>
                  <td>{needed(l)}</td>
                  <td className="num">{l.value == null ? '—' : inr(l.value)}</td>
                  <td>{l.next_step && <Pill tone={STEP[l.next_step][0]}>{STEP[l.next_step][1]}</Pill>}</td>
                </tr>
              ))}
              {rows && visible.length === 0 && <tr><td colSpan={6} className="mut">{tab === 'needs' ? 'Nothing needs you right now.' : 'No leads here.'}</td></tr>}
            </tbody>
          </table>
        </GlassPanel>
      )}
    </div>
  );
}
