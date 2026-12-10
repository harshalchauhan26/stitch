import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { ago, fullDate } from '../lib/format.js';

const PASS = [
  ['stale', 'Stale chats = 0'], ['silent_drops', 'Silent drops = 0'], ['exceptions_visible', 'Every exception in the queue'],
  ['flags_filled', 'Quote / derived flags filled'], ['no_auto_money_or_derived', 'No money or worked-out value auto-saved'],
  ['no_auto_wrong_field', 'No value auto-saved on the wrong field'],
  ['measurement_recall', 'Measurement recall ≥ 90%'], ['deadline_recall', 'Deadline recall ≥ 95%'],
];
const COLS = [
  ['chats', 'Chats'], ['stale', 'Stale'], ['truncated', 'Cut off'], ['silent_drops', 'Dropped'], ['exceptions_open', 'Open exceptions'],
  ['quote_pct', '% quote'], ['derived_pct', '% derived'], ['money_suggestions', 'Money'], ['wrong_field', 'Wrong field'],
  ['measurement_recall', 'Measure recall %'], ['deadline_recall', 'Deadline recall %'], ['auto_candidates', 'Auto-save ready'],
];
const BAD = { stale: 1, truncated: 1, silent_drops: 1, wrong_field: 1 };
const shown = (v) => (v === null || v === undefined ? '—' : v);
const valueOf = (r) => (r.type === 'currency' ? `₹${(Number(r.value) / 100).toLocaleString('en-IN')}` : typeof r.value === 'object' ? JSON.stringify(r.value) : String(r.value));

function Table({ rows, name }) {
  const grid = `1.4fr repeat(${COLS.length}, 1fr)`;
  return (
    <div className="tbl">
      <div className="r h" style={{ gridTemplateColumns: grid }}><span>{name}</span>{COLS.map(([, l]) => <span key={l}>{l}</span>)}</div>
      {rows.map((r) => (
        <div key={r.brand_id ?? r.model ?? 'all'} className="r" style={{ gridTemplateColumns: grid }}>
          <span className="bd" style={{ justifySelf: 'start' }}>{r.brand ?? r.model ?? 'All'}</span>
          {COLS.map(([k]) => <span key={k} className="m" style={{ color: BAD[k] && r[k] ? 'var(--red)' : undefined }}>{shown(r[k])}</span>)}
        </div>
      ))}
    </div>
  );
}

/** The daily AI quality audit over every chat: pass criteria, by brand and model, open exceptions, accepted values to check. */
export default function Quality() {
  const { say } = useApp();
  const [d, setD] = useState(null);
  const [busy, setBusy] = useState(false);
  const [moved, setMoved] = useState(() => new Set());
  const load = useCallback(() => api.qa().then(setD).catch((e) => say(e.message)), [say]);
  useEffect(() => { load(); }, [load]);
  const run = () => { setBusy(true); setMoved(new Set()); api.runQa().then(load).catch((e) => say(e.message)).finally(() => setBusy(false)); };
  // a person's click: the value goes to the field the chat named (only while the old field still holds it and the new one is empty)
  const move = (r, key) => {
    setBusy(true);
    api.moveQa({ lead_id: r.lead_id, item_id: r.item_id, from: r.field, to: r.move_to.key, value: r.value })
      .then(() => { setMoved((m) => new Set(m).add(key)); say(`Moved to ${r.move_to.label}`); })
      .catch((e) => say(e.message)).finally(() => setBusy(false));
  };
  if (!d) return <div className="ph mut">Loading…</div>;
  const x = d.latest;
  // wrong-field values saved by the automatic pass first, then other wrong fields, then the rest
  const review = (x?.review ?? []).map((r, i) => ({ ...r, key: i })).filter((r) => !moved.has(r.key))
    .sort((a, b) => (b.auto && b.move_to ? 2 : b.move_to ? 1 : 0) - (a.auto && a.move_to ? 2 : a.move_to ? 1 : 0));
  return (
    <div style={{ overflow: 'auto', padding: '24px 28px 40px', display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 16 }}>
        <div style={{ flexGrow: 1 }}><h1 className="ttl">AI quality</h1><span style={{ color: 'var(--ink2)' }}>{x ? `Every chat, audited ${ago(x.created_at)} · runs daily` : 'No audit yet: it runs daily, or run it now'}</span></div>
        <button type="button" className="btn" disabled={busy} onClick={run}>{busy ? 'Auditing…' : 'Run now'}</button>
      </div>
      {x && (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {PASS.map(([k, l]) => <span key={k} className={`chip ${x.pass?.[k] ? 'grn' : 'red'}`}>{x.pass?.[k] ? '✓' : '✗'} {l}</span>)}
          </div>
          <Table name="Total" rows={[x.totals]} />
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}><div className="lbl">By brand</div><Table name="Brand" rows={x.by_brand} /></section>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}><div className="lbl">By model (of the latest read)</div><Table name="Model" rows={x.by_model} /></section>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="lbl">Open exceptions</div>
            <span className="mut">By code: {Object.entries(x.totals.exceptions_by_code ?? {}).map(([k, n]) => `${k} ${n}`).join(' · ') || 'none'}</span>
            <span className="mut">By field: {Object.entries(x.totals.exceptions_by_field ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => `${k} ${n}`).join(' · ') || 'none'}</span>
          </section>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="lbl">Accepted values to check · {review.length} (Stitch never changes them: fix on the lead, or Move a value to the field the chat named)</div>
            {review.length > 0 && (
              <div className="tbl">
                <div className="r h" style={{ gridTemplateColumns: '90px 90px 130px 110px 1.4fr 1.6fr 70px 150px' }}><span>Lead</span><span>Brand</span><span>Field</span><span>Value</span><span>Evidence</span><span>Why</span><span>By</span><span /></div>
                {review.map((r) => (
                  <div key={r.key} className="r" style={{ gridTemplateColumns: '90px 90px 130px 110px 1.4fr 1.6fr 70px 150px' }}>
                    <Link to={`/leads/${r.lead_id}`} className="m" style={{ fontSize: 12 }}>{r.lead_no ?? 'lead'}</Link><span>{r.brand}</span><span>{r.label ?? r.field}</span>
                    <span className="m">{valueOf(r)}</span><Link to={`/chats/${r.conversation_id}`} style={{ fontSize: 12 }}>{r.evidence ?? '—'}</Link>
                    <span style={{ fontSize: 12, color: 'var(--amb)' }}>{r.why.join('; ')}</span><span className={r.auto ? 'chip red' : 'mut'} style={{ justifySelf: 'start' }}>{r.auto ? 'auto' : 'person'}</span>
                    {r.move_to ? <button type="button" className="btn sm" disabled={busy} onClick={() => move(r, r.key)}>Move to {r.move_to.label}</button> : <span />}
                  </div>
                ))}
              </div>
            )}
          </section>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="lbl">History</div>
            <div className="tbl">
              <div className="r h" style={{ gridTemplateColumns: '1.4fr repeat(6, 1fr)' }}><span>Day</span><span>Chats</span><span>Stale</span><span>Dropped</span><span>Open exceptions</span><span>Measure recall %</span><span>Deadline recall %</span></div>
              {d.history.map((h) => (
                <div key={h.created_at} className="r" style={{ gridTemplateColumns: '1.4fr repeat(6, 1fr)' }}>
                  <span>{fullDate(h.created_at)}</span>{['chats', 'stale', 'silent_drops', 'exceptions_open', 'measurement_recall', 'deadline_recall'].map((k) => <span key={k} className="m">{shown(h.totals?.[k])}</span>)}
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
