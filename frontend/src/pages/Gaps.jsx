import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import { BrandSwitch } from '../components/PageHeader.jsx';
import { Avatar, GlassPanel } from '../components/ui.jsx';
import api from '../api/http.js';
import { useApp } from '../context/AppContext.jsx';
import { dueText, phone } from '../lib/format.js';
import { BRAND_SIDE, openWhatsApp, who } from '../lib/inbox.js';
import { useEvery } from '../lib/useEvery.js';

const TABS = [['soon', 'Due soonest'], ['blocking', 'Blocking the next stage'], ['all', 'All']];
const SOON_DAYS = 14;
// what matters now: anything blocking the next move, and what the customer can answer for the lead's current stage
// (earlier stages' leftovers and the team's own fields live on the lead page, not here)
const matters = (g) => g.level === 'blocking' || (g.stage === g.record_stage && !BRAND_SIDE.includes(g.field));
const byDate = (a, b) => (a.days ?? 1e9) - (b.days ?? 1e9) || a.no.localeCompare(b.no);

// the pills: one per field (a size on two products is one "Size"), three or more measurements as one "Measurements"
function pills(gaps) {
  const m = gaps.filter((g) => g.measure);
  const rest = [...new Set(gaps.filter((g) => !g.measure || m.length < 3).map((g) => g.label))];
  return m.length >= 3 ? [...rest, 'Measurements'] : rest;
}
// one message for everything the customer can answer (the brand's own fields are left out)
function askAll(l, gaps) {
  const ask = gaps.filter((g) => !BRAND_SIDE.includes(g.field));
  if (!ask.length) return null;
  const m = [...new Set(ask.filter((g) => g.measure).map((g) => g.label.toLowerCase()))];
  const parts = [...new Set(ask.filter((g) => !g.measure).map((g) => g.label.toLowerCase())), ...(m.length ? [`your measurements (${m.join(', ')})`] : [])];
  const first = l.client.name?.split(' ')[0];
  return `Hi${first ? ` ${first}` : ''}! To take your order forward, could you share: ${parts.join(', ')}?`;
}

/** Follow-ups: what is still missing on each open lead, one row per lead, so the customer is asked once. */
export default function Gaps() {
  const nav = useNavigate();
  const { brand, say } = useApp();
  const [gaps, setGaps] = useState(null);
  const [tab, setTab] = useState('soon');
  const [draft, setDraft] = useState(null);       // { id, text }: the message being edited for one lead

  const load = useCallback(() => api.gaps({ brand: brand === 'ALL' ? undefined : brand }).then(setGaps).catch((e) => say(e.message)), [brand, say]);
  useEffect(() => { setGaps(null); load(); }, [load]);
  useEvery(() => { if (!draft) load(); });

  // one entry per lead, in the API's order (blocking first, then nearest event)
  const leads = useMemo(() => {
    const m = new Map();
    for (const g of (gaps ?? []).filter(matters)) {
      if (!m.has(g.record_id)) m.set(g.record_id, { id: g.record_id, no: g.record_no, brand: g.brand_name ?? g.brand, client: g.client ?? { name: g.client_name }, neededBy: g.needed_by, days: g.days_to_needed, gaps: [] });
      m.get(g.record_id).gaps.push(g);
    }
    return [...m.values()];
  }, [gaps]);
  const rows = tab === 'blocking'
    ? leads.map((l) => ({ ...l, gaps: l.gaps.filter((g) => g.level === 'blocking') })).filter((l) => l.gaps.length).sort(byDate)
    : tab === 'soon' ? [...leads].sort(byDate) : leads;

  return (
    <div className="leads fups">
      <header className="phd gp phd-panel">
        <div className="phd-t">
          <h1 className="ttl">Follow-ups</h1>
          <p className="mut">Details still missing on open leads · grouped so you can ask once</p>
        </div>
        <div className="phd-tools"><BrandSwitch /></div>
      </header>

      <div className="lbar">
        <div className="seg gp" role="tablist" aria-label="Show">
          {TABS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{label}</button>)}
        </div>
      </div>

      {!gaps && <p className="mut">Loading…</p>}
      {gaps && rows.length === 0 && (
        <GlassPanel className="fu-none"><Icon name="check" />{tab === 'blocking' ? 'Nothing is blocking a lead right now.' : 'Nothing missing on open leads.'}</GlassPanel>
      )}
      {rows.map((l) => {
        const w = who(l.client), gate = l.gaps.find((g) => g.level === 'blocking');
        const soon = l.days != null && l.days <= SOON_DAYS;
        const text = askAll(l, l.gaps);
        const editing = draft?.id === l.id;
        return (
          <GlassPanel key={l.id} className="fu-row">
            <div className="fu-main">
              <Avatar name={w.name} label={w.label} size={40} />
              <span className="fu-who">
                <span><b>{w.name}</b><span className="mut"> · {[w.generic && phone(l.client?.phone), l.no, l.brand].filter(Boolean).join(' · ')}</span></span>
                <span className={soon || gate ? 'od-soon' : 'mut'}>
                  {l.neededBy ? `Needed by ${dueText(l.neededBy)}` : 'No date yet'}{gate?.blocks ? ` · blocks moving to ${gate.blocks}` : ''}
                </span>
              </span>
              <span className="fu-pills">{pills(l.gaps).map((p) => <span key={p} className="chip amb">{p}</span>)}</span>
              <span className="fu-btns">
                <button type="button" className="btn" onClick={() => nav(`/leads/${l.id}`)}>Open</button>
                <button type="button" className="btn pri" disabled={!text} title={text ? undefined : 'These are for the team to fill in, not the customer'}
                  onClick={() => setDraft(editing ? null : { id: l.id, text })}>Ask on WhatsApp</button>
              </span>
            </div>
            {editing && (
              <div className="fu-draft">
                <textarea className="inp" rows={3} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} aria-label={`Message to ${w.name}`} autoFocus />
                <span className="fu-draft-b">
                  <button type="button" className="btn pri" disabled={!draft.text.trim() || !l.client.phone} onClick={() => { openWhatsApp(l.client.phone, draft.text); setDraft(null); }}>Open in WhatsApp</button>
                  <button type="button" className="btn gh" onClick={() => setDraft(null)}>Cancel</button>
                </span>
              </div>
            )}
          </GlassPanel>
        );
      })}
    </div>
  );
}
