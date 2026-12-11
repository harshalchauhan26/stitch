// The Inbox list and the Home page summary. Read only: built from conversations, leads, orders, payments and dispatches.
import { id, int, todayIso } from '../lib/validate.js';
import { Brand, Client, Conversation, Dispatch, Extraction, Lead, Message, Order, Payment } from '../models/index.js';
import { conversationDto } from './conversations.js';
import { computeGaps } from './gaps.js';
import { rulesCache } from './rules.js';

const byId = (xs) => new Map(xs.map((x) => [String(x._id), x]));
const clientOut = (c) => (c ? { id: c._id, name: c.name, phone: c.phone_e164, city: c.city, country: c.country } : null);
// a ?brand= the caller cannot see answers nothing, like the other lists
function brandFilter(scope, brand) {
  if (!brand) return { ok: true, f: scope.brandFilter() };
  const b = id(brand, 'brand');
  return scope.canSeeBrand(b) ? { ok: true, f: { brand_id: b } } : { ok: false };
}

/**
 * Each chat with its customer, last message, whether the customer is waiting for a reply, the linked lead (open first)
 * and how many chat details wait to be added.
 */
export async function listInbox(scope, { brand, limit, skip } = {}) {
  const { tenantId } = scope;
  const bf = brandFilter(scope, brand);
  if (!bf.ok) return [];
  const convs = await Conversation.find({ tenant_id: tenantId, ...bf.f }).sort({ last_msg_at: -1, _id: -1 })
    .skip(int(skip, 'skip', { min: 0 }) ?? 0).limit(int(limit, 'limit', { min: 1, max: 200 }) ?? 100).lean();
  const convIds = convs.map((c) => c._id);
  const [clients, leads, pending, lasts] = await Promise.all([
    Client.find({ _id: { $in: convs.map((c) => c.client_id) } }).select('name phone_e164 city country').lean(),
    Lead.find({ tenant_id: tenantId, _id: { $in: convs.flatMap((c) => c.lead_links.map((l) => l.lead_id)) } })
      .select('lead_no stage stage_type open_gap_count blocking_gap_count fields.store_visit fields.event_date').lean(),
    Extraction.aggregate([{ $match: { tenant_id: tenantId, conversation_id: { $in: convIds } } }, { $unwind: '$suggestions' },
      { $match: { 'suggestions.status': 'pending' } }, { $group: { _id: '$conversation_id', n: { $sum: 1 } } }]),
    // the last message is stored on the chat; only chats stored before that are looked up (once: the answer is saved)
    Promise.all(convs.map(async (c) => {
      if (c.last_message !== undefined) return c.last_message;
      const m = await Message.findOne({ conversation_id: c._id }).sort({ idx: -1 }).select('text media role').lean();
      const last = m ? { text: m.text ?? null, media: m.media ?? null, role: m.role } : null;
      await Conversation.updateOne({ _id: c._id, last_message: { $exists: false } }, { $set: { last_message: last } });
      return last;
    })),
  ]);
  const client = byId(clients), lead = byId(leads);
  const waiting = new Map(pending.map((p) => [String(p._id), p.n]));
  return convs.map((c, i) => {
    const linked = c.lead_links.map((l) => lead.get(String(l.lead_id))).filter(Boolean);
    const l = linked.find((x) => x.stage_type === 'open') ?? linked[0];
    return {
      ...conversationDto(c),
      client: clientOut(client.get(String(c.client_id))),
      last: lasts[i] ? { text: lasts[i].text, media: lasts[i].media, role: lasts[i].role } : null,
      needs_reply: !!c.last_customer_msg_at && c.last_customer_msg_at >= c.last_msg_at,
      lead: l ? {
        id: l._id, lead_no: l.lead_no, stage: l.stage, stage_type: l.stage_type, open_gap_count: l.open_gap_count ?? 0,
        blocking_gap_count: l.blocking_gap_count ?? 0, store_visit: l.fields?.store_visit ?? null, event_date: l.fields?.event_date ?? null,
      } : null,
      pending: waiting.get(String(c._id)) ?? 0,
    };
  });
}

const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysTo = (iso) => Math.round((Date.parse(iso) - Date.parse(todayIso())) / 86400000);
const inWindow = (iso, from, to) => !!iso && iso >= from && iso <= to;
const ORDER_FLOW = ['Created', 'Spec locked', 'Measurements', 'Production', 'QC approval', 'Ready to ship', 'Dispatched', 'Delivered'];
const before = (stage, mark) => ORDER_FLOW.indexOf(stage) < ORDER_FLOW.indexOf(mark);
// the brand's "payment asked" stage (Awaiting payment / Advance pending); a lead before it, 2 days from its date, is at risk
const paymentStageIdx = (pipeline) => {
  const i = pipeline.findIndex((s) => /awaiting payment|advance pending|payment/i.test(s.name));
  return i >= 0 ? i : pipeline.findIndex((s) => s.type === 'won');
};

/**
 * Home: four counts, the "needs you now" list (6 most urgent) and what is due in the next 7 days.
 * Urgency: a customer waiting for a reply, then payment proof to confirm, chat details to add, store visits asked for,
 * and open chats with missing info; inside each kind the longest waiting first.
 */
export async function homeView(scope, { brand } = {}) {
  const { tenantId } = scope;
  const bf = brandFilter(scope, brand);
  const empty = { counts: { reply: 0, details: 0, due: 0, ready: 0 }, needs: [], due: [] };
  if (!bf.ok) return empty;
  const today = todayIso(), end = addDays(today, 6);
  const [rows, payments, ready, leads, orders, dispatches, brands] = await Promise.all([
    listInbox(scope, { brand, limit: 200 }),
    Payment.find({ tenant_id: tenantId, ...bf.f, status: { $in: ['pending', 'link_sent'] }, $or: [{ proof_url: { $ne: null } }, { transaction_ref: { $ne: null } }] })
      .sort({ updated_at: 1 }).limit(20).lean(),
    Order.countDocuments({ tenant_id: tenantId, ...bf.f, stage: 'Ready to ship' }),
    Lead.find({ tenant_id: tenantId, ...bf.f, stage_type: 'open', $or: ['event_date', 'appointment_date', 'return_date'].map((f) => ({ [`fields.${f}`]: { $gte: today, $lte: end } })) })
      .select('lead_no stage brand_id client_id fields items.product items.removed_at blocking_gap_count').lean(),
    Order.find({ tenant_id: tenantId, ...bf.f, stage: { $nin: ['Dispatched', 'Delivered'] }, $or: [{ 'dates.promised_ship_date': { $gte: today, $lte: end } }, { 'dates.event_date': { $gte: today, $lte: end } }] })
      .select('order_no stage brand_id client_id dates fields blocking_gap_count').lean(),
    Dispatch.find({ tenant_id: tenantId, ...bf.f, status: { $in: ['scheduled', 'picked_up', 'in_transit'] }, $or: [{ dispatch_date: { $gte: today, $lte: end } }, { expected_delivery: { $gte: today, $lte: end } }] }).lean(),
    Brand.find({ tenant_id: tenantId }).select('lead_pipeline').lean(),
  ]);

  // ---- needs you now
  const needs = [];
  const at = (r) => new Date(r.last_msg_at ?? 0).getTime();
  for (const r of [...rows].filter((x) => x.needs_reply).sort((a, b) => at(a) - at(b))) needs.push({ kind: 'reply', ...rowRef(r), reason: r.last?.text || (r.last?.media ? r.last.media[0].toUpperCase() + r.last.media.slice(1) : 'Sent a message') });
  const payClients = byId(await Client.find({ _id: { $in: payments.map((p) => p.client_id) } }).select('name phone_e164 city country').lean());
  const payOrders = byId(await Order.find({ _id: { $in: payments.map((p) => p.order_id).filter(Boolean) } }).select('order_no').lean());
  const payLeads = byId(await Lead.find({ _id: { $in: payments.map((p) => p.lead_id) } }).select('lead_no').lean());
  for (const p of payments) {
    const no = payOrders.get(String(p.order_id))?.order_no ?? payLeads.get(String(p.lead_id))?.lead_no;
    needs.push({ kind: 'payment', payment_id: p._id, lead_id: p.lead_id, brand_id: p.brand_id, client: clientOut(payClients.get(String(p.client_id))), amount: p.amount, record_no: no });
  }
  const seen = new Set(needs.map((n) => String(n.conversation_id)));
  const rest = rows.filter((r) => !seen.has(String(r.id)));
  for (const r of rest.filter((x) => x.pending).sort((a, b) => b.pending - a.pending)) needs.push({ kind: 'details', ...rowRef(r), count: r.pending });
  for (const r of rest.filter((x) => !x.pending && x.lead?.store_visit === 'Requested')) needs.push({ kind: 'visit', ...rowRef(r) });
  const missing = rest.filter((x) => !x.pending && x.lead?.store_visit !== 'Requested' && x.lead?.stage_type === 'open' && (x.lead.open_gap_count || x.lead.blocking_gap_count));
  if (needs.length < 6 && missing.length) {
    // what is missing, for the reason line and the Ask template: blocking first
    const rules = rulesCache(tenantId);
    const ls = byId(await Lead.find({ _id: { $in: missing.map((r) => r.lead.id) } }).lean());
    const cs = byId(await Client.find({ _id: { $in: [...ls.values()].map((l) => l.client_id) } }).lean());
    for (const r of missing.slice(0, 6 - needs.length)) {
      const l = ls.get(String(r.lead.id));
      if (!l) continue;
      const gaps = computeGaps({ recordType: 'lead', stage: l.stage, lead: l, client: cs.get(String(l.client_id)) }, await rules(l.brand_id))
        .sort((a, b) => (a.level === 'blocking' ? -1 : 0) - (b.level === 'blocking' ? -1 : 0));
      if (gaps.length) needs.push({ kind: 'missing', ...rowRef(r), gaps: gaps.slice(0, 3).map((g) => ({ field: g.field, scope: g.scope, label: g.label, item_id: g.item_id ?? null })) });
    }
  }

  // ---- due in the next 7 days
  const pipelines = byId(brands);
  const due = [];
  const clientIds = [...leads.map((l) => l.client_id), ...orders.map((o) => o.client_id), ...dispatches.map((d) => d.client_id)];
  const dueClients = byId(await Client.find({ _id: { $in: clientIds } }).select('name phone_e164 city country').lean());
  const dispOrders = byId(await Order.find({ _id: { $in: dispatches.map((d) => d.order_id) } }).select('order_no stage').lean());
  const push = (date, what, rec, state, link) => due.push({ date, what, client: clientOut(dueClients.get(String(rec.client_id))), brand_id: rec.brand_id, state, link });
  for (const l of leads) {
    const f = l.fields ?? {}, product = l.items?.find((i) => !i.removed_at)?.product;
    if (inWindow(f.appointment_date, today, end)) push(f.appointment_date, f.store_visit ? 'Store try-on' : 'Appointment', l, 'waiting', `/leads/${l._id}`);
    if (inWindow(f.return_date, today, end)) push(f.return_date, 'Garment return pick-up', l, 'waiting', `/leads/${l._id}`);
    if (inWindow(f.event_date, today, end)) {
      // at risk: 2 days or less AND (not yet at the payment stage OR required details missing); at the payment stage it waits on the customer
      const pipe = pipelines.get(String(l.brand_id))?.lead_pipeline ?? [];
      const at = pipe.findIndex((s) => s.name === l.stage), pay = paymentStageIdx(pipe);
      const state = daysTo(f.event_date) <= 2 && (at < pay || l.blocking_gap_count > 0) ? 'at_risk' : at === pay ? 'waiting' : 'on_track';
      push(f.event_date, product ?? f.occasion_type ?? 'Order', l, state, `/leads/${l._id}`);
    }
  }
  const scheduled = new Set(dispatches.map((d) => String(d.order_id)));
  for (const o of orders) {
    const d = o.dates ?? {};
    if (inWindow(d.promised_ship_date, today, end) && !scheduled.has(String(o._id))) push(d.promised_ship_date, `Ship order ${o.order_no}`, o, daysTo(d.promised_ship_date) <= 2 && before(o.stage, 'Ready to ship') ? 'at_risk' : 'on_track', `/orders/${o._id}`);
    if (inWindow(d.event_date, today, end)) push(d.event_date, `Deliver order ${o.order_no}`, o, daysTo(d.event_date) <= 2 && (before(o.stage, 'Ready to ship') || o.blocking_gap_count > 0) ? 'at_risk' : 'on_track', `/orders/${o._id}`);
  }
  for (const d of dispatches) {
    const o = dispOrders.get(String(d.order_id));
    if (d.status === 'scheduled' && inWindow(d.dispatch_date, today, end)) push(d.dispatch_date, `Dispatch order ${o?.order_no ?? ''}`.trim(), d, d.late || (daysTo(d.dispatch_date) <= 2 && o && before(o.stage, 'Ready to ship')) ? 'at_risk' : 'on_track', '/dispatches');
    else if (inWindow(d.expected_delivery, today, end)) push(d.expected_delivery, d.ship_to?.city ? `Deliver to ${d.ship_to.city}` : `Deliver order ${o?.order_no ?? ''}`.trim(), d, d.late ? 'at_risk' : 'on_track', '/dispatches');
  }
  due.sort((a, b) => a.date.localeCompare(b.date) || (a.state === 'at_risk' ? -1 : 0) - (b.state === 'at_risk' ? -1 : 0));

  return {
    counts: { reply: rows.filter((r) => r.needs_reply).length, details: rows.reduce((n, r) => n + r.pending, 0), due: due.length, ready },
    needs: needs.slice(0, 6),
    due: due.slice(0, 20),
  };
}

function rowRef(r) {
  return { conversation_id: r.id, lead_id: r.lead?.id ?? null, brand_id: r.brand_id, client: r.client, last: r.last?.text ?? null };
}

// ---- the Leads list: what to do next on each lead, and the row's value, date and product
const SIZE = /size/i;
const NOT_A_PRODUCT = /^customer sent/i;                // a placeholder the chat reader once wrote for images; never shown as a product

/** The lead's value: the quote if there is one, else its item prices. Null when nothing is priced. */
export function leadValue(l) {
  if (l.fields?.quote_amount != null) return l.fields.quote_amount;
  const live = (l.items ?? []).filter((i) => !i.removed_at && i.unit_price != null);
  return live.length ? live.reduce((n, i) => n + i.unit_price * (i.quantity ?? 1), 0) : null;
}
export const neededBy = (l) => l.fields?.event_date ?? l.fields?.delivery_deadline ?? null;
export const lookingFor = (l) => (l.items ?? []).filter((i) => !i.removed_at && !NOT_A_PRODUCT.test(i.product)).map((i) => i.product);

/**
 * One next step per open lead, first match wins: a customer message with no answer -> reply; chat details waiting -> details;
 * no needed-by date, size or city -> ask; Customising with a price -> quote; Awaiting payment -> payment. Null: nothing to do.
 */
export async function nextSteps(tenantId, leads, clients) {
  const open = leads.filter((l) => l.stage_type === 'open');
  const ids = open.map((l) => l._id);
  const [convs, pending] = await Promise.all([
    Conversation.find({ tenant_id: tenantId, 'lead_links.lead_id': { $in: ids } }).select('lead_links last_customer_msg_at last_msg_at').lean(),
    Extraction.aggregate([{ $match: { tenant_id: tenantId, lead_id: { $in: ids } } }, { $unwind: '$suggestions' },
      { $match: { 'suggestions.status': 'pending' } }, { $group: { _id: '$lead_id' } }]),
  ]);
  const waiting = new Set(convs.filter((c) => c.last_customer_msg_at && c.last_customer_msg_at >= c.last_msg_at).flatMap((c) => c.lead_links.map((x) => String(x.lead_id))));
  const toAdd = new Set(pending.map((p) => String(p._id)));
  const rules = rulesCache(tenantId);
  const out = new Map();
  for (const l of open) {
    const k = String(l._id), client = clients.get(String(l.client_id));
    let step = null;
    if (waiting.has(k)) step = 'reply';
    else if (toAdd.has(k)) step = 'details';
    else if (!neededBy(l) || !client?.city
      || computeGaps({ recordType: 'lead', stage: l.stage, lead: l, client }, await rules(l.brand_id)).some((g) => SIZE.test(g.field))) step = 'ask';
    else if (/customi[sz]/i.test(l.stage) && leadValue(l) != null) step = 'quote';
    else if (/awaiting payment|advance pending/i.test(l.stage)) step = 'payment';
    out.set(k, step);
  }
  return out;
}
