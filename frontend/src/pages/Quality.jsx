import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { ago, fullDate } from '../lib/format.js';

const PASS = [
  ['stale', 'Stale chats = 0'], ['silent_drops', 'Silent drops = 0 (and every read measured)'], ['exceptions_visible', 'Every exception in the queue'],
  ['flags_filled', 'Quote / derived flags filled'], ['no_auto_money_or_derived', 'No money or worked-out value auto-saved'],
  ['no_auto_wrong_field', 'No value auto-saved on the wrong field'],
  ['measurement_recall', 'Measurement recall ≥ 90% (read chats)'], ['deadline_recall', 'Deadline recall ≥ 95% (read chats)'],
];
// a share is shown with its n; under 20 only the counts (too few to judge)
const share = (a, b) => (!b ? '—' : b < 20 ? `${a}/${b}` : `${Math.round((a / b) * 1000) / 10}% (${a}/${b})`);
const COLS = [
  ['Chats', (r) => r.chats],
  ['Read', (r) => share(r.read, r.chats)],
  ['Read, no lead', (r) => r.read_no_lead],
  ['Never read', (r) => r.never_read, (r) => r.never_read],
  ['Stale', (r) => r.stale, (r) => r.stale],
  ['Cut off', (r) => r.truncated, (r) => r.truncated],
  ['Dropped', (r) => `${r.silent_drops}${r.drops_unmeasured || r.drops_unmeasured_closed ? ` · ${r.drops_unmeasured + r.drops_unmeasured_closed} unmeasured` : ''}`, (r) => r.silent_drops || r.drops_unmeasured],
  ['Open exceptions', (r) => r.exceptions_open],
  ['Quote', (r) => share(r.quotes, r.suggestions)],
  ['Worked out', (r) => share(r.derived, r.suggestions)],
  ['Wrong field', (r) => `${r.wrong_field}${r.wrong_field ? ` (${r.wrong_field_auto} auto · ${r.wrong_field_person} person · ${r.wrong_field_pending} pending)` : ''}`, (r) => r.wrong_field_auto],
  ['Measure recall', (r) => share(r.measurement_found_read, r.measurement_mentions_read)],
  ['Deadline recall', (r) => share(r.deadline_found_read, r.deadline_chats_read)],
  ['Auto-save ready', (r) => r.auto_candidates],
];
const KINDS = { wrong_field: 'Wrong field', derived: 'Worked out', staff_text: 'Staff text', ai_summary: 'AI summary', other_line: 'Another line', reference_number: 'Tracking number', visit_location: 'Visit city' };
// what the newest read of the chat says about the accepted value
const NOW = { confirmed: ['grn', 'Same value'], changed: ['amb', 'New value'], flagged: ['red', 'Flagged'], not_found: ['red', 'Not in the chat'], not_reread: ['', 'Not re-read yet'] };
const valueOf = (r) => (r.type === 'currency' ? `₹${(Number(r.value) / 100).toLocaleString('en-IN')}` : typeof r.value === 'object' ? JSON.stringify(r.value) : String(r.value));
const shown = (v) => (v === null || v === undefined ? '—' : v);

function Table({ rows, name }) {
  const grid = `1.2fr repeat(${COLS.length}, minmax(70px, 1fr))`;
  return (
    <div className="tbl" style={{ overflowX: 'auto' }}>
      <div className="r h" style={{ gridTemplateColumns: grid }}><span>{name}</span>{COLS.map(([l]) => <span key={l}>{l}</span>)}</div>
      {rows.map((r) => (
        <div key={r.brand_id ?? r.model ?? 'all'} className="r" style={{ gridTemplateColumns: grid }}>
          <span className="bd" style={{ justifySelf: 'start' }}>{r.brand ?? r.model ?? 'All'}</span>
          {COLS.map(([l, get, bad]) => <span key={l} className="m" style={{ fontSize: 12, color: bad?.(r) ? 'var(--red)' : undefined }}>{get(r)}</span>)}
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
  const [kind, setKind] = useState(null);
  const load = useCallback(() => api.qa().then(setD).catch((e) => say(e.message)), [say]);
  useEffect(() => { load(); }, [load]);
  const run = () => { setBusy(true); setMoved(new Set()); api.runQa().then(load).catch((e) => say(e.message)).finally(() => setBusy(false)); };
  // a person's click; the row leaves the list. Move: to the field the chat named; Clear: off the lead; Use new: the newest
  // read's value; Keep: checked, stays as it is (only while the field still holds the value: the server checks)
  const act = (r, call, done) => {
    setBusy(true);
    call()
      .then(() => { setMoved((m) => new Set(m).add(r.key)); say(done); })
      .catch((e) => say(e.message)).finally(() => setBusy(false));
  };
  const move = (r) => act(r, () => api.moveQa({ lead_id: r.lead_id, item_id: r.item_id, from: r.field, to: r.move_to.key, value: r.value }), `Moved to ${r.move_to.label}`);
  const clear = (r) => act(r, () => api.moveQa({ lead_id: r.lead_id, item_id: r.item_id, from: r.field, value: r.value }), `${r.label ?? r.field} cleared`);
  const useNew = (r) => act(r, () => api.acceptExtraction(r.now.run_id, [r.now.suggestion_id]), `${r.label ?? r.field} set to the new value`);
  // one click for every person-accepted value on a field the chat does not name (each through the same checked Move)
  const moveAll = async (rows) => {
    setBusy(true);
    let n = 0;
    for (const r of rows) {
      try { await api.moveQa({ lead_id: r.lead_id, item_id: r.item_id, from: r.field, to: r.move_to.key, value: r.value }); n++; setMoved((m) => new Set(m).add(r.key)); }
      catch (e) { say(`${r.lead_no ?? 'lead'} ${r.label ?? r.field}: ${e.message}`); }
    }
    setBusy(false); say(`Moved ${n} of ${rows.length}`);
  };
  const keep = (r) => act(r, () => api.keepQa({ run_id: r.run_id, suggestion_id: r.suggestion_id, new_run_id: r.now?.run_id, new_suggestion_id: r.now?.suggestion_id }), 'Kept');
  const [added, setAdded] = useState(() => new Set());
  const addWord = (w) => {
    setBusy(true);
    api.addQaWord(w.field, w.word).then(() => { setAdded((a) => new Set(a).add(`${w.field}|${w.word}`)); say(`"${w.word}" is now a word for ${w.label}`); })
      .catch((e) => say(e.message)).finally(() => setBusy(false));
  };
  if (!d) return <div className="ph mut">Loading…</div>;
  const x = d.latest;
  // wrong-field values saved by the automatic pass first, then other wrong fields, then the rest
  const rank = (r) => (r.auto && r.move_to ? 2 : r.move_to ? 1 : 0);
  const all = (x?.review ?? []).map((r, i) => ({ ...r, key: i, kinds: r.kinds ?? [] })).filter((r) => !moved.has(r.key));
  const review = all.filter((r) => !kind || r.kinds.includes(kind)).sort((a, b) => rank(b) - rank(a));
  const counts = Object.fromEntries(Object.keys(KINDS).map((k) => [k, all.filter((r) => r.kinds.includes(k)).length]));
  const RG = '80px 90px 110px 90px 1.2fr 1.3fr 1.1fr 110px 150px';
  const bf = d.backfill;
  const bfDone = bf ? bf.read + bf.skipped + bf.failed : 0;
  const bfStatus = !bf ? null
    : bf.phase === 'off' ? `off (${bf.stopped})`
      : bf.sweep && !bf.running ? 'waiting: the unread chats are read first'
        : bf.phase === 'finding' ? `finding the chats to read again (${bf.checked} checked)`
          : bf.phase === 'reading' ? `reading, ${bfDone} of ${bf.candidates} done (${bf.read} read, ${bf.skipped} skipped: no open lead, ${bf.failed} failed)`
            : bf.phase === 'done' ? `last pass ${ago(bf.finished_at)}: ${bf.read} read, ${bf.skipped} skipped (no open lead), ${bf.failed} failed${bf.stopped ? ` · stopped: ${bf.stopped}, resumes on its own` : ''}`
              : 'starts a minute after a deploy';
  const reasons = Object.entries(bf?.reasons ?? {}).map(([k, n]) => `${k} ${n}`).join(', ');
  const fixedRows = (x?.auto_fixed ?? []).filter((f) => f.moved), unfixedRows = (x?.auto_fixed ?? []).filter((f) => !f.moved);
  const fixed = fixedRows.length, unfixed = unfixedRows.length;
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
          <span className="mut" style={{ fontSize: 12 }}>
            Recall counts chats with a stored read (the target). Read, no lead = the sweep read it and found nothing to start a lead with
            {x.totals.measurement_mentions_no_lead || x.totals.deadline_chats_no_lead ? ` (they hold ${x.totals.measurement_mentions_no_lead} measurement(s) and ${x.totals.deadline_chats_no_lead} deadline(s) the customer wrote)` : ''}.
            A share under 20 shows counts only.
          </span>
          {bfStatus && <span className="mut" style={{ fontSize: 12 }}>Re-read of old chats{bf.round ? ` (${bf.round})` : ''}: {bfStatus}{reasons ? ` · ${reasons}` : ''}</span>}
          {fixed + unfixed > 0 && (
            <span className="mut" style={{ fontSize: 12 }}>
              Fixed after this audit (values the automatic pass saved wrongly): {fixedRows.filter((f) => f.action === 'moved').length} moved to the field the chat named,
              {' '}{fixedRows.filter((f) => f.action === 'cleared').length} cleared (the brand's own text, a visit city, or a field the brand does not use: kept in the lead's queue)
              {unfixed ? `; left for you: ${unfixedRows.map((f) => `${f.lead_no ?? 'lead'} ${f.field} (${f.why})`).join('; ')}` : ''}.
            </span>
          )}
          <Table name="Total" rows={[x.totals]} />
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}><div className="lbl">By brand</div><Table name="Brand" rows={x.by_brand} /></section>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}><div className="lbl">By model (of the latest read)</div><Table name="Model" rows={x.by_model} /></section>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="lbl">Open exceptions</div>
            <span className="mut">By code: {Object.entries(x.totals.exceptions_by_code ?? {}).map(([k, n]) => `${k} ${n}`).join(' · ') || 'none'}</span>
            <span className="mut">By field: {Object.entries(x.totals.exceptions_by_field ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => `${k} ${n}`).join(' · ') || 'none'}</span>
            {(x.unmapped_top ?? []).length > 0 && (
              <details>
                <summary className="mut" style={{ cursor: 'pointer' }}>Most frequent unmapped phrases ({x.unmapped_top.length}): add a field or an AI word in Settings for the frequent ones</summary>
                <div className="tbl" style={{ marginTop: 6 }}>
                  {x.unmapped_top.map((u) => <div key={u.label} className="r" style={{ gridTemplateColumns: '50px 1fr 2fr' }}><span className="m">{u.n}</span><span>{u.label}</span><span className="mut" style={{ fontSize: 12 }}>{u.example}</span></div>)}
                </div>
              </details>
            )}
          </section>
          {(x.learned_words ?? []).some((w) => !added.has(`${w.field}|${w.word}`)) && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="lbl">Words learned from your corrections · add one and the AI uses it for every chat</div>
              <div className="tbl">
                {x.learned_words.filter((w) => !added.has(`${w.field}|${w.word}`)).map((w) => (
                  <div key={`${w.field}|${w.word}`} className="r" style={{ gridTemplateColumns: '1fr 1fr 60px 2fr 120px' }}>
                    <span className="bd" style={{ justifySelf: 'start' }}>"{w.word}"</span><span>→ {w.label}</span><span className="m">{w.n}×</span>
                    <span className="mut" style={{ fontSize: 12 }}>{w.example}</span>
                    <button type="button" className="btn sm" disabled={busy} onClick={() => addWord(w)}>Add word</button>
                  </div>
                ))}
              </div>
            </section>
          )}
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="lbl">Accepted values to check · {all.length} (Stitch never changes a person's value: Move it, Clear it, take the newest read's value, or Keep it)</div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button type="button" className={`chip ${!kind ? 'blu' : ''}`} onClick={() => setKind(null)}>All {all.length}</button>
              {Object.entries(KINDS).filter(([k]) => counts[k]).map(([k, l]) => <button key={k} type="button" className={`chip ${kind === k ? 'blu' : ''}`} onClick={() => setKind(k)}>{l} {counts[k]}</button>)}
            </div>
            {all.some((r) => r.move_to && !r.auto) && (
              <button type="button" className="btn sm" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => moveAll(all.filter((r) => r.move_to && !r.auto))}>
                Move all {all.filter((r) => r.move_to && !r.auto).length} to the field the chat names
              </button>
            )}
            {review.length > 0 && (
              <div className="tbl">
                <div className="r h" style={{ gridTemplateColumns: RG }}><span>Lead</span><span>Brand</span><span>Field</span><span>Value</span><span>Evidence</span><span>Why</span><span>Newest read</span><span>Accepted</span><span /></div>
                {review.map((r) => (
                  <div key={r.key} className="r" style={{ gridTemplateColumns: RG }}>
                    <Link to={`/leads/${r.lead_id}`} className="m" style={{ fontSize: 12 }}>{r.lead_no ?? 'lead'}</Link><span>{r.brand}</span><span>{r.label ?? r.field}</span>
                    <span className="m">{valueOf(r)}</span><Link to={`/chats/${r.conversation_id}`} style={{ fontSize: 12 }}>{r.evidence ?? '—'}</Link>
                    <span style={{ fontSize: 12, color: 'var(--amb)' }}>{r.why.join('; ')}</span>
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 12 }}>
                      <span className={`chip ${NOW[r.now?.state]?.[0] ?? ''}`} style={{ alignSelf: 'flex-start' }}>{NOW[r.now?.state]?.[1] ?? '—'}</span>
                      {r.now?.state === 'changed' && <span className="m">{valueOf({ type: r.type, value: r.now.value })}</span>}
                      {r.now?.state === 'flagged' && <span className="mut">{r.now.reason}</span>}
                    </span>
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}><span className={r.auto ? 'chip red' : 'chip'} style={{ alignSelf: 'flex-start' }}>{r.auto ? 'auto' : 'person'}</span><span className="mut" style={{ fontSize: 11 }}>{r.accepted_at ? fullDate(r.accepted_at) : ''}</span></span>
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {r.move_to && <button type="button" className="btn sm" disabled={busy} onClick={() => move(r)}>Move to {r.move_to.label}</button>}
                      {r.now?.state === 'changed' && <button type="button" className="btn sm" disabled={busy} onClick={() => useNew(r)}>Use new value</button>}
                      {!r.move_to && r.run_id && ['flagged', 'not_found'].includes(r.now?.state) && <button type="button" className="btn sm" disabled={busy} onClick={() => clear(r)}>Clear value</button>}
                      {r.run_id && <button type="button" className="btn sm" disabled={busy} onClick={() => keep(r)}>Keep</button>}
                    </span>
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
