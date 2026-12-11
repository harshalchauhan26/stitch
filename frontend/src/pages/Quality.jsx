import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/index.js';
import { GlassPanel } from '../components/ui.jsx';
import { useApp } from '../context/AppContext.jsx';
import { ago, fullDate } from '../lib/format.js';
import Icon from '../lib/Icon.jsx';

// the audit's pass flags, in plain words
const PASS = [
  ['stale', 'Every chat read within 4 hours'], ['silent_drops', 'Nothing dropped without a trace'], ['exceptions_visible', 'Nothing hidden from the review list'],
  ['flags_filled', 'Every detail shows where it came from'], ['no_auto_money_or_derived', 'No price or worked-out number added automatically'],
  ['no_auto_wrong_field', 'Nothing added to the wrong field automatically'],
  ['measurement_recall', 'Measurements caught ≥ 90%'], ['deadline_recall', 'Dates caught ≥ 95%'],
];
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');
const ofN = (a, b, judge) => (!b ? '—' : `${a} of ${b}${judge && b < 10 ? ' (too few to judge)' : ''}`);
const day = (t) => new Date(t).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

// ---- the raw tables, kept for "Details for developers" ----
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

function Tile({ label, value, sub, warn, onClick }) {
  const T = onClick ? 'button' : 'div';
  return (
    <T type={onClick ? 'button' : undefined} className={`gp tile q-tile${warn ? ' warn' : ''}`} onClick={onClick}>
      <span className="mut">{label}</span><span className="tile-n">{value}</span><span className="q-sub">{sub}</span>
    </T>
  );
}

/** The daily chat reading audit (admin only): tiles, the pass checks, by brand, wrong fields to move; raw tables under "Details for developers". */
export default function Quality() {
  const { say } = useApp();
  const [d, setD] = useState(null);
  const [busy, setBusy] = useState(false);
  const [moved, setMoved] = useState(() => new Set());
  const [kind, setKind] = useState(null);
  // long lists under "Details for developers" show 10 rows until "Show all"
  const [whole, setWhole] = useState(() => new Set());
  const cap = (key, list) => (whole.has(key) ? list : list.slice(0, 10));
  const more = (key, list) => (list.length > 10 && !whole.has(key)
    ? <button type="button" className="btn sm gh q-more" onClick={() => setWhole((s) => new Set(s).add(key))}>Show all {list.length}</button> : null);
  const dev = useRef(null);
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
  // each through the same checked Move; a row leaves the list once its move went through
  const moveAll = async (rows) => {
    setBusy(true);
    let n = 0;
    for (const r of rows) {
      try { await api.moveQa({ lead_id: r.lead_id, item_id: r.item_id, from: r.field, to: r.move_to.key, value: r.value }); n++; setMoved((m) => new Set(m).add(r.key)); }
      catch (e) { say(`${r.lead_no ?? 'lead'} ${r.label ?? r.field}: ${e.message}`); }
    }
    setBusy(false); say(rows.length === 1 && n === 1 ? `Moved to ${rows[0].move_to.label}` : `Moved ${n} of ${rows.length}`);
  };
  const keep = (r) => act(r, () => api.keepQa({ run_id: r.run_id, suggestion_id: r.suggestion_id, new_run_id: r.now?.run_id, new_suggestion_id: r.now?.suggestion_id }), 'Kept');
  const [added, setAdded] = useState(() => new Set());
  const addWord = (w) => {
    setBusy(true);
    api.addQaWord(w.field, w.word).then(() => { setAdded((a) => new Set(a).add(`${w.field}|${w.word}`)); say(`"${w.word}" is now a word for ${w.label}`); })
      .catch((e) => say(e.message)).finally(() => setBusy(false));
  };
  const openReview = () => { if (dev.current) { dev.current.open = true; document.getElementById('q-review')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } };

  if (!d) return <div className="ph mut">Loading…</div>;
  const x = d.latest;
  const t = x?.totals ?? {};
  // wrong-field values saved by the automatic pass first, then other wrong fields, then the rest
  const rank = (r) => (r.auto && r.move_to ? 2 : r.move_to ? 1 : 0);
  const all = (x?.review ?? []).map((r, i) => ({ ...r, key: i, kinds: r.kinds ?? [] })).filter((r) => !moved.has(r.key));
  const review = all.filter((r) => !kind || r.kinds.includes(kind)).sort((a, b) => rank(b) - rank(a));
  const counts = Object.fromEntries(Object.keys(KINDS).map((k) => [k, all.filter((r) => r.kinds.includes(k)).length]));
  const wrong = all.filter((r) => r.kinds.includes('wrong_field'));
  const autoWrong = wrong.filter((r) => r.auto).length;
  const days = [...new Set(wrong.filter((r) => r.accepted_at).map((r) => day(r.accepted_at)))];
  const wrongSub = !wrong.length ? 'nothing to fix'
    : `${autoWrong === 0 ? 'all added by hand' : autoWrong === wrong.length ? 'all added automatically' : `${autoWrong} added automatically`}${days.length === 1 ? ` on ${days[0]}` : ''}`;
  // the same value, on the same field, with the same chat words, across leads: one row, one Move for all of them
  const groups = [];
  for (const r of all.filter((r) => r.move_to)) {
    const k = `${r.field}|${valueOf(r)}|${r.move_to.key}|${r.evidence ?? ''}`;
    const g = groups.find((g) => g.k === k);
    if (g) g.rows.push(r); else groups.push({ k, rows: [r] });
  }
  const toReview = (brand) => all.filter((r) => r.brand === brand).length;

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
    <div className="qa-page">
      <header className="phd gp phd-panel">
        <div className="phd-t">
          <h1 className="ttl">Chat reading quality</h1>
          <p className="mut">Admin only · {x ? `checked ${ago(x.created_at)} · ${t.chats} chats` : 'not checked yet: it runs daily, or check now'}</p>
        </div>
        <div className="phd-tools"><button type="button" className="btn pri" disabled={busy} onClick={run}>{busy ? 'Checking…' : 'Check now'}</button></div>
      </header>
      {x && (
        <>
          <div className="tiles">
            <Tile label="Measurements caught" value={pct(t.measurement_found_read, t.measurement_mentions_read)} warn={!x.pass?.measurement_recall}
              sub={`${ofN(t.measurement_found_read, t.measurement_mentions_read)} · target 90%`} />
            <Tile label="Dates caught" value={pct(t.deadline_found_read, t.deadline_chats_read)} warn={!x.pass?.deadline_recall}
              sub={`${ofN(t.deadline_found_read, t.deadline_chats_read)} · target 95%`} />
            <Tile label="Saved to the wrong field" value={wrong.length} warn={!x.pass?.no_auto_wrong_field} sub={wrongSub} />
            <Tile label="Waiting for review" value={all.length} onClick={all.length ? openReview : undefined}
              sub={counts.staff_text ? `${counts.staff_text} from the team's own messages` : 'none from the team\'s own messages'} />
          </div>
          <div className="q-grid">
            <GlassPanel className="q-card">
              <h2>Checks</h2>
              {PASS.map(([k, l]) => (
                <div key={k} className={`q-check${x.pass?.[k] ? '' : ' bad'}`}>
                  <span className="q-tick" aria-label={x.pass?.[k] ? 'passing' : 'failing'}>{x.pass?.[k] ? <Icon name="check" small /> : '!'}</span>{l}
                </div>
              ))}
            </GlassPanel>
            <GlassPanel className="q-card">
              <h2>By brand</h2>
              <div className="ltbl q-tbl">
                <table>
                  <thead><tr><th>Brand</th><th>Chats</th><th>Measurements caught</th><th>Dates caught</th><th>To review</th></tr></thead>
                  <tbody>
                    {x.by_brand.map((b) => (
                      <tr key={b.brand_id ?? b.brand}>
                        <td><b>{b.brand}</b></td><td>{b.chats}</td>
                        <td>{ofN(b.measurement_found_read, b.measurement_mentions_read, true)}</td>
                        <td>{ofN(b.deadline_found_read, b.deadline_chats_read, true)}</td>
                        <td>{toReview(b.brand)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <h2 className="q-h2">Fix these on the lead</h2>
              {!groups.length && <p className="mut q-none">Nothing saved to the wrong field.</p>}
              {groups.map((g) => {
                const r = g.rows[0], leads = new Set(g.rows.map((r) => String(r.lead_id))).size;
                return (
                  <div key={g.k} className="q-fix">
                    <span className="q-fix-t">{r.label ?? r.field} {valueOf(r)} → {r.move_to.label}</span>
                    <span className="mut q-fix-e">{r.evidence ? `“${r.evidence}”` : ''}{leads > 1 ? ` · ${leads} leads` : ''}</span>
                    <button type="button" className="btn sm" disabled={busy} onClick={() => moveAll(g.rows)}>Move</button>
                  </div>
                );
              })}
            </GlassPanel>
          </div>

          <details ref={dev} className="gp q-dev">
            <summary>Details for developers</summary>
            <div className="q-dev-body">
              <span className="mut" style={{ fontSize: 12 }}>
                Recall counts chats with a stored read (the target). Read, no lead = the sweep read it and found nothing to start a lead with
                {t.measurement_mentions_no_lead || t.deadline_chats_no_lead ? ` (they hold ${t.measurement_mentions_no_lead} measurement(s) and ${t.deadline_chats_no_lead} deadline(s) the customer wrote)` : ''}.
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
              <Table name="Total" rows={[t]} />
              <section className="q-sec"><div className="lbl">By brand</div><Table name="Brand" rows={x.by_brand} /></section>
              <section className="q-sec"><div className="lbl">By model (of the latest read)</div><Table name="Model" rows={x.by_model} /></section>
              <section className="q-sec">
                <div className="lbl">Open exceptions</div>
                <span className="mut">By code: {Object.entries(t.exceptions_by_code ?? {}).map(([k, n]) => `${k} ${n}`).join(' · ') || 'none'}</span>
                <span className="mut">By field: {Object.entries(t.exceptions_by_field ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => `${k} ${n}`).join(' · ') || 'none'}</span>
                {(x.unmapped_top ?? []).length > 0 && (
                  <details>
                    <summary className="mut" style={{ cursor: 'pointer' }}>Most frequent unmapped phrases ({x.unmapped_top.length}): add a field or an AI word in Settings for the frequent ones</summary>
                    <div className="tbl" style={{ marginTop: 6 }}>
                      {cap('unmapped', x.unmapped_top).map((u) => <div key={u.label} className="r" style={{ gridTemplateColumns: '50px 1fr 2fr' }}><span className="m">{u.n}</span><span>{u.label}</span><span className="mut" style={{ fontSize: 12 }}>{u.example}</span></div>)}
                    </div>
                    {more('unmapped', x.unmapped_top)}
                  </details>
                )}
              </section>
              {(x.learned_words ?? []).some((w) => !added.has(`${w.field}|${w.word}`)) && (
                <section className="q-sec">
                  <div className="lbl">Words learned from your corrections · add one and the AI uses it for every chat</div>
                  <div className="tbl">
                    {cap('words', x.learned_words.filter((w) => !added.has(`${w.field}|${w.word}`))).map((w) => (
                      <div key={`${w.field}|${w.word}`} className="r" style={{ gridTemplateColumns: '1fr 1fr 60px 2fr 120px' }}>
                        <span className="bd" style={{ justifySelf: 'start' }}>"{w.word}"</span><span>→ {w.label}</span><span className="m">{w.n}×</span>
                        <span className="mut" style={{ fontSize: 12 }}>{w.example}</span>
                        <button type="button" className="btn sm" disabled={busy} onClick={() => addWord(w)}>Add word</button>
                      </div>
                    ))}
                  </div>
                  {more('words', x.learned_words.filter((w) => !added.has(`${w.field}|${w.word}`)))}
                </section>
              )}
              <section className="q-sec" id="q-review">
                <div className="lbl">Accepted values to check · {all.length} (Stitch never changes a person's value: Move it, Clear it, take the newest read's value, or Keep it)</div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button type="button" className={`chip ${!kind ? 'blu' : ''}`} aria-pressed={!kind} aria-label={`Show all ${all.length} values to check`} onClick={() => setKind(null)}>All {all.length}</button>
                  {Object.entries(KINDS).filter(([k]) => counts[k]).map(([k, l]) => <button key={k} type="button" className={`chip ${kind === k ? 'blu' : ''}`} aria-pressed={kind === k} aria-label={`Show only ${l.toLowerCase()}: ${counts[k]}`} onClick={() => setKind(k)}>{l} {counts[k]}</button>)}
                </div>
                {review.length > 0 && (
                  <div className="tbl" style={{ overflowX: 'auto' }}>
                    <div className="r h" style={{ gridTemplateColumns: RG }}><span>Lead</span><span>Brand</span><span>Field</span><span>Value</span><span>Evidence</span><span>Why</span><span>Newest read</span><span>Accepted</span><span /></div>
                    {cap('review', review).map((r) => (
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
                {more('review', review)}
              </section>
              <section className="q-sec">
                <div className="lbl">History</div>
                <div className="tbl">
                  <div className="r h" style={{ gridTemplateColumns: '1.4fr repeat(6, 1fr)' }}><span>Day</span><span>Chats</span><span>Stale</span><span>Dropped</span><span>Open exceptions</span><span>Measure recall %</span><span>Deadline recall %</span></div>
                  {cap('history', d.history).map((h) => (
                    <div key={h.created_at} className="r" style={{ gridTemplateColumns: '1.4fr repeat(6, 1fr)' }}>
                      <span>{fullDate(h.created_at)}</span>{['chats', 'stale', 'silent_drops', 'exceptions_open', 'measurement_recall', 'deadline_recall'].map((k) => <span key={k} className="m">{shown(h.totals?.[k])}</span>)}
                    </div>
                  ))}
                </div>
                {more('history', d.history)}
              </section>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
