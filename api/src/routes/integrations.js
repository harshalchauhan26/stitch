// Products, brand webhooks, the outbox, team e-mails and in-app notifications
import crypto from 'node:crypto';
import { Router } from 'express';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { bool, id, int, str } from '../lib/validate.js';
import { ApiKey, Brand, Client, Conversation, Extraction, FieldDef, MailOutbox, Notification, Outbox, Product, User, WebhookDelivery, WebhookEndpoint } from '../models/index.js';
import { syncProducts } from '../services/productSync.js';
import { loopBrands } from '../services/shopify.js';
import { pingEndpoint } from '../services/webhooks.js';
import { requireBrand, requireRole } from '../services/scope.js';
import { hashKey } from './gms.js';

export const integrationsRouter = Router();

// ---------- API keys (admins): what another system (GMS) reads Stitch with ----------
const keyDto = (k, users = new Map()) => ({
  id: k._id, name: k.name, hint: k.hint, brand_ids: k.brand_ids, expires_at: k.expires_at, created_at: k.created_at,
  created_by: users.get(String(k.created_by)) ?? null, revoked_at: k.revoked_at, revoked_by: users.get(String(k.revoked_by)) ?? null,
  last_used_at: k.last_used_at, uses: k.uses,
  status: k.revoked_at ? 'revoked' : k.expires_at && k.expires_at <= new Date() ? 'expired' : 'active',
});
integrationsRouter.get('/api-keys', async (req, res) => {
  requireRole(req.scope, 'admin');
  const keys = await ApiKey.find({ tenant_id: req.scope.tenantId }).sort({ created_at: -1 }).lean();
  const users = new Map((await User.find({ _id: { $in: keys.flatMap((k) => [k.created_by, k.revoked_by]).filter(Boolean) } }).select('name').lean()).map((u) => [String(u._id), u.name]));
  res.json(keys.map((k) => keyDto(k, users)));
});
integrationsRouter.post('/api-keys', async (req, res) => {
  requireRole(req.scope, 'admin');
  const name = str(req.body?.name, 'Name', { required: true, max: 80 });
  const brandIds = [...new Set((Array.isArray(req.body?.brand_ids) ? req.body.brand_ids : []).map((b) => String(id(b, 'brand'))))];
  if (brandIds.length && (await Brand.countDocuments({ _id: { $in: brandIds }, tenant_id: req.scope.tenantId })) !== brandIds.length) throw badRequest('One of the brands is not yours');
  const on = str(req.body?.expires_on, 'Expiry date', { max: 10 });
  if (on && !/^\d{4}-\d{2}-\d{2}$/.test(on)) throw badRequest('Expiry date must look like 2027-06-30');
  const expires = on ? new Date(`${on}T23:59:59+05:30`) : null;               // the end of that day, India time
  if (expires && expires <= new Date()) throw badRequest('The expiry date has already passed');
  const key = `stk_${crypto.randomBytes(24).toString('base64url')}`;
  const k = await ApiKey.create({ tenant_id: req.scope.tenantId, name, hash: hashKey(key), hint: key.slice(-4), brand_ids: brandIds, expires_at: expires, created_by: req.scope.user._id });
  res.status(201).json({ ...keyDto(k.toObject(), new Map([[String(req.scope.user._id), req.scope.user.name]])), key });   // the only time the key is sent
});
integrationsRouter.post('/api-keys/:id/revoke', async (req, res) => {
  requireRole(req.scope, 'admin');
  const k = await ApiKey.findOneAndUpdate({ _id: id(req.params.id), tenant_id: req.scope.tenantId, revoked_at: null }, { $set: { revoked_at: new Date(), revoked_by: req.scope.user._id } }, { new: true }).lean();
  if (!k) throw notFound('Active API key');
  res.json(keyDto(k));
});

// ---------- products (the brand's catalogue) ----------
const productDto = (p) => ({
  id: p._id, brand_id: p.brand_id, sku: p.sku, name: p.name, category: p.category, base_price: p.base_price, currency: p.currency,
  customisable_fields: p.customisable_fields, lead_time_days: p.lead_time_days, images: p.images, sizes: p.sizes ?? [], handle: p.handle, url: p.url, active: p.active,
  shopify: !!p.shopify_product_id,                       // true = comes from Shopify (the screen shows it read-only)
});

async function productInput(tenantId, body, partial) {
  const out = {};
  if (!partial || body.sku !== undefined) out.sku = str(body.sku, 'SKU', { required: true, max: 60 }).toUpperCase();
  if (!partial || body.name !== undefined) out.name = str(body.name, 'Name', { required: true, max: 200 });
  if (body.category !== undefined) out.category = str(body.category, 'Category', { max: 80 });
  if (body.base_price !== undefined) out.base_price = int(body.base_price, 'Base price (smallest unit)', { min: 0 });
  if (body.lead_time_days !== undefined) out.lead_time_days = int(body.lead_time_days, 'Lead time', { min: 0, max: 365 });
  if (body.sizes !== undefined) out.sizes = [...new Set((Array.isArray(body.sizes) ? body.sizes : []).map((v) => str(v, 'size', { max: 30 })).filter(Boolean))].slice(0, 30);
  if (body.images !== undefined) out.images = (Array.isArray(body.images) ? body.images : []).map((u) => str(u, 'image', { max: 1000 })).filter(Boolean);
  if (body.customisable_fields !== undefined) {
    const keys = Array.isArray(body.customisable_fields) ? body.customisable_fields.map(String) : [];
    const known = await FieldDef.countDocuments({ tenant_id: tenantId, key: { $in: keys }, scope: 'item' });
    if (known !== new Set(keys).size) throw badRequest('customisable_fields must be item fields from the catalogue');
    out.customisable_fields = [...new Set(keys)];
  }
  return out;
}

integrationsRouter.get('/products', async (req, res) => {
  const filter = { tenant_id: req.scope.tenantId, ...req.scope.brandFilter() };
  if (req.query.brand) { const b = id(req.query.brand, 'brand'); requireBrand(req.scope, b); filter.brand_id = b; }
  if (req.query.active !== 'all') filter.active = true;
  const q = str(req.query.q, 'q', { max: 100 });
  if (q) { const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); filter.$or = [{ name: rx }, { sku: rx }]; }
  // products customers asked about this month first (most chats first), then the rest A to Z; 500 at most
  const asked = await askedThisMonth(req.scope.tenantId);
  const top = asked.size ? await Product.find({ ...filter, _id: { $in: [...asked.keys()].filter((k) => /^[a-f0-9]{24}$/.test(k)) } }).lean() : [];
  top.sort((a, b) => asked.get(String(b._id)) - asked.get(String(a._id)) || a.name.localeCompare(b.name));
  const rest = await Product.find({ ...filter, _id: { $nin: top.map((p) => p._id) } }).sort({ name: 1 }).limit(Math.max(0, 500 - top.length)).lean();
  res.json([...top, ...rest].map((p) => ({ ...productDto(p), asked: asked.get(String(p._id)) ?? 0 })));
});

// the chat reader's product matches (an "add this product" suggestion naming the catalogue product), counted once per chat
const monthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); };
async function askedThisMonth(tenantId) {
  const rows = await Extraction.aggregate([
    { $match: { tenant_id: tenantId, created_at: { $gte: monthStart() }, 'suggestions.scope': 'new_item' } },
    { $unwind: '$suggestions' },
    { $match: { 'suggestions.scope': 'new_item', 'suggestions.value.product_id': { $ne: null } } },
    { $group: { _id: '$suggestions.value.product_id', chats: { $addToSet: '$conversation_id' } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.chats.length]));
}

// the latest chats that asked about one product: who, when, and the words
integrationsRouter.get('/products/:id/chats', async (req, res) => {
  const p = await Product.findOne({ _id: id(req.params.id), tenant_id: req.scope.tenantId }).lean();
  if (!p || !req.scope.canSeeBrand(p.brand_id)) throw notFound('Product');
  const pid = String(p._id);
  const runs = await Extraction.find({ tenant_id: req.scope.tenantId, 'suggestions.value.product_id': pid }).sort({ created_at: -1 }).limit(60)
    .select('conversation_id created_at suggestions').lean();
  const seen = new Map();
  for (const r of runs) {
    if (seen.has(String(r.conversation_id))) continue;
    const s = r.suggestions.find((x) => x.scope === 'new_item' && String(x.value?.product_id) === pid);
    if (s) seen.set(String(r.conversation_id), { conversation_id: r.conversation_id, at: r.created_at, evidence: s.evidence ?? null });
    if (seen.size >= 8) break;
  }
  const convs = await Conversation.find({ _id: { $in: [...seen.keys()] }, tenant_id: req.scope.tenantId }).select('client_id').lean();
  const clients = new Map((await Client.find({ _id: { $in: convs.map((c) => c.client_id) } }).select('name phone_e164 city').lean()).map((c) => [String(c._id), c]));
  const clientOf = new Map(convs.map((c) => [String(c._id), clients.get(String(c.client_id))]));
  res.json([...seen.values()].map((x) => { const c = clientOf.get(String(x.conversation_id)); return { ...x, client: c ? { name: c.name ?? null, phone: c.phone_e164, city: c.city ?? null } : null }; }));
});

integrationsRouter.post('/products', async (req, res) => {
  requireRole(req.scope, 'admin', 'pod_lead');
  const brandId = id(req.body.brand_id, 'brand_id');
  requireBrand(req.scope, brandId);
  const brand = await Brand.findOne({ _id: brandId, tenant_id: req.scope.tenantId }).lean();
  if (!brand) throw notFound('Brand');
  const input = await productInput(req.scope.tenantId, req.body, false);
  if (await Product.exists({ tenant_id: req.scope.tenantId, brand_id: brandId, sku: input.sku })) throw conflict(`SKU ${input.sku} already exists for ${brand.name}`, { code: 'duplicate_sku' });
  const p = await Product.create({ tenant_id: req.scope.tenantId, brand_id: brandId, currency: brand.defaults?.currency ?? 'INR', ...input });
  res.status(201).json(productDto(p));
});

integrationsRouter.patch('/products/:id', async (req, res) => {
  requireRole(req.scope, 'admin', 'pod_lead');
  const p = await Product.findOne({ _id: id(req.params.id), tenant_id: req.scope.tenantId });
  if (!p || !req.scope.canSeeBrand(p.brand_id)) throw notFound('Product');
  const input = await productInput(req.scope.tenantId, req.body, true);
  // Shopify owns synced products: the next sync would overwrite these fields. Stitch-only details stay editable.
  if (p.shopify_product_id && (['sku', 'name', 'category', 'base_price', 'images'].some((k) => k in input) || req.body.active !== undefined)) {
    throw conflict('This product comes from Shopify, so its name, SKU, price and status are changed in Shopify and picked up by the next sync', { code: 'shopify_managed' });
  }
  if (input.sku && input.sku !== p.sku && await Product.exists({ tenant_id: req.scope.tenantId, brand_id: p.brand_id, sku: input.sku })) throw conflict(`SKU ${input.sku} already exists`, { code: 'duplicate_sku' });
  Object.assign(p, input);
  if (req.body.active !== undefined) p.active = bool(req.body.active, 'active');
  await p.save();
  res.json(productDto(p));
});

// Pull the brand's Shopify products into the catalogue. 503 shopify_not_connected until
// SHOPIFY_<CODE>_DOMAIN and SHOPIFY_<CODE>_TOKEN are set.
// Loop's brand list for the Products page picker; brands: null when LOOP_API_KEY is not set
integrationsRouter.get('/loop/brands', async (req, res) => {
  requireRole(req.scope, 'admin');
  res.json({ brands: await loopBrands() });
});

integrationsRouter.post('/brands/:id/products/sync', async (req, res) => {
  requireRole(req.scope, 'admin', 'pod_lead');
  res.json(await syncProducts(req.scope, id(req.params.id)));
});

// ---------- webhooks (admin) ----------
const endpointDto = (e, secret) => ({ id: e._id, brand_id: e.brand_id, url: e.url, events: e.events, include_pii: e.include_pii, active: e.active, created_at: e.created_at, ...(secret ? { secret } : {}) });

function webhookUrl(v) {
  const url = str(v, 'url', { required: true, max: 1000 });
  let u;
  try { u = new URL(url); } catch { throw badRequest('url must be a full link, e.g. https://example.com/stitch'); }
  if (u.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && u.protocol === 'http:')) throw badRequest('Webhook links must use https');
  return url;
}

integrationsRouter.get('/brands/:id/webhooks', async (req, res) => {
  requireRole(req.scope, 'admin');
  const list = await WebhookEndpoint.find({ tenant_id: req.scope.tenantId, brand_id: id(req.params.id) }).sort({ created_at: 1 }).lean();
  res.json(list.map((e) => endpointDto(e)));
});

// the secret is shown once, at creation (and when rotated); the brand uses it to check X-Stitch-Signature
integrationsRouter.post('/brands/:id/webhooks', async (req, res) => {
  requireRole(req.scope, 'admin');
  const brand = await Brand.findOne({ _id: id(req.params.id), tenant_id: req.scope.tenantId }).lean();
  if (!brand) throw notFound('Brand');
  const secret = crypto.randomBytes(32).toString('hex');
  const e = await WebhookEndpoint.create({
    tenant_id: req.scope.tenantId, brand_id: brand._id, url: webhookUrl(req.body.url), secret, events: ['order.created'],
    include_pii: bool(req.body.include_pii, 'include_pii') ?? false, created_by: req.scope.user._id,
  });
  res.status(201).json(endpointDto(e, secret));
});

integrationsRouter.patch('/webhooks/:id', async (req, res) => {
  requireRole(req.scope, 'admin');
  const e = await WebhookEndpoint.findOne({ _id: id(req.params.id), tenant_id: req.scope.tenantId });
  if (!e) throw notFound('Webhook');
  if (req.body.url !== undefined) e.url = webhookUrl(req.body.url);
  if (req.body.active !== undefined) e.active = bool(req.body.active, 'active');
  if (req.body.include_pii !== undefined) e.include_pii = bool(req.body.include_pii, 'include_pii');
  let secret = null;
  if (req.body.rotate_secret === true) { secret = crypto.randomBytes(32).toString('hex'); e.secret = secret; }
  await e.save();
  res.json(endpointDto(e, secret));
});

integrationsRouter.post('/webhooks/:id/test', async (req, res) => {
  requireRole(req.scope, 'admin');
  const e = await WebhookEndpoint.findOne({ _id: id(req.params.id), tenant_id: req.scope.tenantId }).lean();
  if (!e) throw notFound('Webhook');
  res.json(await pingEndpoint(e));
});

integrationsRouter.get('/webhooks/:id/deliveries', async (req, res) => {
  requireRole(req.scope, 'admin');
  const list = await WebhookDelivery.find({ tenant_id: req.scope.tenantId, endpoint_id: id(req.params.id) }).sort({ request_at: -1 }).limit(100).lean();
  res.json(list.map((d) => ({ id: d._id, outbox_id: d.outbox_id, attempt: d.attempt, request_at: d.request_at, status_code: d.status_code, duration_ms: d.duration_ms, error: d.error, response_snippet: d.response_snippet })));
});

integrationsRouter.get('/outbox', async (req, res) => {
  requireRole(req.scope, 'admin');
  const filter = { tenant_id: req.scope.tenantId };
  if (req.query.status) filter.status = String(req.query.status);
  const list = await Outbox.find(filter).sort({ created_at: -1 }).limit(100).lean();
  res.json(list.map((o) => ({ id: o._id, event: o.event, event_id: o.event_id, brand_id: o.brand_id, status: o.status, attempts: o.attempts, next_attempt_at: o.next_attempt_at, last_error: o.last_error, order_no: o.payload?.order?.order_no ?? null, created_at: o.created_at })));
});

integrationsRouter.post('/outbox/:id/redeliver', async (req, res) => {
  requireRole(req.scope, 'admin');
  const o = await Outbox.findOneAndUpdate({ _id: id(req.params.id), tenant_id: req.scope.tenantId, status: { $in: ['failed', 'done'] } },
    { $set: { status: 'pending', attempts: 0, next_attempt_at: new Date(), last_error: null, redeliver_from: new Date() } }, { returnDocument: 'after' }).lean();
  if (!o) throw notFound('Failed or delivered event');
  const { kickWebhooks } = await import('../services/webhooks.js');
  kickWebhooks();
  res.json({ id: o._id, status: o.status });
});

// ---------- e-mails to the team (admin, docs/MAILER.md) ----------
integrationsRouter.get('/mail', async (req, res) => {
  requireRole(req.scope, 'admin');
  const filter = { tenant_id: req.scope.tenantId };
  if (req.query.status) filter.status = String(req.query.status);
  if (req.query.type) filter.type = String(req.query.type);
  const list = await MailOutbox.find(filter).sort({ created_at: -1 }).limit(100).lean();
  res.json(list.map((m) => ({ id: m._id, type: m.type, to: m.to, subject: m.subject, body: m.body, status: m.status, attempts: m.attempts, next_attempt_at: m.next_attempt_at, sent_at: m.sent_at, last_error: m.last_error, label: m.ref?.label ?? null, created_at: m.created_at, brand_id: m.brand_id ?? null,
    // an alert: how often it repeated within 24 hours (one e-mail), the latest reason, and when it was resolved
    alert: m.type.startsWith('alert.') ? { count: m.ref?.count ?? 1, detail: m.ref?.detail ?? null, first_at: m.ref?.first_at ?? m.created_at, last_at: m.ref?.last_at ?? m.created_at, resolved_at: m.ref?.resolved_at ?? null } : null })));
});

integrationsRouter.post('/mail/:id/retry', async (req, res) => {
  requireRole(req.scope, 'admin');
  const m = await MailOutbox.findOneAndUpdate({ _id: id(req.params.id), tenant_id: req.scope.tenantId, status: 'failed' },
    { $set: { status: 'pending', attempts: 0, next_attempt_at: new Date(), last_error: null } }, { returnDocument: 'after' }).lean();
  if (!m) throw notFound('Failed e-mail');
  const { kickMail } = await import('../services/mail.js');
  kickMail();
  res.json({ id: m._id, status: m.status });
});

// ---------- notifications ----------
integrationsRouter.get('/notifications', async (req, res) => {
  const filter = { tenant_id: req.scope.tenantId, user_id: req.scope.user._id, ...(req.query.unread ? { read_at: null } : {}) };
  const list = await Notification.find(filter).sort({ created_at: -1 }).limit(100).lean();
  res.json(list.map((n) => ({ id: n._id, type: n.type, title: n.title, link: n.link, read_at: n.read_at, created_at: n.created_at })));
});
integrationsRouter.post('/notifications/:id/read', async (req, res) => {
  await Notification.updateOne({ _id: id(req.params.id), tenant_id: req.scope.tenantId, user_id: req.scope.user._id }, { $set: { read_at: new Date() } });
  res.status(204).end();
});
integrationsRouter.post('/notifications/read-all', async (req, res) => {
  await Notification.updateMany({ tenant_id: req.scope.tenantId, user_id: req.scope.user._id, read_at: null }, { $set: { read_at: new Date() } });
  res.status(204).end();
});
