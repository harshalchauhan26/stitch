// Orders and payments
import { Router } from 'express';
import { ORDER_PATHS } from '../catalogue.js';
import { ORDER_STAGES, PAYMENT_STATUSES } from '../lib/constants.js';
import { badRequest } from '../lib/errors.js';
import { id, int, isoDate, localToDate, oneOf, str } from '../lib/validate.js';
import { Brand, Client, Customisation, Order, OrderEvent, Payment, User } from '../models/index.js';
import { clientDto } from '../services/clients.js';
import { eventDto, writeEvent } from '../services/events.js';
import { getLead } from '../services/leads.js';
import { getOrder, moveOrderStage, orderGaps, updateOrder } from '../services/orders.js';
import { blockersForMove } from '../services/gaps.js';
import { addLeadPayment, addOrderPayment, paymentDto, updatePayment } from '../services/payments.js';
import { loadBrandRules } from '../services/rules.js';

export const ordersRouter = Router();
const byId = (list) => new Map(list.map((x) => [String(x._id), x]));
const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

async function orderView(scope, order) {
  const [client, brand, owner, payments, custom, rb] = await Promise.all([
    Client.findById(order.client_id).lean(), Brand.findById(order.brand_id).select('code name').lean(), User.findById(order.owner_id).select('name initials').lean(),
    Payment.find({ order_id: order._id }).sort({ created_at: 1 }).lean(),
    Customisation.find({ _id: { $in: order.items.flatMap((i) => [i.current_spec_id, i.current_measurements_id]).filter(Boolean) } }).lean(),
    loadBrandRules(scope.tenantId, order.brand_id),
  ]);
  const cmap = byId(custom);
  const cdto = (c) => c && { id: c._id, version: c.version, values: c.values, status: c.status, signed_off: c.signed_off, reason: c.reason, created_at: c.created_at };
  const gaps = await orderGaps(order, null, rb);
  const seen = new Set();
  return {
    id: order._id, order_no: order.order_no, order_date: order.order_date, stage: order.stage, version: order.version, lead_id: order.lead_id,
    brand: { id: brand._id, code: brand.code, name: brand.name }, owner: owner && { id: owner._id, name: owner.name, initials: owner.initials }, client: clientDto(client),
    currency: order.currency, amounts: order.amounts, dates: order.dates, addresses: order.addresses, production: order.production, qc: order.qc, fields: order.fields,
    items: order.items.map((i) => ({
      id: i._id, product: i.product_name, product_id: i.product_id, quantity: i.quantity, unit_price: i.unit_price, line_total: i.line_total, wearer: i.wearer,
      spec: cdto(cmap.get(String(i.current_spec_id))), measurements: cdto(cmap.get(String(i.current_measurements_id))),
    })),
    payments: payments.map(paymentDto),
    gaps, open_gap_count: gaps.length, blocking_gap_count: gaps.filter((g) => g.level === 'blocking').length,
    layout: ORDER_STAGES.map((stage) => ({
      stage,
      fields: rb.rules.order.filter((r) => r.stage === stage && !seen.has(r.field) && seen.add(r.field)).map((r) => {
        const d = rb.defs.get(r.field);
        return d && { key: d.key, label: d.label, type: d.type, options: d.options ?? null, level: r.level, computed: d.computed, value: getPath(order, ORDER_PATHS[d.key] ?? `fields.${d.key}`) ?? null };
      }).filter(Boolean),
    })),
    created_at: order.created_at, updated_at: order.updated_at,
  };
}
const view = async (req, orderId) => orderView(req.scope, await getOrder(req.scope, orderId));

ordersRouter.get('/orders', async (req, res) => {
  const q = req.query;
  const filter = { tenant_id: req.scope.tenantId, ...req.scope.brandFilter() };
  if (q.brand) { const b = id(q.brand, 'brand'); if (!req.scope.canSeeBrand(b)) return res.json({ total: 0, orders: [] }); filter.brand_id = b; }
  if (q.stage) filter.stage = oneOf(q.stage, 'stage', ORDER_STAGES);
  if (q.owner) filter.owner_id = q.owner === 'me' ? req.scope.user._id : id(q.owner, 'owner');
  if (q.from || q.to) filter.order_date = { ...(q.from ? { $gte: isoDate(q.from, 'from') } : {}), ...(q.to ? { $lte: isoDate(q.to, 'to') } : {}) };
  const search = str(q.q, 'q', { max: 60 });
  if (search) filter.order_no = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const limit = int(q.limit, 'limit', { min: 1, max: 200 }) ?? 50, skip = int(q.skip, 'skip', { min: 0 }) ?? 0;
  const [total, orders] = await Promise.all([Order.countDocuments(filter), Order.find(filter).sort({ order_date: -1, _id: -1 }).skip(skip).limit(limit).lean()]);
  const [clients, brands] = await Promise.all([
    Client.find({ _id: { $in: orders.map((o) => o.client_id) } }).lean(),
    Brand.find({ _id: { $in: orders.map((o) => o.brand_id) } }).select('code name').lean(),
  ]).then((xs) => xs.map(byId));
  const rules = new Map(await Promise.all([...new Set(orders.map((o) => String(o.brand_id)))].map(async (b) => [b, await loadBrandRules(req.scope.tenantId, b)])));
  // the one thing holding the card: what would stop the move to the next stage (the same check the move makes), else a balance at Ready to ship
  const blocker = (o, client) => {
    const next = ORDER_STAGES[ORDER_STAGES.indexOf(o.stage) + 1];
    const g = next && blockersForMove({ recordType: 'order', stage: o.stage, order: o, client }, rules.get(String(o.brand_id)), next)[0];
    return g ? { field: g.field, label: g.label } : o.stage === 'Ready to ship' && o.amounts.balance_due > 0 ? { field: 'balance_payment', label: 'Balance due' } : null;
  };
  res.json({
    total, orders: orders.map((o) => ({
      id: o._id, order_no: o.order_no, order_date: o.order_date, stage: o.stage, version: o.version, brand: brands.get(String(o.brand_id))?.code, brand_name: brands.get(String(o.brand_id))?.name,
      client: { id: o.client_id, name: clients.get(String(o.client_id))?.name ?? null, phone: clients.get(String(o.client_id))?.phone_e164, city: clients.get(String(o.client_id))?.city ?? null },
      currency: o.currency, total: o.amounts.total, paid: o.amounts.paid, balance_due: o.amounts.balance_due, event_date: o.dates.event_date, country: o.fields?.country ?? null,
      ship_to: o.addresses?.verified_shipping ?? o.addresses?.delivery ?? null, dispatch_check: o.dispatch_check ?? {},
      due: o.dates.promised_ship_date ?? o.dates.delivery_deadline ?? o.dates.event_date ?? null, blocker: blocker(o, clients.get(String(o.client_id))),
      products: o.items.map((i) => i.product_name), open_gap_count: o.open_gap_count, blocking_gap_count: o.blocking_gap_count,
    })),
  });
});

ordersRouter.get('/orders/:id', async (req, res) => res.json(await view(req, req.params.id)));
ordersRouter.patch('/orders/:id', async (req, res) => { const r = await updateOrder(req.scope, req.params.id, req.body); res.json({ ...(await view(req, req.params.id)), changed: r.changed }); });
// the Dispatch checklist's own ticks and the booked courier: { invoice?, packed?, courier_booked?, courier?, awb?, tracking_link? }
const CHECKS = { invoice: 'Invoice attached', packed: 'Packed with dust bag & tags', courier_booked: 'Courier booked' };
ordersRouter.patch('/orders/:id/dispatch-check', async (req, res) => {
  const order = await getOrder(req.scope, req.params.id);
  if (['Dispatched', 'Delivered'].includes(order.stage)) throw badRequest('This order has already left');
  const b = req.body ?? {}, set = {}, changes = [];
  for (const k of Object.keys(CHECKS)) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== 'boolean') throw badRequest(`${k}: true or false`);
    if (b[k] !== !!order.dispatch_check?.[k]) { set[`dispatch_check.${k}`] = b[k]; changes.push({ field: CHECKS[k], scope: 'order', old: !!order.dispatch_check?.[k], new: b[k] }); }
  }
  for (const [k, max] of [['courier', 80], ['awb', 60], ['tracking_link', 1000]]) {
    if (b[k] === undefined) continue;
    const v = str(b[k], k, { max }) ?? null;
    set[`dispatch_check.${k}`] = k === 'awb' ? v?.toUpperCase() ?? null : v;
  }
  if (Object.keys(set).length) {
    await Order.updateOne({ _id: order._id, tenant_id: req.scope.tenantId }, { $set: set });
    if (changes.length) await writeEvent(null, req.scope, 'order', order, { type: 'dispatch.checklist', changes });
  }
  res.json((await Order.findById(order._id).select('dispatch_check').lean()).dispatch_check);
});
ordersRouter.post('/orders/:id/stage', async (req, res) => { await moveOrderStage(req.scope, req.params.id, req.body); res.json(await view(req, req.params.id)); });

ordersRouter.get('/orders/:id/events', async (req, res) => {
  const order = await getOrder(req.scope, req.params.id);
  const events = await OrderEvent.find({ tenant_id: req.scope.tenantId, order_id: order._id }).sort({ at: -1, _id: -1 }).limit(int(req.query.limit, 'limit', { min: 1, max: 500 }) ?? 100).lean();
  res.json(events.map(eventDto));
});

// ---------- payments ----------
ordersRouter.get('/leads/:id/payments', async (req, res) => {
  const lead = await getLead(req.scope, req.params.id);
  res.json((await Payment.find({ lead_id: lead._id }).sort({ created_at: 1 }).lean()).map(paymentDto));
});
ordersRouter.post('/leads/:id/payments', async (req, res) => res.status(201).json(paymentDto(await addLeadPayment(req.scope, req.params.id, req.body))));
ordersRouter.post('/orders/:id/payments', async (req, res) => res.status(201).json(paymentDto(await addOrderPayment(req.scope, req.params.id, req.body))));
ordersRouter.patch('/payments/:id', async (req, res) => res.json(paymentDto(await updatePayment(req.scope, req.params.id, req.body))));

ordersRouter.get('/payments', async (req, res) => {
  const q = req.query;
  const filter = { tenant_id: req.scope.tenantId, ...req.scope.brandFilter() };
  if (q.status) filter.status = oneOf(q.status, 'status', PAYMENT_STATUSES);
  // whole business days (IST by default), not UTC days
  if (q.from || q.to) filter.received_at = { ...(q.from ? { $gte: localToDate(`${isoDate(q.from, 'from')}T00:00:00`) } : {}), ...(q.to ? { $lt: new Date(localToDate(`${isoDate(q.to, 'to')}T00:00:00`).getTime() + 86400000) } : {}) };
  const limit = int(q.limit, 'limit', { min: 1, max: 500 }) ?? 100;
  res.json((await Payment.find(filter).sort({ created_at: -1 }).limit(limit).lean()).map(paymentDto));
});
