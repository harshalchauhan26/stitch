import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import Menu from '../components/Menu.jsx';
import Attention from '../components/Attention.jsx';
import { InlineEdit } from '../components/FieldControl.jsx';
import { TEXT as EVENT_TEXT } from '../components/History.jsx';
import { Avatar, Button, FieldRow, GlassPanel, Pill } from '../components/ui.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import ProductPicker from '../components/ProductPicker.jsx';
import { inr, label as keyLabel, phone, plural, toPaise, toRupees } from '../lib/format.js';
import { BRAND_SIDE, MAIN_FIELDS, ask, fmt, openWhatsApp, showSugg, who } from '../lib/inbox.js';
import { useChatDecide } from '../lib/useChatDecide.js';

// The Order page: one lead, its fields in cards by group, what is still missing, the latest chat messages and what happened.

const LOST_REASONS = ['Price', 'Timeline', 'Chose competitor', 'No response', 'Other'];
const ISSUE_TYPES = ['size', 'design', 'fabric', 'colour', 'measurement', 'payment', 'delivery', 'other'];
const PAY_STATUS = { pending: 'Pending', link_sent: 'Link sent', received: 'Received', failed: 'Failed', cancelled: 'Cancelled', refunded: 'Refunded' };
const NOT_A_PRODUCT = /^customer sent/i;
const GROUPS = ['Main details', 'Order', 'Customer', 'Measurements', 'Delivery', 'Payment'];
// lead fields outside Order; client fields are Customer, item fields Order (or Measurements when they have a unit)
const LEAD_GROUP = {
  event_date: 'Customer', delivery_deadline: 'Customer', return_date: 'Customer', lead_source: 'Customer', store_visit: 'Customer', appointment_date: 'Customer', next_followup_date: 'Customer',
  country: 'Delivery', delivery_address: 'Delivery', promised_ship_date: 'Delivery', shipping_cost: 'Delivery', duty_estimate: 'Delivery',
  budget_min: 'Payment', budget_max: 'Payment', quote_amount: 'Payment', quote_validity: 'Payment', quote_status: 'Payment', discount: 'Payment', advance_amount: 'Payment',
  payment_link_sent: 'Payment', payment_mode: 'Payment', transaction_id: 'Payment', payment_received_date: 'Payment', link_expiry: 'Payment', karigar_slot_until: 'Payment',
};
const HIDDEN = ['phone', 'currency', 'product', 'quantity'];
const groupOf = (def) => (def.scope === 'client' ? 'Customer' : def.scope === 'item' ? (def.unit ? 'Measurements' : 'Order') : LEAD_GROUP[def.key] ?? 'Order');
const CLIENT_KEY = { client_name: 'name' };
const clientValue = (c, k) => ({ client_name: c.name, whatsapp_consent: c.whatsapp_consent, email: c.email, city: c.city, customer_type: c.customer_type })[k];

// "10:41", "Yest.", "12 Dec"
function when(ts) {
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (d.toDateString() === new Date(now - 864e5).toDateString()) return 'Yest.';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}
/** One line per event, in plain English. */
function activity(e, labels, types) {
  const by = e.source === 'system' || e.source === 'chat' ? 'automatically' : `by ${e.actor?.name ?? 'someone'}`;
  const ch = e.changes ?? [];
  if (e.type === 'stage.moved' || e.type === 'stage.overridden') return `Moved to ${ch[0]?.new ?? ''}${e.type === 'stage.overridden' ? ' (gate overridden)' : ''}`;
  if (e.type === 'lead.created') return `Lead created${e.source === 'chat' ? ' from WhatsApp' : ` ${by}`}`;
  if (e.type === 'field.set' || e.type === 'item.updated') {
    if (ch.length === 1) {
      const c = ch[0];
      if (c.field === 'quote_status' && c.new) return `Quote ${String(c.new).toLowerCase()}`;
      if (c.field === 'quote_amount' && c.new != null) return `Quote set · ${inr(c.new)}`;
      const v = fmt(types[c.field], c.new);
      return v == null ? `${labels[c.field] ?? keyLabel(c.field)} cleared` : `${labels[c.field] ?? keyLabel(c.field)} set to ${v}`;
    }
    return `${plural(ch.length, 'detail')} added ${by}`;
  }
  return `${EVENT_TEXT[e.type] ?? keyLabel(e.type.replace('.', ' '))}${e.type.startsWith('payment') && e.data?.amount ? ` · ${inr(e.data.amount)}` : ''}`;
}

export default function OrderPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const { say, user } = useApp();
  const canOverride = ['admin', 'pod_lead'].includes(user?.role);
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const [run, setRun] = useState(null);                      // the latest chat reading with details waiting
  const [chats, setChats] = useState([]);
  const [events, setEvents] = useState([]);
  const [payments, setPayments] = useState([]);
  const [issues, setIssues] = useState([]);
  const [attention, setAttention] = useState([]);
  const [users, setUsers] = useState([]);
  const [products, setProducts] = useState([]);
  const [blockers, setBlockers] = useState(null);
  const [newItem, setNewItem] = useState(null);
  const [pay, setPay] = useState(null);
  const [issue, setIssue] = useState(null);
  const [resolving, setResolving] = useState({});
  const [allActivity, setAllActivity] = useState(false);
  const [more, setMore] = useState({});                       // cards showing their empty optional fields too
  const [allMissing, setAllMissing] = useState(false);

  const load = useCallback(() => api.lead(id).then((x) => { setD(x); setError(null); }).catch((e) => setError(e.message)), [id]);
  const loadSide = useCallback(() => Promise.all([
    api.leadExtractions(id).then((xs) => setRun(xs.find((x) => x.suggestions.some((s) => s.status === 'pending')) ?? null)),
    api.leadChats(id, 60).then(setChats), api.leadEvents(id).then(setEvents), api.leadPayments(id).then(setPayments),
    api.leadIssues(id).then(setIssues), api.leadAttention(id).then(setAttention),
  ]).catch(() => {}), [id]);
  useEffect(() => { setD(null); setBlockers(null); setNewItem(null); setPay(null); setIssue(null); load(); loadSide(); }, [load, loadSide]);
  useEffect(() => { api.users().then(setUsers).catch(() => {}); }, []);
  useEffect(() => { if (d?.brand?.id) api.products(d.brand.id).then(setProducts).catch(() => {}); }, [d?.brand?.id]);

  const changed = () => { api.leadEvents(id).then(setEvents).catch(() => {}); };
  // Read chat again: the whole chat, for this lead; what it finds waits as suggestions and "From the chat" entries
  const [reading, setReading] = useState(false);
  const readAgain = async () => {
    setReading(true);
    try { const r = await api.extract(chats[0].id, { lead_id: id, full: true }); await Promise.all([load(), loadSide()]); say(`Chat read: ${r.stats?.found ?? 0} found`); }
    catch (e) { say(e.message); } finally { setReading(false); }
  };
  const { local, undo, decide, doUndo } = useChatDecide({ run, setRun, reloadLead: load, onChanged: changed });

  const fail = async (e) => {
    if (e.code === 'version_conflict') { say('Someone else just changed this lead. It has been reloaded: make your change again.'); await load(); return; }
    say(e.message);
  };
  // every edit: send, take the lead the server sends back, note it in Activity. true when saved.
  const patch = async (body, msg) => {
    try { const r = await api.updateLead(id, { version: d.version, ...body }); setD(r); changed(); if (msg) say(msg); return true; }
    catch (e) { await fail(e); return false; }
  };
  const after = async (msg) => { await load(); await loadSide(); if (msg) say(msg); };

  const conv = chats[0];
  const msgText = (s) => chats.flatMap((c) => c.messages).find((m) => m.id === s.source_message_id)?.text || s.evidence || '';
  const view = useMemo(() => (d ? buildView(d, run, local) : null), [d, run, local]);

  if (error) return <div className="op"><GlassPanel style={{ padding: 20 }}><Pill tone="blocking">{error}</Pill> <Button small to="/leads">Back to leads</Button></GlassPanel></div>;
  if (!d) return <div className="op"><span className="mut">Loading…</span></div>;

  const open = d.stage_type === 'open';
  const flow = d.pipeline.filter((s) => s.type !== 'lost');
  const idx = flow.findIndex((s) => s.name === d.stage);
  const next = open ? flow[idx + 1] : null;
  const c = who(d.client);
  const product = d.items.find((i) => !NOT_A_PRODUCT.test(i.product))?.product;
  const pending = (run?.suggestions ?? []).filter((s) => s.status === 'pending');
  const measures = view.missing.filter((g) => g.def?.unit).map((g) => g.label.toLowerCase());
  const askOf = (gap, def) => ask(gap, def, measures.length ? measures : [gap.label.toLowerCase()]);
  const toCustomer = (text) => openWhatsApp(d.client.phone, text);
  const askable = view.missing.filter((g) => askOf(g, g.def));

  const move = async (to, extra = {}) => {
    try {
      const r = await api.moveLead(id, { version: d.version, to, ...extra });
      setBlockers(null); await after(r.order_id ? `${r.stage}: order created` : `Moved to ${to}`);
    } catch (e) {
      if (e.code === 'blocked') { setBlockers({ to, list: e.blockers }); say(`Can't move to ${to} yet`); }
      else if (e.status === 400 && /reason/.test(e.message)) { const reason = window.prompt(`${e.message}\n\nReason:`); if (reason) await move(to, { ...extra, reason }); }
      else await fail(e);
    }
  };
  const lose = async (reason) => { try { await api.loseLead(id, { version: d.version, reason }); await after('Marked lost'); } catch (e) { await fail(e); } };
  const reopen = async () => { try { await api.reopenLead(id, { version: d.version }); await after('Reopened'); } catch (e) { await fail(e); } };
  const addItem = async () => {
    const body = newItem.product_id ? { product_id: newItem.product_id } : { product: newItem.product };
    if (newItem.quantity) body.quantity = Number(newItem.quantity);
    if (await patch({ items: [body] }, 'Product added')) setNewItem(null);
  };
  const recordPayment = async () => {
    const amount = toPaise(pay.amount);
    if (!amount || Number.isNaN(amount)) { say('Enter the amount in rupees'); return; }
    try { await api.addLeadPayment(id, { kind: 'advance', amount, status: pay.status, mode: pay.mode || null, transaction_ref: pay.ref || null }); setPay(null); await after('Payment recorded'); }
    catch (e) { say(e.message); }
  };
  const markReceived = async (p) => {
    const ref = window.prompt('Transaction reference (optional)') ?? undefined;
    try { await api.updatePayment(p.id, { status: 'received', transaction_ref: ref || undefined }); await after('Marked received'); } catch (e) { say(e.message); }
  };
  const resolveAttention = async (entry, body) => {
    try { setAttention(await api.resolveAttention(id, entry, body)); await load(); changed(); say(body.action === 'apply' ? 'Saved from the chat' : 'Dismissed'); } catch (e) { say(e.message); }
  };
  const saveIssue = async () => { try { await api.addIssue(id, { type: issue.type, title: issue.title, item_id: issue.item_id || null }); setIssue(null); await after('Issue opened'); } catch (e) { say(e.message); } };
  const resolveIssue = async (i) => { try { await api.updateIssue(i.id, { status: 'resolved', resolution: resolving[i.id] }); setResolving((x) => ({ ...x, [i.id]: undefined })); await after('Issue resolved'); } catch (e) { say(e.message); } };

  // how one row saves: client fields on the client, item fields on the item, the rest on the lead
  const saveRow = (r) => (v) => {
    if (r.scope === 'client') return patch({ client: { [CLIENT_KEY[r.field] ?? r.field]: v } });
    if (r.scope === 'item') return patch({ items: [{ id: r.itemId, ...(['unit_price', 'quantity', 'wearer', 'product'].includes(r.field) ? { [r.field]: v } : { fields: { [r.field]: v } }) }] });
    return patch({ fields: { [r.field]: v } });
  };
  const row = (r) => {
    const empty = !r.s && r.value == null;
    const q = r.askText ? { text: r.askText } : empty && !BRAND_SIDE.includes(r.field) && askOf({ field: r.field, scope: r.scope, label: r.label, item_id: r.itemId }, r.def);
    return (
      <FieldRow key={r.k} label={r.label} picked={!!r.s} empty={empty} tip={r.s ? msgText(r.s) : undefined}
        aside={r.s ? (
          <>
            <button type="button" className="ic-btn ok" aria-label={`Add ${r.label}`} title="Add" onClick={() => decide('accept', [r.s.id])}><Icon name="check" /></button>
            <button type="button" className="ic-btn" aria-label={`Skip ${r.label}`} title="Skip" onClick={() => decide('dismiss', [r.s.id])}><Icon name="x" /></button>
          </>
        ) : q && open ? <button type="button" className="ask" onClick={() => toCustomer(q.text)}>Ask on WhatsApp</button>
          : r.removable && open ? <button type="button" className="ask quiet" onClick={() => window.confirm(`Remove ${r.raw}?`) && patch({ items: [{ id: r.itemId, remove: true }] }, 'Product removed')}>Remove</button> : null}>
        {r.s ? <>{showSugg(r.s)}{r.value != null && <span className="was"> was {r.value}</span>}</>
          : r.def || r.editable ? (
            <InlineEdit def={r.def ?? { key: r.field, label: r.label, type: r.type ?? 'text' }} value={r.raw} onSave={saveRow(r)} disabled={!open}>
              {r.value ?? (r.def?.computed ? 'Filled in from payments' : BRAND_SIDE.includes(r.field) ? 'Not set' : 'Not shared yet')}
            </InlineEdit>
          ) : r.value ?? 'Not shared yet'}
      </FieldRow>
    );
  };

  const shown = allActivity ? events : events.slice(0, 6);
  const labels = { unit_price: 'Price', quantity: 'Quantity', wearer: 'For', ...Object.fromEntries(d.layout.flatMap((g) => g.fields.map((f) => [f.key, f.label]))) };
  const types = { unit_price: 'currency', quantity: 'number', ...Object.fromEntries(d.layout.flatMap((g) => g.fields.map((f) => [f.key, f.type]))) };

  return (
    <div className="op">
      <GlassPanel className="op-head">
        <div className="op-top">
          <Avatar name={c.name} label={c.label} size={52} />
          <div className="op-id">
            <span className="mut op-eyebrow">{d.lead_no} · {d.brand.name}{chats.length || d.intake_method !== 'Manual' ? ' · from WhatsApp' : ''}</span>
            <h1 className="ttl">{product ?? 'New enquiry'}</h1>
            <span className="mut">{[c.name, phone(d.client.phone), d.client.city || d.fields.country ? `delivery to ${d.client.city || d.fields.country}` : null].filter(Boolean).join(' · ')}</span>
          </div>
          <div className="op-acts">
            {conv && <Button to={`/chats/${conv.id}`}>Open chat</Button>}
            {conv && open && <Button disabled={reading} onClick={readAgain}>{reading ? 'Reading the chat…' : 'Read chat again'}</Button>}
            {d.converted_order_id && <Button to={`/orders/${d.converted_order_id}`}>Open order</Button>}
            {open && <Menu options={LOST_REASONS.map((x) => ({ value: x, label: x }))} value={null} onChange={lose} align="right" trigger={<>Mark lost</>} />}
            {d.stage_type === 'lost' && <Button variant="primary" onClick={reopen}>Reopen</Button>}
            {next && <Button variant="primary" onClick={() => move(next.name)}>Move to {next.name}</Button>}
          </div>
        </div>
        {d.stage_type === 'lost' && <Pill tone="blocking">Lost{d.lost_reason ? `: ${d.lost_reason}` : ''}</Pill>}
        <div className="steps op-steps" role="group" aria-label="Stage">
          {flow.map((s, i) => (
            <button key={s.name} type="button" className={`step${i === idx ? ' cur' : i < idx ? ' past' : ''}`} aria-current={i === idx ? 'step' : undefined}
              disabled={!open || i === idx} title={open && i !== idx ? `Move to ${s.name}` : undefined} onClick={() => move(s.name)}>{s.name}</button>
          ))}
        </div>
        {blockers && (
          <div className="op-block">
            <span>Can't move to <b>{blockers.to}</b> until these are filled: {blockers.list.map((b) => b.label).join(', ')}.</span>
            <span style={{ flexGrow: 1 }} />
            {canOverride && <Button small onClick={() => { const reason = window.prompt('Move past the gate anyway: why?'); if (reason) move(blockers.to, { override: true, reason }); }}>Override</Button>}
            <button type="button" className="ic-btn" aria-label="Close" onClick={() => setBlockers(null)}><Icon name="x" /></button>
          </div>
        )}
      </GlassPanel>

      <div className="op-grid">
        <div className="op-col">
          {open && pending.length > 0 && (
            <div className="ib-banner op-banner">
              <span><b>{plural(pending.length, 'detail')}</b> picked up from the chat — check and add</span>
              <Button variant="primary" small onClick={() => decide('accept', pending.map((s) => s.id))}>Add all</Button>
            </div>
          )}

          {GROUPS.map((g) => {
            const all = view.groups[g], rows = more[g] ? all : all.filter((r) => !r.optional);
            const hidden = all.length - rows.length;
            const isOrder = g === 'Order', isPay = g === 'Payment';
            if (!rows.some((r) => !r.heading) && !(isOrder && open) && !(isPay && payments.length)) return null;
            return (
              <GlassPanel key={g} className="op-card">
                <div className="ph-h"><h2>{g}</h2><span style={{ flexGrow: 1 }} />{isOrder && <span className="mut op-count">{plural(d.items.length, 'item')}</span>}</div>
                <div className="fcard">{rows.map((r) => (r.heading ? <div key={r.k} className="op-sub">{r.heading}</div> : row(r)))}</div>
                {open && (hidden > 0 || more[g]) && <div className="op-foot"><Button variant="ghost" small onClick={() => setMore((m) => ({ ...m, [g]: !m[g] }))}>{more[g] ? 'Fewer fields' : `More fields (${hidden})`}</Button></div>}
                {isOrder && open && (newItem ? (
                  <div className="op-form">
                    <ProductPicker products={products} value={newItem} onChange={(v) => setNewItem((n) => ({ ...n, ...v }))} />
                    <input className="inp" placeholder="Qty" value={newItem.quantity || ''} onChange={(e) => setNewItem({ ...newItem, quantity: e.target.value })} style={{ width: 64 }} />
                    <Button variant="primary" small disabled={!newItem.product_id && !newItem.product} onClick={addItem}>Add</Button>
                    <Button variant="ghost" small onClick={() => setNewItem(null)}>Cancel</Button>
                  </div>
                ) : <div className="op-foot"><Button variant="ghost" small icon="plus" onClick={() => setNewItem({})}>Add product</Button></div>)}
                {isPay && (
                  <div className="op-ledger">
                    {payments.map((p) => (
                      <div key={p.id} className="op-pay">
                        <span>{keyLabel(p.kind)} · <b>{inr(p.amount)}</b></span>
                        <Pill tone={p.status === 'received' ? 'ok' : p.status === 'link_sent' ? 'missing' : undefined}>{PAY_STATUS[p.status]}</Pill>
                        <span className="mut">{[p.mode, p.transaction_ref].filter(Boolean).join(' · ')}</span>
                        <span style={{ flexGrow: 1 }} />
                        {open && ['pending', 'link_sent'].includes(p.status) && <Button small onClick={() => markReceived(p)}>Mark received</Button>}
                      </div>
                    ))}
                    {open && (pay ? (
                      <div className="op-form">
                        <input className="inp" placeholder="Advance ₹" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} style={{ width: 120 }} autoFocus />
                        <select className="inp" value={pay.status} onChange={(e) => setPay({ ...pay, status: e.target.value })} aria-label="Status"><option value="link_sent">Payment link sent</option><option value="received">Received</option></select>
                        <select className="inp" value={pay.mode} onChange={(e) => setPay({ ...pay, mode: e.target.value })} aria-label="Mode"><option value="">Mode</option>{['UPI', 'Card', 'Bank transfer', 'Shopify checkout', 'Cash'].map((m) => <option key={m}>{m}</option>)}</select>
                        <input className="inp" placeholder="Transaction ref" value={pay.ref} onChange={(e) => setPay({ ...pay, ref: e.target.value })} style={{ width: 140 }} />
                        <Button variant="primary" small onClick={recordPayment}>Record</Button>
                        <Button variant="ghost" small onClick={() => setPay(null)}>Cancel</Button>
                      </div>
                    ) : <div className="op-foot"><Button variant="ghost" small icon="plus" onClick={() => setPay({ amount: d.fields.quote_amount ? toRupees(Math.round(d.fields.quote_amount * 0.3)) : '', status: 'link_sent', mode: '', ref: '' })}>Record advance</Button></div>)}
                  </div>
                )}
              </GlassPanel>
            );
          })}

          {open && attention.length > 0 && (
            <GlassPanel className="op-card op-pad">
              <div className="ph-h" style={{ padding: '0 0 8px' }}><h2>From the chat, to place</h2><span className="mut" style={{ fontSize: 13 }}>Pick the field (and product), then Save</span></div>
              <Attention list={[...attention].sort((a, b) => (a.code === 'unassigned' ? 0 : 1) - (b.code === 'unassigned' ? 0 : 1))} items={d.items} onResolve={resolveAttention} fields={d.layout.flatMap((x) => x.fields).filter((f) => !f.computed && !['phone', 'product'].includes(f.key))} />
            </GlassPanel>
          )}

          {(issues.length > 0 || issue) && (
            <GlassPanel className="op-card op-pad">
              <div className="ph-h" style={{ padding: '0 0 8px' }}><h2>Issues</h2><span className="mut op-count">{plural(issues.filter((i) => i.status === 'open').length, 'open')}</span></div>
              {issues.map((i) => (
                <div key={i.id} className="op-issue">
                  <span><Pill tone={i.status === 'open' ? 'missing' : 'ok'}>{keyLabel(i.type)}</Pill> <b>{i.title}</b>{i.item_id && <span className="mut"> · {d.items.find((x) => x.id === i.item_id)?.product}</span>}</span>
                  {i.status === 'resolved' ? <span className="mut">Resolved: {i.resolution}</span> : (
                    <span className="op-form">
                      <input className="inp" placeholder="How was it resolved?" style={{ flexGrow: 1 }} value={resolving[i.id] || ''} onChange={(e) => setResolving((x) => ({ ...x, [i.id]: e.target.value }))} />
                      <Button small disabled={!(resolving[i.id] || '').trim()} onClick={() => resolveIssue(i)}>Resolve</Button>
                    </span>
                  )}
                </div>
              ))}
              {issue && (
                <div className="op-form">
                  <select className="inp" value={issue.type} onChange={(e) => setIssue({ ...issue, type: e.target.value })} aria-label="Type">{ISSUE_TYPES.map((t) => <option key={t} value={t}>{keyLabel(t)}</option>)}</select>
                  <select className="inp" value={issue.item_id} onChange={(e) => setIssue({ ...issue, item_id: e.target.value })} aria-label="Product"><option value="">Whole lead</option>{d.items.map((it) => <option key={it.id} value={it.id}>{it.product}</option>)}</select>
                  <input className="inp" placeholder="What is the problem?" value={issue.title} onChange={(e) => setIssue({ ...issue, title: e.target.value })} style={{ flexGrow: 1 }} autoFocus />
                  <Button variant="primary" small disabled={!issue.title.trim()} onClick={saveIssue}>Open issue</Button>
                  <Button variant="ghost" small onClick={() => setIssue(null)}>Cancel</Button>
                </div>
              )}
            </GlassPanel>
          )}
          {!issue && <div><Button variant="ghost" small icon="plus" onClick={() => setIssue({ type: 'size', title: '', item_id: '' })}>Open an issue</Button></div>}
        </div>

        <div className="op-col">
          {open && (
            <GlassPanel className="op-card op-pad">
              <div className="ph-h" style={{ padding: '0 0 6px' }}><h2>Still missing</h2></div>
              {view.missing.length === 0 ? <Pill tone="ok" icon="check">Nothing missing for this stage</Pill> : (
                <>
                  {(allMissing ? view.missing : view.missing.slice(0, 8)).map((g) => {
                    const q = askOf(g, g.def);
                    return (
                      <div key={`${g.field}:${g.item_id ?? ''}`} className="op-miss">
                        <span className="op-miss-l"><span>{g.label}{g.level === 'blocking' && <Icon name="lock" small className="mut" />}</span>
                          {g.item_id && d.items.length > 1 && <small className="mut">{d.items.find((x) => String(x.id) === String(g.item_id))?.product}</small>}</span>
                        {q && <button type="button" className="ask" onClick={() => toCustomer(q.text)}>Ask</button>}
                      </div>
                    );
                  })}
                  {view.missing.length > 8 && <button type="button" className="op-link linkbtn" onClick={() => setAllMissing((x) => !x)}>{allMissing ? 'Show fewer' : `Show all ${view.missing.length}`}</button>}
                  {askable.length > 0 && (
                    <Button className="op-askall" onClick={() => toCustomer(`Hi! To take your order forward, could you share: ${[...new Set(askable.map((g) => g.label.toLowerCase()))].join(', ')}?`)}>Ask for all on WhatsApp</Button>
                  )}
                </>
              )}
            </GlassPanel>
          )}

          {conv && (
            <GlassPanel className="op-card op-pad">
              <div className="ph-h" style={{ padding: '0 0 8px' }}><h2>Latest in chat</h2></div>
              <div className="op-chat">
                {conv.messages.slice(-4).map((m) => <div key={m.id} className={`mb ${m.role === 'staff' ? 'out' : 'in'}`}>{m.text || <i className="mut">‹{m.media}›</i>}</div>)}
              </div>
              <Link className="op-link" to={`/chats/${conv.id}`}>Open full chat →</Link>
            </GlassPanel>
          )}

          <GlassPanel className="op-card op-pad">
            <div className="ph-h" style={{ padding: '0 0 6px' }}>
              <h2>Activity</h2><span style={{ flexGrow: 1 }} />
              <label className="mut op-owner">Owner
                <select className="inp" value={d.owner?.id ?? ''} disabled={!open} onChange={(e) => patch({ owner_id: e.target.value }, 'Owner changed')}>
                  {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
              </label>
            </div>
            {shown.map((e) => <div key={e.id} className="op-act"><span className="mut">{when(e.at)}</span><span>{activity(e, labels, types)}</span></div>)}
            {events.length === 0 && <span className="mut">Nothing yet.</span>}
            {events.length > 6 && <button type="button" className="op-link linkbtn" onClick={() => setAllActivity((x) => !x)}>{allActivity ? 'Show less' : `Show all ${events.length}`}</button>}
          </GlassPanel>
        </div>
      </div>

      {undo && <div className="ib-toast op-toast" role="status"><span>{undo.text}</span><button type="button" onClick={doUndo}>Undo</button></div>}
    </div>
  );
}

/**
 * The rows of each card and the "Still missing" list. A field shows when the brand asks for it up to this stage, has a value
 * or has a chat detail waiting. Measurements show once there is a product. local = values just added, before the reload.
 */
function buildView(d, run, local) {
  const flowOpen = d.layout.map((g) => g.stage);
  const upto = d.stage_type === 'open' ? flowOpen.indexOf(d.stage) : flowOpen.length - 1;
  const defs = new Map(), stageOf = new Map();
  d.layout.forEach((g, i) => g.fields.forEach((f) => { defs.set(`${f.scope}:${f.key}`, f); if (!stageOf.has(f.key)) stageOf.set(f.key, i); }));
  const applies = (f) => (stageOf.get(f.key) ?? 99) <= (upto < 0 ? flowOpen.length - 1 : upto);
  const pend = (run?.suggestions ?? []).filter((s) => s.status === 'pending');
  const key = (scope, field, item) => `${scope}:${field}:${item ?? ''}`;
  const pendBy = new Map(pend.filter((s) => s.scope !== 'new_item').map((s) => [key(s.scope, s.field, s.item_id), s]));
  const groups = Object.fromEntries(GROUPS.map((g) => [g, []]));
  const gapKeys = new Set(d.gaps.map((g) => key(g.scope, g.field, g.item_id)));

  const inMain = new Set();
  const put = (g, scope, field, itemId, raw, extra = {}) => {
    const def = defs.get(`${scope}:${field}`), k = key(scope, field, itemId), s = pendBy.get(k);
    if (inMain.has(k)) return;                              // already in Main details
    if (g === 'Main details') inMain.add(k);
    const value = local.has(k) ? local.get(k) : fmt(def?.type ?? extra.type, raw);
    if (!extra.always && value == null && !s && !(def && applies(def))) return;
    // empty, nothing waiting, not missing: an optional field, behind "More fields"
    const optional = !extra.always && value == null && !s && !gapKeys.has(k);
    groups[g].push({ k, scope, field, itemId, raw, value, s, def, optional, label: def?.label ?? s?.label ?? keyLabel(field), ...extra });
  };

  for (const [sc, f] of MAIN_FIELDS) put('Main details', sc, f, null, sc === 'client' ? clientValue(d.client, f) : d.fields[f], { always: true });
  const clientDefs = [...defs.values()].filter((f) => f.scope === 'client' && !HIDDEN.includes(f.key));
  for (const f of clientDefs) put('Customer', 'client', f.key, null, clientValue(d.client, f.key));
  const leadDefs = [...defs.values()].filter((f) => f.scope === 'lead' && !HIDDEN.includes(f.key));
  for (const f of leadDefs) put(groupOf(f), 'lead', f.key, null, d.fields[f.key]);
  for (const [f, v] of Object.entries(d.fields)) if (!defs.has(`lead:${f}`) && !HIDDEN.includes(f) && v != null) put('Order', 'lead', f, null, v);

  const itemDefs = [...defs.values()].filter((f) => f.scope === 'item' && !HIDDEN.includes(f.key));
  const many = d.items.length > 1;
  d.items.forEach((it, n) => {
    if (many) groups.Order.push({ k: `h:${it.id}`, heading: `Item ${n + 1}` });
    put('Order', 'item', 'product', it.id, it.product, { always: true, label: 'Product', type: 'text', editable: true, removable: true });
    put('Order', 'item', 'unit_price', it.id, it.unit_price, { always: true, label: 'Price', type: 'currency', editable: true });
    if ((it.quantity ?? 1) > 1 || many) put('Order', 'item', 'quantity', it.id, it.quantity, { always: true, label: 'Quantity', type: 'number', editable: true });
    if (it.wearer) put('Order', 'item', 'wearer', it.id, it.wearer, { label: 'For', type: 'text', editable: true });
    if (many && groups.Measurements.length) groups.Measurements.push({ k: `hm:${it.id}`, heading: it.product });
    const seen = () => groups.Measurements.filter((r) => !r.optional && !r.heading).length;
    const before = seen();
    for (const f of itemDefs) put(f.unit ? 'Measurements' : 'Order', 'item', f.key, it.id, it.fields?.[f.key]);
    for (const [f, v] of Object.entries(it.fields ?? {})) if (!defs.has(`item:${f}`) && v != null) put('Order', 'item', f, it.id, v);
    // a product, but no measurement asked for yet at this stage: one row to ask for them
    if (seen() === before) groups.Measurements.push({ k: `m:${it.id}`, scope: 'item', field: 'measurements', itemId: it.id, value: null, label: many ? it.product : 'Measurements',
      askText: `Could you share your measurements${many ? ` for the ${it.product.toLowerCase()}` : ''}? We can send a measurement form if that is easier.` });
  });
  for (const s of pend) if (s.scope === 'new_item') groups.Order.push({ k: `new:${s.id}`, s, label: `Add ${s.value.product.toLowerCase()}`, value: null });
  // chat details for a field this brand does not list at all
  for (const s of pendBy.values()) if (![...Object.values(groups)].flat().some((r) => r.k === key(s.scope, s.field, s.item_id))) groups.Order.push({ k: key(s.scope, s.field, s.item_id), s, label: s.label ?? keyLabel(s.field), value: null });
  if (groups.Measurements.length && !d.items.length) groups.Measurements = [];

  const missing = d.gaps.map((g) => ({ ...g, def: defs.get(`${g.scope}:${g.field}`) })).sort((a, b) => (a.level === 'blocking' ? -1 : 0) - (b.level === 'blocking' ? -1 : 0));
  return { groups, missing };
}
