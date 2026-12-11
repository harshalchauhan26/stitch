import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import Menu from '../components/Menu.jsx';
import { Avatar, Button, FieldRow, GlassPanel, Pill } from '../components/ui.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { ago, label as keyLabel, phone, plural } from '../lib/format.js';
import { BRAND_SIDE, ask, fmt, openWhatsApp, showSugg, status, who } from '../lib/inbox.js';
import { useChatDecide } from '../lib/useChatDecide.js';

// Inbox: chat list | conversation | the lead's order panel. Chat details Stitch picked up wait in the panel until someone
// adds or skips them; every add or skip can be undone for 5 seconds.

// ---------------------------------------------------------------- values and "Ask" templates
const ITEM_TYPE = { unit_price: 'currency', quantity: 'number' };
const CUSTOMER_LEAD = ['country', 'event_date', 'delivery_deadline', 'delivery_address'];
const HIDDEN = ['currency'];
// ---------------------------------------------------------------- the order panel's rows
// rows: { k, label, value, s (pending suggestion), gap }. local = values just added here, shown before the lead reloads.
function buildCards(lead, run, local) {
  const defs = new Map(lead.layout.flatMap((g) => g.fields).map((f) => [`${f.scope}:${f.key}`, f]));
  const key = (scope, field, item) => `${scope}:${field}:${item ?? ''}`;
  const pend = (run?.suggestions ?? []).filter((s) => s.status === 'pending');
  const pendBy = new Map(pend.filter((s) => s.scope !== 'new_item').map((s) => [key(s.scope, s.field, s.item_id), s]));
  const gapBy = new Map(lead.gaps.map((g) => [key(g.scope, g.field, g.item_id), g]));
  const order = new Map(), customer = new Map();
  const put = (into, scope, field, itemId, value, labelText) => {
    const k = key(scope, field, itemId);
    if (into.has(k)) return;
    const d = defs.get(`${scope}:${field}`), s = pendBy.get(k), gap = gapBy.get(k);
    const shown = local.has(k) ? local.get(k) : fmt(d?.type ?? ITEM_TYPE[field], value);
    if (shown == null && !s && !gap && !labelText) return;                     // empty and not needed: not worth a row
    into.set(k, { k, label: labelText ?? d?.label ?? s?.label ?? gap?.label ?? keyLabel(field), value: shown, s, gap, def: d });
  };
  for (const it of lead.items) {
    put(order, 'item', 'product', it.id, `${it.product} × ${it.quantity ?? 1}`, lead.items.length > 1 ? `Product ${lead.items.indexOf(it) + 1}` : 'Product');
    put(order, 'item', 'unit_price', it.id, it.unit_price, 'Price');
    for (const [f, v] of Object.entries(it.fields ?? {})) put(order, 'item', f, it.id, v);
    for (const s of pend) if (s.scope === 'item' && String(s.item_id) === String(it.id)) put(order, 'item', s.field, it.id, null);
    for (const g of lead.gaps) if (g.scope === 'item' && String(g.item_id) === String(it.id)) put(order, 'item', g.field, it.id, null);
  }
  for (const s of pend) if (s.scope === 'new_item') order.set(`new:${s.id}`, { k: `new:${s.id}`, label: `Add ${s.value.product.toLowerCase()}`, value: null, s });
  const lf = lead.fields ?? {};
  const cv = { client_name: lead.client.name, email: lead.client.email, city: lead.client.city, customer_type: lead.client.customer_type };
  for (const [f, v] of Object.entries(lf)) if (!HIDDEN.includes(f)) put(CUSTOMER_LEAD.includes(f) ? customer : order, 'lead', f, null, v);
  for (const [f, v] of Object.entries(cv)) if (f !== 'client_name') put(customer, 'client', f, null, v);
  for (const s of [...pendBy.values()].filter((x) => x.scope !== 'item')) put(s.scope === 'client' || CUSTOMER_LEAD.includes(s.field) ? customer : order, s.scope, s.field, null, s.scope === 'client' ? cv[s.field] : lf[s.field]);
  for (const g of lead.gaps.filter((x) => x.scope !== 'item')) put(g.scope === 'client' || CUSTOMER_LEAD.includes(g.field) ? customer : order, g.scope, g.field, null, null);
  return { order: [...order.values()], customer: [...customer.values()], defs };
}

// ---------------------------------------------------------------- conversation
function Thread({ conv }) {
  let day = null;
  return (
    <>
      {conv.message_count > conv.messages.length && <div className="mc-day">Older messages not shown</div>}
      {conv.messages.map((m) => {
        const d = new Date(m.ts), k = d.toDateString(), out = m.role === 'staff';
        const today = k === new Date().toDateString();
        const sep = k !== day ? (day = k, <div className="mc-day">{today ? 'Today' : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</div>) : null;
        return (
          <Fragment key={m.id}>
            {sep}
            <div className={`mb ${out ? 'out' : 'in'}`}>
              <span style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{m.text || <i className="mut">‹{m.media}›</i>}</span>
              <span className="mb-time">{d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
          </Fragment>
        );
      })}
    </>
  );
}

// ---------------------------------------------------------------- reading a chat that has no lead yet
function ReadChat({ convId, onRead, again }) {
  const { say } = useApp();
  const [leads, setLeads] = useState([]);
  const [users, setUsers] = useState([]);
  const [target, setTarget] = useState('new');
  const [owner, setOwner] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  useEffect(() => {
    api.chatLeads(convId).then((l) => { setLeads(l); setTarget(l[0]?.id ?? 'new'); }).catch(() => {});
    if (!again) api.users().then(setUsers).catch(() => {});
  }, [convId, again]);
  const go = async (confirm = false) => {
    setBusy(true); setErr(null);
    try {
      const r = await api.extract(convId, target === 'new' ? { create_lead: true, owner_id: owner || undefined, confirm_new_purchase: confirm || undefined } : { lead_id: target });
      say(r.lead.created ? `${r.lead.lead_no} started from this chat` : 'Chat read');
      onRead(r);
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  if (again) return <Button variant="ghost" small disabled={busy} onClick={() => go()}>{busy ? 'Reading…' : 'Read this chat again'}</Button>;
  return (
    <GlassPanel inner style={{ padding: 14, display: 'grid', gap: 8 }}>
      <b style={{ fontWeight: 600 }}>Not linked to a lead yet</b>
      <span className="mut" style={{ fontSize: 13 }}>Read this chat to start a lead (or fill one) from it. Nothing is saved until you add it.</span>
      <select className="inp" value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Which lead to fill">
        <option value="new">Start a new lead</option>
        {leads.map((l) => <option key={l.id} value={l.id}>Fill {l.lead_no} · {l.stage}{l.products.length ? ` · ${l.products.join(', ')}` : ''}</option>)}
      </select>
      {target === 'new' && (
        <select className="inp" value={owner} onChange={(e) => setOwner(e.target.value)} aria-label="Owner">
          <option value="">Owner: me</option>{users.filter((u) => u.active !== false).map((u) => <option key={u.id} value={u.id}>Owner: {u.name}</option>)}
        </select>
      )}
      <Button variant="primary" disabled={busy} onClick={() => go()}>{busy ? 'Reading…' : 'Read chat'}</Button>
      {err && <span className="err-t" style={{ fontSize: 12 }}>{err.message}</span>}
      {err?.code === 'open_lead_exists' && (
        <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button small onClick={() => { setTarget(err.lead_id); setErr(null); }}>Fill {err.lead_no} instead</Button>
          <Button small onClick={() => go(true)}>It's a separate purchase</Button>
        </span>
      )}
    </GlassPanel>
  );
}

// ---------------------------------------------------------------- order panel
const LOST_REASONS = ['Price', 'Timeline', 'Chose competitor', 'No response', 'Other'];

function OrderPanel({ conv, lead, run, setRun, reloadLead, onRead, onChanged, onAsk }) {
  const { say } = useApp();
  const [focus, setFocus] = useState(null);                 // the suggestion Y / N act on
  const [stage, setStage] = useState(null);                 // a stage move in flight, shown at once
  const { local, undo, decide: decideRaw, doUndo: undoRaw, reset } = useChatDecide({ run, setRun, reloadLead, onChanged });
  useEffect(() => { reset(); setStage(null); }, [lead?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const cards = useMemo(() => (lead ? buildCards(lead, run, local) : null), [lead, run, local]);
  const pending = (run?.suggestions ?? []).filter((s) => s.status === 'pending');
  // Y / N follow the order the rows are shown in
  const queue = cards ? [...cards.order, ...cards.customer].filter((r) => r.s).map((r) => r.s.id) : [];
  const focused = queue.includes(focus) ? focus : queue[0];
  const msgText = (s) => conv?.messages.find((m) => m.id === s.source_message_id)?.text || s.evidence || '';

  const decide = (action, ids) => { setFocus(queue.filter((x) => !ids.includes(x))[0] ?? null); return decideRaw(action, ids); };
  const doUndo = async () => { const u = await undoRaw(); if (u) setFocus(u.ids[0]); };

  // Y = add the focused detail, N = skip it
  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
      const k = e.key.toLowerCase();
      if ((k === 'y' || k === 'n') && focused) { e.preventDefault(); decide(k === 'y' ? 'accept' : 'dismiss', [focused]); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const move = async (to, extra = {}) => {
    if (!lead || to === lead.stage) return;
    setStage(to);
    try { await api.moveLead(lead.id, { version: lead.version, to, ...extra }); await reloadLead(); onChanged(); say(`Moved to ${to}`); }
    catch (e) {
      if (e.code === 'blocked') say(`Can't move to ${to} yet: ${(e.blockers ?? []).map((b) => b.label).slice(0, 3).join(', ') || e.message}`);
      else if (e.status === 400 && /reason/.test(e.message)) { const reason = window.prompt(`${e.message}\n\nReason:`); if (reason) { await move(to, { ...extra, reason }); return; } }
      else say(e.message);
    } finally { setStage(null); }
  };
  const lose = async (reason) => {
    try { await api.loseLead(lead.id, { version: lead.version, reason }); await reloadLead(); onChanged(); say('Marked lost'); } catch (e) { say(e.message); }
  };
  const reopen = async () => { try { await api.reopenLead(lead.id, { version: lead.version }); await reloadLead(); onChanged(); } catch (e) { say(e.message); } };

  if (!conv) return <GlassPanel className="ib-panel" />;
  if (!lead) return (
    <GlassPanel className="ib-panel">
      <div className="ib-pbody">{conv.lead_ids?.length ? <span className="mut">Loading…</span> : <ReadChat convId={conv.id} onRead={onRead} />}</div>
    </GlassPanel>
  );

  const measures = lead.gaps.filter((g) => cards.defs.get(`${g.scope}:${g.field}`)?.unit).map((g) => g.label.toLowerCase());
  const askFor = (r) => ask(r.gap ?? { field: r.k.split(':')[1], scope: r.k.split(':')[0], label: r.label }, r.def, measures);
  const cur = stage ?? lead.stage;
  const steps = lead.pipeline.filter((p) => p.type !== 'lost');
  const curIdx = steps.findIndex((p) => p.name === cur);
  const open = lead.stage_type === 'open';
  const rowsOf = (rows) => rows.map((r) => (
    <FieldRow key={r.k} label={r.label} picked={!!r.s} empty={!r.s && r.value == null} focused={r.s && r.s.id === focused}
      tip={r.s ? msgText(r.s) : undefined}
      aside={r.s ? (
        <>
          <button type="button" className="ic-btn ok" aria-label={`Add ${r.label}`} title="Add (Y)" onClick={() => decide('accept', [r.s.id])}><Icon name="check" /></button>
          <button type="button" className="ic-btn" aria-label={`Skip ${r.label}`} title="Skip (N)" onClick={() => decide('dismiss', [r.s.id])}><Icon name="x" /></button>
        </>
      ) : r.value == null && r.gap && askFor(r) ? <button type="button" className="ask" onClick={() => onAsk(askFor(r).text)}>Ask</button> : null}>
      {r.s ? <>{showSugg(r.s)}{r.value != null && <span className="was"> was {r.value}</span>}</> : r.value ?? (BRAND_SIDE.includes(r.k.split(':')[1]) ? 'Not set' : 'Not shared yet')}
    </FieldRow>
  ));

  return (
    <GlassPanel className="ib-panel">
      <div className="ib-pbody">
        <div className="ib-ptop">
          <span className="mut" style={{ fontSize: 13 }}>{lead.lead_no} · {lead.brand.name}</span>
          <span style={{ flexGrow: 1 }} />
          {open
            ? <Menu options={LOST_REASONS.map((x) => ({ value: x, label: x }))} value={null} onChange={lose} align="right" className="linkbtn" trigger={<>Mark lost</>} />
            : lead.stage_type === 'lost' && <button type="button" className="linkbtn" onClick={reopen}>Reopen</button>}
        </div>
        <h2 className="ib-title">{lead.items[0]?.product ?? 'New enquiry'}</h2>
        {lead.stage_type === 'lost' && <Pill tone="blocking">Lost{lead.lost_reason ? `: ${lead.lost_reason}` : ''}</Pill>}
        <div className="steps" role="group" aria-label="Stage">
          {steps.map((p, i) => (
            <button key={p.name} type="button" className={`step${p.name === cur ? ' cur' : i < curIdx ? ' past' : ''}`} aria-current={p.name === cur ? 'step' : undefined}
              disabled={!open} onClick={() => move(p.name)}>{p.name}</button>
          ))}
        </div>

        {pending.length > 0 && (
          <div className="ib-banner">
            <span><b>{plural(pending.length, 'detail')}</b> picked up from the chat</span>
            <Button variant="primary" small onClick={() => decide('accept', pending.map((s) => s.id))}>Add all</Button>
          </div>
        )}

        <span className="lbl">Order</span>
        <GlassPanel inner className="fcard">{rowsOf(cards.order)}</GlassPanel>
        {cards.customer.length > 0 && <><span className="lbl">Customer</span><GlassPanel inner className="fcard">{rowsOf(cards.customer)}</GlassPanel></>}
        <div style={{ display: 'flex', justifyContent: 'center' }}><ReadChat convId={conv.id} onRead={onRead} again /></div>
      </div>
      {undo && (
        <div className="ib-toast" role="status">
          <span>{undo.text}</span>
          <button type="button" onClick={doUndo}>Undo</button>
        </div>
      )}
    </GlassPanel>
  );
}

// ---------------------------------------------------------------- one open chat: conversation + panel
function ChatView({ id, row, replyRef, focusReply, onChanged, onBack }) {
  const { say, brandById } = useApp();
  const [conv, setConv] = useState(null);
  const [runs, setRuns] = useState([]);
  const [leadId, setLeadId] = useState(null);
  const [lead, setLead] = useState(null);
  const [reply, setReply] = useState('');
  const body = useRef(null);

  useEffect(() => {
    setConv(null); setRuns([]); setLead(null); setLeadId(null); setReply('');
    api.conversation(id, { limit: 500 }).then((c) => { setConv(c); setLeadId((x) => x ?? row?.lead?.id ?? c.lead_ids[0] ?? null); }).catch((e) => say(e.message));
    api.chatExtractions(id).then(setRuns).catch(() => {});
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (row?.lead?.id && !leadId) setLeadId(row.lead.id); }, [row?.lead?.id, leadId]);
  const reloadLead = useCallback(() => (leadId ? api.lead(leadId).then(setLead).catch((e) => say(e.message)) : Promise.resolve()), [leadId, say]);
  useEffect(() => { setLead(null); reloadLead(); }, [reloadLead]);
  useEffect(() => { if (body.current) body.current.scrollTop = body.current.scrollHeight; }, [conv?.id, conv?.messages.length]);
  useEffect(() => { if (conv && focusReply) replyRef.current?.focus(); }, [conv, focusReply, replyRef]);

  // the run shown: this lead's latest one with details waiting, else its latest
  const mine = runs.filter((r) => r.lead_id === leadId);
  const run = mine.find((r) => r.suggestions.some((s) => s.status === 'pending')) ?? mine[0] ?? null;
  const setRun = (r) => setRuns((xs) => xs.map((x) => (x.id === r.id ? { ...x, ...r } : x)));
  const onRead = (r) => { setRuns((xs) => [r, ...xs]); setLeadId(r.lead_id ?? r.lead?.id); onChanged(); };

  const client = row?.client ?? (lead ? { name: lead.client.name, phone: lead.client.phone, city: lead.client.city } : null);
  const w = who(client);
  const brand = conv ? brandById(conv.brand_id) : null;
  // quick replies from what is still missing: when, city, measurements first; three at most
  const chips = useMemo(() => {
    if (!lead) return [];
    const defs = new Map(lead.layout.flatMap((g) => g.fields).map((f) => [`${f.scope}:${f.key}`, f]));
    const measures = lead.gaps.filter((g) => defs.get(`${g.scope}:${g.field}`)?.unit).map((g) => g.label.toLowerCase());
    const rank = (a) => (a.key === 'when' ? 0 : a.key === 'city' ? 1 : a.key === 'measure' ? 2 : 3);
    const seen = new Map();
    for (const g of lead.gaps) { const a = ask(g, defs.get(`${g.scope}:${g.field}`), measures); if (a && !seen.has(a.key)) seen.set(a.key, a); }
    return [...seen.values()].sort((a, b) => rank(a) - rank(b)).slice(0, 3);
  }, [lead]);
  const fill = (text) => { setReply(text); requestAnimationFrame(() => replyRef.current?.focus()); };
  // Stitch cannot send WhatsApp messages itself: Send opens WhatsApp with the reply written, on this device's account
  const send = (e) => {
    e.preventDefault();
    const digits = (client?.phone ?? '').replace(/\D/g, '');
    if (!reply.trim() || !digits) return;
    openWhatsApp(digits, reply.trim());
    setReply('');
  };
  const orderLink = lead?.converted_order_id ? [`/orders/${lead.converted_order_id}`, 'Open order page'] : lead ? [`/leads/${lead.id}`, 'Open lead'] : null;

  return (
    <>
      <GlassPanel className="ib-conv">
        <header className="mc-head">
          <button type="button" className="btn gh ic ib-back" aria-label="Back to the chat list" onClick={onBack}><Icon name="chevDown" style={{ transform: 'rotate(90deg)' }} /></button>
          <Avatar name={w.name} label={w.label} size={42} />
          <div className="mc-who">
            <b>{w.name}</b>
            <span>{[phone(client?.phone), brand?.name, conv && `last message ${ago(conv.last_msg_at)}`].filter(Boolean).join(' · ')}</span>
          </div>
          <span style={{ flexGrow: 1 }} />
          {orderLink && <Link className="btn sm acc" to={orderLink[0]}>{orderLink[1]}</Link>}
        </header>
        <div className="mc-body" ref={body}>{conv ? <Thread conv={conv} /> : <span className="mut" style={{ margin: 'auto' }}>Loading…</span>}</div>
        <form className="mc-compose" onSubmit={send}>
          {chips.length > 0 && <div className="qr">{chips.map((c) => <button key={c.key} type="button" className="qr-chip" onClick={() => fill(c.text)}>{c.chip}</button>)}</div>}
          <div className="reply">
            <input ref={replyRef} className="inp" placeholder="Write a reply…" aria-label="Reply" value={reply} onChange={(e) => setReply(e.target.value)} />
            <button type="submit" className="send" aria-label="Open in WhatsApp to send" title="Opens WhatsApp with this reply" disabled={!reply.trim()}><Icon name="send" /></button>
          </div>
        </form>
      </GlassPanel>
      <OrderPanel conv={conv} lead={lead} run={run} setRun={setRun} reloadLead={reloadLead} onRead={onRead} onChanged={onChanged} onAsk={fill} />
    </>
  );
}

// ---------------------------------------------------------------- page
// ?show= narrows the list (the Home tiles link here)
const SHOW = { reply: { label: 'Waiting for a reply', test: (r) => r.needs_reply }, details: { label: 'Details to add', test: (r) => r.pending > 0 } };
export default function Inbox() {
  const { id } = useParams();
  const nav = useNavigate();
  const { brandById, say } = useApp();
  const [rows, setRows] = useState(null);
  const [tab, setTab] = useState('needs');
  const [q, setQ] = useState('');
  const [params, setParams] = useSearchParams();
  const show = SHOW[params.get('show')] ? params.get('show') : null;   // from a Home tile
  const replyRef = useRef(null);
  const load = useCallback(() => api.inbox({ limit: 150 }).then(setRows).catch((e) => say(e.message)), [say]);
  useEffect(() => { load(); }, [load]);

  const needs = (rows ?? []).filter(status);
  const term = q.trim().toLowerCase(), digits = term.replace(/\D/g, '');
  const list = (show ? (rows ?? []).filter(SHOW[show].test) : tab === 'needs' ? needs : rows ?? []).filter((r) => !term
    || who(r.client).name.toLowerCase().includes(term) || (digits.length >= 3 && (r.client?.phone ?? '').includes(digits))
    || (r.lead?.lead_no ?? '').toLowerCase().includes(term));
  const row = rows?.find((r) => r.id === id);

  // J / K = next / previous chat in the list, R = write a reply
  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
      const k = e.key.toLowerCase();
      if (k === 'r') { e.preventDefault(); replyRef.current?.focus(); return; }
      if (k !== 'j' && k !== 'k') return;
      const i = list.findIndex((r) => r.id === id);
      const next = list[i < 0 ? 0 : Math.min(list.length - 1, Math.max(0, i + (k === 'j' ? 1 : -1)))];
      if (next) nav(`/chats/${next.id}${show ? `?show=${show}` : ''}`);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className={`inbox${id ? ' sel' : ''}`}>
      <GlassPanel className="ib-list" aria-label="Chats">
        <div className="ib-lhead">
          <div style={{ display: 'flex', alignItems: 'center' }}>
            <h1 className="ttl" style={{ flexGrow: 1 }}>Inbox</h1>
            <Link className="btn ic" to="/settings/upload" aria-label="Upload a chat export" title="Upload a chat export (Settings → Upload chats)"><Icon name="plus" /></Link>
          </div>
          <div className="srch" style={{ width: '100%' }}>
            <Icon name="search" className="mut" style={{ position: 'absolute', left: 12 }} />
            <input className="inp" placeholder="Search name, phone or order" aria-label="Search chats" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="seg ib-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'needs'} className={tab === 'needs' ? 'on' : ''} onClick={() => setTab('needs')}>Needs you · {needs.length}</button>
            <button type="button" role="tab" aria-selected={tab === 'all'} className={tab === 'all' ? 'on' : ''} onClick={() => setTab('all')}>All chats</button>
          </div>
        </div>
        {show && <div style={{ padding: '0 16px 6px' }}><button type="button" className="chip blu" onClick={() => setParams({})} aria-label={`Stop showing only: ${SHOW[show].label}`}>{SHOW[show].label}<Icon name="x" small /></button></div>}
        <div className="ib-rows">
          {!rows && <span className="mut" style={{ padding: 12 }}>Loading…</span>}
          {rows && list.length === 0 && <span className="mut" style={{ padding: 12 }}>{term ? 'No chat matches.' : tab === 'needs' ? 'Nothing needs you right now.' : 'No chats yet. Upload one from Settings → Chats.'}</span>}
          {list.map((r) => {
            const w = who(r.client), st = status(r), b = brandById(r.brand_id);
            return (
              <button key={r.id} type="button" className="mrow" aria-current={r.id === id} onClick={() => nav(`/chats/${r.id}${show ? `?show=${show}` : ''}`)}>
                <Avatar name={w.name} label={w.label} size={42} />
                <span className="mrow-main">
                  <span className="mrow-top"><b>{w.name}</b><span>{ago(r.last_msg_at)}</span></span>
                  <span className="mrow-last">{r.last?.text || (r.last?.media ? `‹${r.last.media}›` : '')}</span>
                  <span className="mrow-sub">{b && <Pill>{b.name}</Pill>}{st && <Pill tone={st[0]}>{st[1]}</Pill>}</span>
                </span>
              </button>
            );
          })}
        </div>
      </GlassPanel>
      {id
        ? <ChatView key={id} id={id} row={row} replyRef={replyRef} focusReply={params.get('reply') === '1'} onChanged={load} onBack={() => nav('/chats')} />
        : <GlassPanel className="ib-conv ib-none"><span className="mut">Pick a chat. J and K move through the list.</span></GlassPanel>}
    </div>
  );
}
