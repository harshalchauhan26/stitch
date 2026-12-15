import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import DateFilter, { NO_DATES, inRange } from '../components/DateFilter.jsx';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import { Avatar, Button, GlassPanel, Pill, Skeleton } from '../components/ui.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { dayLabel, fromLink, inr, phone, productName } from '../lib/format.js';
import { openWhatsApp, who } from '../lib/inbox.js';
import { loadPages } from '../lib/pages.js';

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
  const { brand, setBrand, brands, brandById, say, user } = useApp();
  const saved = `stitch.leads.${user.id}`;                              // last tab and brand, per user
  const [init] = useState(() => JSON.parse(localStorage.getItem(saved) ?? '{}'));     // read once, before anything saves
  const [tab, setTab] = useState(init.tab ?? 'needs');
  const [rows, setRows] = useState(null);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState('');
  const [dates, setDates] = useState(NO_DATES);
  const [over, setOver] = useState(null);
  const [params, setParams] = useSearchParams();
  const dueWeek = params.get('due') === 'week';                         // from Home's "Due this week" tile

  useEffect(() => {                                                      // the saved brand, if this user can still see it
    const b = init.brand;
    if (b && (b === 'ALL' || brands.some((x) => x.id === b))) setBrand(b);
  }, [init, brands]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { localStorage.setItem(saved, JSON.stringify({ tab, brand })); }, [saved, tab, brand]);

  const closed = tab === 'closed';
  // the first 50 at once, the rest in the background; a refresh keeps the list on screen until the new one is complete
  const cancel = useRef(null), has = useRef(false);
  const load = useCallback(() => {
    cancel.current?.();
    cancel.current = loadPages(({ skip, limit }) => api.leads({ brand: brand === 'ALL' ? undefined : brand, stage_type: closed ? 'closed' : 'open', skip, limit })
      .then((r) => { setTotal(r.total); return r.leads; }), (r) => { setRows(r); has.current = true; }, { keep: has.current, onError: (e) => say(e.message) });
  }, [brand, closed, say]);
  useEffect(() => { has.current = false; setRows(null); load(); return () => cancel.current?.(); }, [load]);

  const needCount = (rows ?? []).filter((l) => l.next_step).length;
  const visible = useMemo(() => (rows ?? []).filter((l) => {
    if (tab === 'needs' && !l.next_step) return false;
    if (!inRange(l.created_at, dates)) return false;
    if (dueWeek && !(l.days_to_event != null && l.days_to_event >= 0 && l.days_to_event <= 6)) return false;
    const s = q.trim().toLowerCase();
    return !s || `${l.client.name ?? ''} ${l.client.phone} ${l.lead_no} ${l.looking_for.join(' ')}`.toLowerCase().includes(s);
  }), [rows, tab, q, dueWeek, dates]);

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
      load();
    } catch (e) {
      if (e.code === 'blocked') say(`Can't move to ${stage} yet: ${e.blockers.map((b) => b.label).join(', ')}`);
      else say(e.message);
      load();
    }
  };

  const open = (l) => nav(`/leads/${l.id}`);
  // a row is a link: the name is a real <a> (Tab, Enter, middle-click, open in a new tab); a click anywhere else opens it too
  const newTab = (l) => window.open(`/leads/${l.id}`, '_blank', 'noopener');
  const rowClick = (l) => (e) => { if (e.target.closest('a, button')) return; if (e.ctrlKey || e.metaKey) newTab(l); else open(l); };
  const rowAux = (l) => (e) => { if (e.button === 1 && !e.target.closest('a, button')) newTab(l); };
  const askWhen = (l) => (e) => {
    e.stopPropagation();
    const c = who(l.client);
    openWhatsApp(l.client.phone, `Hi${c.generic ? '' : ` ${c.name.split(' ')[0]}`}! Could you let us know by when you need it?`);
  };
  const needed = (l) => {
    if (!l.needed_by) return l.stage_type === 'open' && l.client.phone ? <button type="button" className="ask" onClick={askWhen(l)}>Ask</button> : <span className="mut">—</span>;
    const d = daysTo(l.needed_by);
    return <span style={d >= 0 && d <= 3 ? { color: 'var(--goldT)', fontWeight: 500 } : undefined}>{dayLabel(l.needed_by).replace(/^0/, '')}</span>;
  };
  const customer = (l, link) => { const c = who(l.client); const name = link ? <Link to={`/leads/${l.id}`} className="row-link">{c.name}</Link> : <b>{c.name}</b>; return (
    <span className="lc"><Avatar name={c.name} label={c.label} /><span className="need-t">{name}<span className="mut need-r">{[c.generic && phone(l.client.phone), l.lead_no, l.brand.name].filter(Boolean).join(' · ')}</span></span></span>
  ); };
  const products = (l) => (l.looking_for.length ? l.looking_for.map((p, i) => (
    <span key={i}>{i > 0 && ', '}{productName(p)}{fromLink(p) && <span className="lf-link" title="From a product link" aria-label="from a product link"><Icon name="link" small /></span>}</span>
  )) : '—');
  // Value only when it says something: hidden while more than 70% of the rows have none
  const showValue = visible.filter((l) => l.value == null).length <= visible.length * 0.7;

  return (
    <div className="leads">
      <header className="phd gp phd-panel">
        <div className="phd-t">
          <h1 className="ttl">Leads</h1>
          <p className="mut">{!rows ? '\u00a0' : closed ? `${total} won and lost` : `${total} open · ${needCount} need you`}</p>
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
        <DateFilter label="Added" value={dates} onChange={setDates} />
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
                      <span className="mut need-r">{products(l)}</span>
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
            <thead><tr><th>Customer</th><th>Looking for</th><th>Stage</th><th>Needed by</th>{showValue && <th className="num">Value</th>}<th>Next step</th></tr></thead>
            <tbody>
              {visible.map((l) => (
                <tr key={l.id} onClick={rowClick(l)} onAuxClick={rowAux(l)}>
                  <td>{customer(l, true)}</td>
                  <td className="lf">{products(l)}</td>
                  <td><Pill tone={l.stage_type === 'won' ? 'ok' : undefined}>{l.stage}</Pill></td>
                  <td>{needed(l)}</td>
                  {showValue && <td className="num">{l.value == null ? '—' : inr(l.value)}</td>}
                  <td>{l.next_step && <Pill tone={STEP[l.next_step][0]}>{STEP[l.next_step][1]}</Pill>}</td>
                </tr>
              ))}
              {!rows && <tr><td colSpan={6}><Skeleton rows={8} /></td></tr>}
              {rows && visible.length === 0 && <tr><td colSpan={6} className="mut">{tab === 'needs' ? 'Nothing needs you right now.' : 'No leads here.'}</td></tr>}
            </tbody>
          </table>
        </GlassPanel>
      )}
    </div>
  );
}
