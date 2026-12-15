import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import OrderDrawer from '../components/OrderDrawer.jsx';
import { BrandSwitch } from '../components/PageHeader.jsx';
import { Button, GlassPanel, Pill } from '../components/ui.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { ago, dayLabel, daysTo, dueText, fullDate, inr, label as human, orderNo, plural, todayIso } from '../lib/format.js';
import { openWhatsApp, who } from '../lib/inbox.js';

// the one status a row shows, its pill tone, and its one action
const STATUS = {
  pack: ['Ready to pack', 'details', 'Pack'], due: ['Payment due', 'reply', 'Send reminder'],
  way: ['On the way', 'missing', 'Track'], done: ['Delivered', 'ok', 'View'], back: ['Returned', 'blocking', 'View'],
};
const MOVING = ['scheduled', 'picked_up', 'in_transit'];
const monday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d; };
const place = (o) => [o?.client?.city, o?.country].filter(Boolean).join(', ');
const firstName = (o) => o?.client?.name?.split(' ')[0] ?? 'there';
const trackingText = (o, c) => [
  `Hi ${firstName(o)}, good news: your ${o.products.join(' + ') || 'order'} from ${o.brand_name ?? 'us'} is on its way.`,
  `Courier: ${c.courier ?? ''}${c.awb ? ` · AWB ${c.awb}` : ''}`,
  c.tracking_link ? `Track it here: ${c.tracking_link}` : null,
  'Thank you for shopping with us!',
].filter(Boolean).join('\n');
const reminderText = (o) => `Hi ${firstName(o)}, your ${o.products.join(' + ') || 'order'} from ${o.brand_name ?? 'us'} is ready to ship. The balance of ${inr(o.balance_due)} is due before we dispatch it. Thank you!`;

const shiftWeek = (week, n) => {
  const [y, w] = week.split('-W').map(Number);
  const d = new Date(Date.UTC(y, 0, 4 + (w - 1) * 7 + n * 7));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const year = d.getUTCFullYear();
  return `${year}-W${String(Math.ceil(((d - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7)).padStart(2, '0')}`;
};

/** The order Ready to ship that is selected: the checklist, the booked courier, then "Mark dispatched & send tracking" (an editable WhatsApp message). */
function ReadyPanel({ o, onChanged, openOrder }) {
  const { say } = useApp();
  const [d, setD] = useState(null);                 // the order itself: its version, the customer's approval and the balance
  const [c, setC] = useState(o.dispatch_check ?? {});
  const [text, setText] = useState(null);           // the message being edited before it goes
  const [busy, setBusy] = useState(false);
  const reload = useCallback(() => api.order(o.id).then(setD).catch((e) => say(e.message)), [o.id, say]);
  useEffect(() => { reload(); setC(o.dispatch_check ?? {}); setText(null); }, [o.id, o.dispatch_check, reload]);
  const save = (patch) => { setC((x) => ({ ...x, ...patch })); api.dispatchCheck(o.id, patch).then(setC).catch((e) => { say(e.message); setC(o.dispatch_check ?? {}); }); };
  const approve = (v) => { setBusy(true); api.updateOrder(o.id, { version: d.version, fields: { customer_approval: v ? 'Yes' : 'No' } }).then(setD).catch((e) => say(e.message)).finally(() => setBusy(false)); };
  if (!d) return <GlassPanel className="dsp-panel"><p className="mut">Loading…</p></GlassPanel>;
  const balance = d.amounts.balance_due;
  const checks = [
    ['qc', 'QC photos approved by customer', d.fields.customer_approval === 'Yes', approve],
    ['bal', 'Balance payment received', balance <= 0, null],
    ['invoice', 'Invoice attached', !!c.invoice, (v) => save({ invoice: v })],
    ['packed', 'Packed with dust bag & tags', !!c.packed, (v) => save({ packed: v })],
    ['courier_booked', 'Courier booked', !!c.courier_booked && !!c.courier?.trim(), (v) => save({ courier_booked: v })],
  ];
  const ready = checks.every(([, , on]) => on);
  const send = async () => {
    setBusy(true);
    try {
      const ship = await api.addDispatch(o.id, { version: d.version, courier: c.courier, awb: c.awb || undefined, tracking_link: c.tracking_link || undefined, dispatch_date: todayIso() });
      await api.updateDispatch(ship.id, { tracking_shared: true });
      openWhatsApp(o.client.phone, text);
      say(`${o.order_no} dispatched · tracking sent on WhatsApp`);
      onChanged();
    } catch (e) { say(e.code === 'blocked' ? `Can't dispatch yet: ${e.blockers.map((b) => b.label).join(', ')}` : e.message); setBusy(false); }
  };
  return (
    <GlassPanel className="dsp-panel">
      <span className="eyebrow">Ready to ship · {orderNo(o)}</span>
      <h2>{who(o.client).name}</h2>
      <p className="mut">{c.courier || 'Courier not booked'} · {balance > 0 ? `balance ${inr(balance)} due before dispatch` : 'paid in full'}</p>
      {text === null ? (
        <>
          <div className="dck-list">
            {checks.map(([k, l, on, set]) => (
              <div key={k} className="dck">
                <label><input type="checkbox" checked={on} disabled={!set || busy || (k === 'courier_booked' && !c.courier?.trim())} onChange={(e) => set(e.target.checked)} />{l}</label>
                {k === 'bal' && !on && <button type="button" className="lnk" onClick={openOrder}>Record payment</button>}
                {k === 'courier_booked' && (
                  <div className="dck-in">
                    <input className="inp" aria-label="Courier" placeholder="Courier, e.g. Aramex" defaultValue={c.courier ?? ''} onBlur={(e) => e.target.value.trim() !== (c.courier ?? '') && save({ courier: e.target.value.trim() })} />
                    <input className="inp" aria-label="AWB" placeholder="AWB" defaultValue={c.awb ?? ''} onBlur={(e) => e.target.value.trim().toUpperCase() !== (c.awb ?? '') && save({ awb: e.target.value.trim() })} />
                    <input className="inp" aria-label="Tracking link" placeholder="Tracking link" defaultValue={c.tracking_link ?? ''} onBlur={(e) => e.target.value.trim() !== (c.tracking_link ?? '') && save({ tracking_link: e.target.value.trim() })} />
                  </div>
                )}
              </div>
            ))}
          </div>
          <button type="button" className="btn pri dsp-go" disabled={!ready || busy} onClick={() => setText(trackingText(o, c))}>Mark dispatched &amp; send tracking</button>
          {!ready && <span className="faint dsp-hint">Tick every item to dispatch</span>}
        </>
      ) : (
        <div className="dsp-msg">
          <span className="lbl">Message to {who(o.client).name} on WhatsApp</span>
          <textarea className="inp" rows={7} value={text} onChange={(e) => setText(e.target.value)} aria-label="Tracking message" />
          <div className="dsp-msg-b">
            <button type="button" className="btn pri" disabled={busy || !text.trim()} onClick={send}>{busy ? 'Dispatching…' : 'Dispatch & open WhatsApp'}</button>
            <button type="button" className="btn gh" disabled={busy} onClick={() => setText(null)}>Back</button>
          </div>
        </div>
      )}
    </GlassPanel>
  );
}

/** A shipment that has left: where it is, and the tracking again. */
function ShipmentPanel({ s, o, openOrder }) {
  const st = STATUS[s.status === 'delivered' ? 'done' : MOVING.includes(s.status) ? 'way' : 'back'];
  return (
    <GlassPanel className="dsp-panel">
      <span className="eyebrow">{st[0]} · {orderNo(o ?? s)}</span>
      <h2>{o ? who(o.client).name : s.ship_to?.name ?? 'Customer'}</h2>
      <p className="mut">{s.courier}{s.awb ? ` · AWB ${s.awb}` : ''} · {s.delivered_at ? `delivered ${fullDate(s.delivered_at)}` : s.dispatch_date ? `sent ${fullDate(s.dispatch_date)}` : 'pickup booked'}</p>
      {s.ship_to?.address && <p className="dsp-addr">{s.ship_to.address}</p>}
      <div className="dsp-msg-b">
        {s.tracking_link && <a className="btn" href={s.tracking_link} target="_blank" rel="noreferrer">Track</a>}
        {o && <button type="button" className="btn" onClick={() => openWhatsApp(o.client.phone, trackingText(o, s))}>Send tracking again</button>}
        <button type="button" className="btn gh" onClick={openOrder}>Open order</button>
      </div>
    </GlassPanel>
  );
}

/** Dispatch: what is ready to pack, what is on the way and what arrived this week; the selected one on the right. */
export default function Dispatches() {
  const { brand, say } = useApp();
  const [orders, setOrders] = useState(null);
  const [ships, setShips] = useState([]);
  const [sel, setSel] = useState(null);
  const [drawer, setDrawer] = useState(null);
  const b = brand === 'ALL' ? undefined : brand;
  const load = useCallback(() => Promise.all([api.orders({ brand: b, limit: 200 }), api.dispatches({ brand: b, limit: 200 })])
    .then(([r, s]) => { setOrders(r.orders); setShips(s); }).catch((e) => say(e.message)), [b, say]);
  useEffect(() => { setOrders(null); load(); }, [load]);

  const rows = useMemo(() => {
    if (!orders) return [];
    const byId = new Map(orders.map((o) => [o.id, o]));
    const week = monday();
    const ready = orders.filter((o) => o.stage === 'Ready to ship').sort((x, y) => (x.due ?? '9').localeCompare(y.due ?? '9'))
      .map((o) => ({ key: o.id, kind: o.balance_due > 0 ? 'due' : 'pack', o, due: o.due }));
    const shipped = ships.map((s) => ({ s, o: byId.get(String(s.order_id)) })).filter(({ s, o }) => MOVING.includes(s.status)
      || (s.status === 'delivered' && s.delivered_at && new Date(s.delivered_at) >= week) || (['returned', 'failed'].includes(s.status) && o?.stage === 'Dispatched'))
      .map(({ s, o }) => ({ key: s.id, kind: s.status === 'delivered' ? 'done' : MOVING.includes(s.status) ? 'way' : 'back', o, s, due: s.status === 'delivered' ? s.delivered_at : s.expected_delivery }));
    return [...ready, ...shipped.filter((r) => r.kind !== 'done'), ...shipped.filter((r) => r.kind === 'done')];
  }, [orders, ships]);
  const cur = rows.find((r) => r.key === sel) ?? rows.find((r) => r.s == null) ?? rows[0];
  const count = (k) => rows.filter((r) => k.includes(r.kind)).length;
  const openOrder = (id) => id && setDrawer(id);
  const act = (r) => {
    if (r.kind === 'due') openWhatsApp(r.o.client.phone, reminderText(r.o));
    else if (r.kind === 'way' && r.s.tracking_link) window.open(r.s.tracking_link, '_blank', 'noopener');
    else if (r.kind === 'done' || r.kind === 'back') openOrder(String(r.s.order_id));
    setSel(r.key);
  };
  const labels = rows.filter((r) => r.kind === 'pack' || r.kind === 'due');
  const newShipment = () => (cur?.o && ['Ready to ship', 'Dispatched'].includes(cur.o.stage) ? openOrder(cur.o.id) : say('Select an order that is Ready to ship'));
  const changed = () => load();

  return (
    <div className="leads dsp">
      <header className="phd gp phd-panel">
        <div className="phd-t">
          <h1 className="ttl">Dispatch</h1>
          <p className="mut">{orders ? `${count(['pack', 'due'])} ready to pack · ${count(['way'])} on the way · ${count(['done'])} delivered this week` : 'Loading…'}</p>
        </div>
        <div className="phd-tools">
          <BrandSwitch />
          <Button disabled={!labels.length} onClick={() => window.print()}>Print labels</Button>
          <Button variant="primary" icon="plus" onClick={newShipment}>New shipment</Button>
        </div>
      </header>

      {orders && rows.length === 0 ? (
        <GlassPanel className="empty-card">
          <b>Nothing to ship yet</b>
          <span className="mut">Orders show up here when they reach Ready to ship.</span>
          <Button variant="primary" to="/orders">Go to orders</Button>
        </GlassPanel>
      ) : (
      <div className="dsp-grid">
        <GlassPanel className="ltbl dsp-tbl">
          <table>
            <thead><tr><th>Order</th><th>Ship to</th><th>Courier</th><th>Due</th><th>Status</th><th /></tr></thead>
            <tbody>
              {rows.map((r) => {
                const [label, tone, action] = STATUS[r.kind];
                const soon = !r.s && daysTo(r.due) !== null && daysTo(r.due) <= 2;
                return (
                  <tr key={r.key} tabIndex={0} className={cur?.key === r.key ? 'on' : ''} onClick={() => setSel(r.key)} onKeyDown={(e) => e.key === 'Enter' && setSel(r.key)}>
                    <td><b title={r.o?.order_no}>{orderNo(r.o ?? r.s)}</b><span className="sub">{r.o?.products.join(' + ') ?? `Parcel ${r.s.shipment_no}`}</span></td>
                    <td>{r.o ? who(r.o.client).name : r.s.ship_to?.name ?? 'Customer'}<span className="sub">{place(r.o) || r.s?.ship_to?.country || ''}</span></td>
                    <td>{r.s?.courier ?? r.o?.dispatch_check?.courier ?? <span className="faint">—</span>}</td>
                    <td className={soon ? 'od-soon' : ''}>{r.due ? (r.kind === 'way' && daysTo(r.due) === 0 ? 'Out today' : dueText(r.due)) : <span className="faint">—</span>}</td>
                    <td className="nw"><Pill tone={tone}>{label}</Pill></td>
                    <td className="nw act"><button type="button" className="btn sm" onClick={(e) => { e.stopPropagation(); act(r); }}>{action}</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </GlassPanel>
        {cur && (cur.s ? <ShipmentPanel s={cur.s} o={cur.o} openOrder={() => openOrder(String(cur.s.order_id))} />
          : <ReadyPanel o={cur.o} onChanged={changed} openOrder={() => openOrder(cur.o.id)} />)}
      </div>
      )}

      <WeekReport />

      {/* printed by "Print labels": one label per order ready to ship */}
      <div className="labels" aria-hidden="true">
        {labels.map(({ o }) => (
          <div key={o.id} className="label">
            <b>{who(o.client).name}</b><span>{o.client.phone}</span>
            <span>{o.ship_to ?? place(o)}</span><span>{place(o)}</span>
            <small>{o.order_no} · {o.brand_name} · {o.products.join(' + ')}</small>
          </div>
        ))}
      </div>
      {drawer && <OrderDrawer id={drawer} onClose={() => setDrawer(null)} onChanged={changed} />}
    </div>
  );
}

/** The old weekly view (shipments per brand, late ones, corrections), kept below the fold. */
function WeekReport() {
  const { brand, say } = useApp();
  const [week, setWeek] = useState(null);
  const [w, setW] = useState(null);
  const [open, setOpen] = useState(false);
  const load = useCallback(() => api.weekly({ week: week || undefined, brand: brand === 'ALL' ? undefined : brand }).then((x) => { setW(x); if (!week) setWeek(x.week); }).catch((e) => say(e.message)), [week, brand, say]);
  useEffect(() => { if (open) load(); }, [open, load]);
  const ROW = '1fr 60px 70px 120px 120px 110px 110px';
  return (
    <details className="gp q-dev" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Week report: shipped, late and corrections</summary>
      {open && !w && <p className="mut">Loading…</p>}
      {w && (
        <div className="q-dev-body">
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
            <span className="mut" style={{ flexGrow: 1 }}>Week {w.week.split('-W')[1]} · {fullDate(w.from)} to {fullDate(w.to)} · {w.totals.dispatched} shipped · {w.totals.late} late · {w.totals.corrections} corrections</span>
            <div className="seg">
              <button type="button" onClick={() => setWeek(shiftWeek(w.week, -1))}>← Previous</button>
              <button type="button" onClick={() => setWeek(null)}>This week</button>
              <button type="button" onClick={() => setWeek(shiftWeek(w.week, 1))}>Next →</button>
            </div>
          </div>
          {w.by_brand.length > 0 && (
            <div className="tbl">
              <div className="r h" style={{ gridTemplateColumns: '1fr repeat(5, 90px)' }}><span>Brand</span><span>Shipped</span><span>In transit</span><span>Delivered</span><span>Returned</span><span>Late</span></div>
              {w.by_brand.map((x) => (
                <div key={x.brand} className="r" style={{ gridTemplateColumns: '1fr repeat(5, 90px)' }}>
                  <span className="bd" style={{ justifySelf: 'start' }}>{x.brand}</span><span className="m">{x.total}</span><span className="m">{x.in_transit + x.picked_up + x.scheduled}</span><span className="m">{x.delivered}</span><span className="m">{x.returned + x.failed}</span><span className="m" style={{ color: x.late ? 'var(--red)' : undefined }}>{x.late}</span>
                </div>
              ))}
            </div>
          )}
          <section className="q-sec">
            <div className="lbl">Shipments · {plural(w.shipments.length, 'shipment')}</div>
            <div className="tbl">
              <div className="r h" style={{ gridTemplateColumns: ROW }}><span>Order</span><span>Brand</span><span>Parcel</span><span>Courier</span><span>AWB</span><span>Shipped</span><span>Status</span></div>
              {w.shipments.map((s) => (
                <div key={s.id} className="r" style={{ gridTemplateColumns: ROW }}>
                  <Link to={`/orders/${s.order_id}`} className="m" style={{ fontSize: 12 }}>{s.order_no}</Link><span className="bd" style={{ justifySelf: 'start' }}>{s.brand}</span><span className="m">{s.shipment_no}</span>
                  <span>{s.courier}</span><span className="m" style={{ fontSize: 12 }}>{s.awb ?? '—'}</span>
                  <span className="m" style={{ fontSize: 12, color: s.late ? 'var(--red)' : undefined }}>{dayLabel(s.dispatch_date)}{s.late ? ' · late' : ''}</span>
                  <span className={`chip ${s.status === 'delivered' ? 'grn' : 'blu'}`} style={{ justifySelf: 'start' }}>{human(s.status)}</span>
                </div>
              ))}
              {w.shipments.length === 0 && <div className="r mut" style={{ gridTemplateColumns: '1fr' }}>Nothing shipped this week.</div>}
            </div>
          </section>
          <section className="q-sec">
            <div className="lbl">Corrections this week</div>
            <div className="tbl">
              <div className="r h" style={{ gridTemplateColumns: '110px 100px 60px 1fr 1.2fr 120px' }}><span>When</span><span>Order</span><span>Brand</span><span>What</span><span>Why</span><span>By</span></div>
              {w.corrections.map((c, i) => (
                <div key={i} className="r" style={{ gridTemplateColumns: '110px 100px 60px 1fr 1.2fr 120px', fontSize: 12 }}>
                  <span className="mut">{ago(c.at)}</span><Link to={`/orders/${c.order_id}`} className="m">{c.order_no}</Link><span className="bd" style={{ justifySelf: 'start' }}>{c.brand}</span>
                  <span>{c.kind === 'dispatch' ? `Shipment ${human(c.field)}: ${c.old} → ${c.new}` : `${c.item ? `${c.item} · ` : ''}${c.kind} v${c.version}: ${human(c.field)}`}</span>
                  <span className="mut">{c.reason}</span><span>{c.by}</span>
                </div>
              ))}
              {w.corrections.length === 0 && <div className="r mut" style={{ gridTemplateColumns: '1fr' }}>No corrections this week.</div>}
            </div>
          </section>
        </div>
      )}
    </details>
  );
}
