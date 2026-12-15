import { useCallback, useEffect, useMemo, useState } from 'react';
import DateFilter, { NO_DATES, inRange } from '../components/DateFilter.jsx';
import { useNavigate, useParams } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import OrderDrawer, { ORDER_STAGES } from '../components/OrderDrawer.jsx';
import { BrandSwitch } from '../components/PageHeader.jsx';
import { Button, GlassPanel, Pill } from '../components/ui.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { daysTo, dueText, orderNo as num, productName } from '../lib/format.js';
import { who } from '../lib/inbox.js';

const TABS = [['board', 'Board'], ['list', 'List'], ['week', 'Due this week']];
const SHIPPED = ['Dispatched', 'Delivered'];
// the blocker on a card, in the team's words
const FLAG = { customer_sign_off: 'Measurements to sign off', customer_approval: 'Photos to approve', balance_payment: 'Balance due', address_confirmed: 'Address to confirm' };
const flag = (o) => o.blocker && (FLAG[o.blocker.field] ?? `${o.blocker.label} missing`);
// due within 2 days (or late) and not yet shipped: the date is shown in the accent colour
const soon = (o) => !SHIPPED.includes(o.stage) && daysTo(o.due) !== null && daysTo(o.due) <= 2;

/** Orders: a board per production stage (drag a card to move it; the stage's gates still apply), a list, and what is due this week. */
export default function Orders() {
  const { id } = useParams();
  const nav = useNavigate();
  const { brand, say } = useApp();
  const [rows, setRows] = useState(null);
  const [q, setQ] = useState('');
  const [dates, setDates] = useState(NO_DATES);
  const [tab, setTab] = useState('board');
  const [over, setOver] = useState(null);

  const load = useCallback(() => api.orders({ brand: brand === 'ALL' ? undefined : brand, limit: 200 }).then((r) => setRows(r.orders)).catch((e) => say(e.message)), [brand, say]);
  useEffect(() => { setRows(null); load(); }, [load]);
  const visible = useMemo(() => (rows ?? []).filter((o) => {
    if (!inRange(o.order_date, dates)) return false;
    const s = q.trim().toLowerCase();
    return !s || `${o.client.name ?? ''} ${who(o.client).name} ${o.client.phone ?? ''} ${o.order_no} ${o.products.join(' ')}`.toLowerCase().includes(s);
  }), [rows, q, dates]);
  const week = useMemo(() => visible.filter((o) => !SHIPPED.includes(o.stage) && daysTo(o.due) !== null && daysTo(o.due) <= 6).sort((a, b) => a.due.localeCompare(b.due)), [visible]);
  const inProduction = (rows ?? []).filter((o) => ORDER_STAGES.indexOf(o.stage) < ORDER_STAGES.indexOf('Ready to ship')).length;
  const ready = (rows ?? []).filter((o) => o.stage === 'Ready to ship').length;
  // Created only shows while an order sits there (a won lead's order moves on once its spec is locked)
  const stages = ORDER_STAGES.filter((s) => s !== 'Created' || visible.some((o) => o.stage === s));
  const open = (o) => nav(`/orders/${o.id}`);

  const moveTo = async (orderId, stage) => {
    const o = rows.find((x) => x.id === orderId);
    if (!o || o.stage === stage) return;
    if (stage === 'Dispatched') { say('Open the order and create the shipment: that moves it to Dispatched'); nav(`/orders/${orderId}`); return; }
    try { await api.moveOrder(orderId, { version: o.version, to: stage }); say(`${o.order_no} moved to ${stage}`); load(); }
    catch (e) {
      if (e.code === 'blocked') { say(`Can't move to ${stage} yet: ${e.blockers.map((b) => b.label).join(', ')}`); nav(`/orders/${orderId}`); }
      else if (/reason/.test(e.message)) { const reason = window.prompt(`${e.message}\n\nReason:`); if (reason) { await api.moveOrder(orderId, { version: o.version, to: stage, reason }).catch((x) => say(x.message)); load(); } }
      else say(e.message);
    }
  };

  const table = (list, empty) => (
    <GlassPanel className="ltbl">
      <table>
        <thead><tr><th>Order</th><th>Customer</th><th>Product</th><th>Stage</th><th>Due</th><th>Blocker</th></tr></thead>
        <tbody>
          {list.map((o) => (
            <tr key={o.id} tabIndex={0} onClick={() => open(o)} onKeyDown={(e) => e.key === 'Enter' && open(o)}>
              <td title={o.order_no}><b>{num(o)}</b> <span className="mut">· {o.brand_name ?? o.brand}</span></td>
              <td>{who(o.client).name}</td>
              <td className="lf">{o.products.join(', ') || '—'}</td>
              <td><Pill tone={SHIPPED.includes(o.stage) ? 'ok' : undefined}>{o.stage}</Pill></td>
              <td className={soon(o) ? 'od-soon' : ''}>{dueText(o.due) || '—'}</td>
              <td>{flag(o) ? <Pill tone="reply">{flag(o)}</Pill> : <span className="faint">—</span>}</td>
            </tr>
          ))}
          {rows && list.length === 0 && <tr><td colSpan={6} className="mut">{empty}</td></tr>}
        </tbody>
      </table>
    </GlassPanel>
  );

  return (
    <div className="leads orders">
      <header className="phd gp phd-panel">
        <div className="phd-t">
          <h1 className="ttl">Orders</h1>
          <p className="mut">{rows ? `${inProduction} in production · ${ready} ready to ship · orders start when a lead is won` : 'Loading…'}</p>
        </div>
        <div className="phd-tools">
          <div className="srch">
            <Icon name="search" className="mut" style={{ position: 'absolute', left: 12 }} />
            <input data-search className="inp" aria-label="Search orders" placeholder="Order no., customer or product" value={q}
              onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setQ(''), e.target.blur())} />
          </div>
          <BrandSwitch />
        </div>
      </header>

      <div className="lbar">
        <div className="seg gp" role="tablist" aria-label="Show">
          {TABS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{label}{k === 'week' && week.length > 0 ? ` · ${week.length}` : ''}</button>)}
        </div>
        <DateFilter label="Placed" value={dates} onChange={setDates} />
      </div>

      {rows && rows.length === 0 && (
        <GlassPanel className="empty-card">
          <b>No orders yet</b>
          <span className="mut">Orders start when a lead is won.</span>
          <Button variant="primary" to="/leads">Go to leads</Button>
        </GlassPanel>
      )}
      {tab === 'board' && rows?.length > 0 && (
        <div className="oboard" style={{ gridTemplateColumns: `repeat(${stages.length}, minmax(150px, auto))` }}>
          {stages.map((stage) => {
            const cards = visible.filter((o) => o.stage === stage);
            return (
              <section key={stage} className={`gp ocol${over === stage ? ' over' : ''}`} aria-label={stage}
                onDragOver={(e) => { e.preventDefault(); setOver(stage); }} onDragLeave={() => setOver((x) => (x === stage ? null : x))}
                onDrop={(e) => { e.preventDefault(); setOver(null); moveTo(e.dataTransfer.getData('text/plain'), stage); }}>
                <div className="ocol-h">{stage}<span className="chip">{cards.length}</span></div>
                {cards.map((o) => (
                  <article key={o.id} className={`ocard${o.id === id ? ' sel' : ''}`} draggable tabIndex={0}
                    onDragStart={(e) => e.dataTransfer.setData('text/plain', o.id)} onClick={() => open(o)} onKeyDown={(e) => e.key === 'Enter' && open(o)}>
                    <span className="ocard-top"><span className="mut ocard-no" title={o.order_no}>{num(o)} · {o.brand_name ?? o.brand}</span>{o.due && <b className={soon(o) ? 'od-soon' : ''}>{dueText(o.due)}</b>}</span>
                    <b className="ocard-p">{o.products.map(productName).join(' + ') || 'Order'}</b>
                    <span className="mut">{who(o.client).name}</span>
                    {flag(o) && <Pill tone="reply">{flag(o)}</Pill>}
                  </article>
                ))}
                {cards.length === 0 && <span className="faint ocol-none">Nothing here</span>}
              </section>
            );
          })}
        </div>
      )}
      {tab === 'list' && rows?.length > 0 && table(visible, 'No orders here.')}
      {tab === 'week' && rows?.length > 0 && table(week, 'Nothing is due in the next 7 days.')}
      {id && <OrderDrawer id={id} onClose={() => nav('/orders')} onChanged={() => { load(); }} />}
    </div>
  );
}
