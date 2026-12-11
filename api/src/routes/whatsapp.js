// WhatsApp webhooks (services/whatsappInbound.js). Mounted before the login check: Meta and PayPerWA cannot sign in, so they
// are checked by signature or URL key. The admin routes below add requireAuth themselves.
//   GET  /whatsapp/webhook                 Meta's verify handshake (hub.verify_token must be WA_VERIFY_TOKEN)
//   POST /whatsapp/webhook                 Meta: stored, answered 200, processed right after
//   POST /whatsapp/payperwa                PayPerWA: same, own format and signature
//   GET/POST /whatsapp/payperwa-endpoints, PATCH/DELETE .../:id   admin: PayPerWA signing secrets
//   PUT  /whatsapp-accounts/:id/payperwa-channel                  admin: map a number to a PayPerWA channel
//   GET  /whatsapp/inbound                 admin: latest 100 calls
//   GET  /whatsapp/inbound-stats           admin: totals over every stored call
//   POST /whatsapp/inbound/:id/retry       admin: reprocess an unmatched or failed call
//   POST /whatsapp/inbound/:id/place       admin: put a waiting call on a brand number { account_id }
//   DELETE /whatsapp/inbound/:id           admin: remove an unmatched or failed call
import { Router } from 'express';
import { HttpError, conflict, notFound } from '../lib/errors.js';
import { id, str } from '../lib/validate.js';
import { Conversation, PayperwaEndpoint, WaInbound, WhatsappAccount } from '../models/index.js';
import { requireRole } from '../services/scope.js';
import { checkCaller, checkPayPerWA, kickInbound, signatureOk } from '../services/whatsappInbound.js';
import { requireAuth } from './auth.js';

export const whatsappRouter = Router();

whatsappRouter.get('/whatsapp/webhook', (req, res) => {
  const token = process.env.WA_VERIFY_TOKEN;
  if (token && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === token) {
    return res.status(200).type('text/plain').send(String(req.query['hub.challenge'] ?? ''));
  }
  throw new HttpError(403, 'Verification failed');
});

whatsappRouter.post('/whatsapp/webhook', async (req, res) => {
  const problem = checkCaller({ rawBody: req.rawBody, signature: req.get('x-hub-signature-256'), key: req.query.key });
  if (problem === 'not_configured') throw new HttpError(503, 'The WhatsApp webhook is not set up: set WA_APP_SECRET or WA_WEBHOOK_KEY', { code: 'whatsapp_not_configured' });
  if (problem) throw new HttpError(401, 'Invalid signature', { code: 'bad_signature' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new HttpError(400, 'Expected a JSON object');
  await WaInbound.create({ payload: req.body });            // stored before answering: if this fails Meta gets a 500 and retries
  res.status(200).json({ ok: true });
  kickInbound();
});

// PayPerWA (X-PayPerWA-Signature) sends each event once and never retries, so the call is stored before answering 200.
whatsappRouter.post('/whatsapp/payperwa', async (req, res) => {
  // secrets from PAYPERWA_WEBHOOK_SECRET plus every active endpoint added in Settings
  const added = await PayperwaEndpoint.find({ active: true }).select('secret').lean();
  const env = { PAYPERWA_WEBHOOK_SECRET: [process.env.PAYPERWA_WEBHOOK_SECRET, ...added.map((e) => e.secret)].filter(Boolean).join(',') };
  const problem = checkPayPerWA({ rawBody: req.rawBody, signature: req.get('x-payperwa-signature') }, env);
  if (problem) console.warn(`payperwa webhook refused: ${problem}`);   // a refused call stores nothing, so this log line is its only trace (never the secret or the body)
  if (problem === 'not_configured') throw new HttpError(503, 'PayPerWA is not set up: add a webhook in Settings, or set PAYPERWA_WEBHOOK_SECRET', { code: 'payperwa_not_configured' });
  if (problem) throw new HttpError(401, 'Invalid signature', { code: 'bad_signature' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new HttpError(400, 'Expected a JSON object');
  await WaInbound.create({ payload: req.body, provider: 'payperwa' });
  res.status(200).json({ ok: true });
  kickInbound();
  // record which Settings endpoint this was, for its "last call" (an env secret matches none)
  const hit = added.find((e) => signatureOk(req.rawBody, req.get('x-payperwa-signature'), e.secret));
  if (hit) PayperwaEndpoint.updateOne({ _id: hit._id }, { $set: { last_call_at: new Date() }, $inc: { calls: 1 } }).catch(() => {});
});

// ---------- the PayPerWA webhooks added in Settings (admins) ----------
const endpointDto = (e) => ({ id: e._id, name: e.name, secret_hint: `…${e.secret.slice(-4)}`, active: e.active, last_call_at: e.last_call_at, calls: e.calls });

whatsappRouter.get('/whatsapp/payperwa-endpoints', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  const rows = await PayperwaEndpoint.find({ tenant_id: req.scope.tenantId }).sort({ created_at: 1 }).lean();
  res.json({ endpoints: rows.map(endpointDto), env_secrets: String(process.env.PAYPERWA_WEBHOOK_SECRET ?? '').split(',').filter((x) => x.trim()).length });
});

whatsappRouter.post('/whatsapp/payperwa-endpoints', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  const name = str(req.body?.name, 'Name', { required: true, max: 80 });
  const secret = str(req.body?.secret, 'Signing secret', { required: true, max: 200 });
  if (!/^whsec_\S{16,}$/.test(secret)) throw new HttpError(400, 'The signing secret looks like whsec_ followed by letters and numbers (PayPerWA shows it when you create the webhook)');
  if (await PayperwaEndpoint.exists({ secret })) throw conflict('This signing secret is already added', { code: 'duplicate_secret' });
  res.status(201).json(endpointDto(await PayperwaEndpoint.create({ tenant_id: req.scope.tenantId, name, secret })));
});

async function ownEndpoint(req) {
  const e = await PayperwaEndpoint.findOne({ _id: id(req.params.id), tenant_id: req.scope.tenantId });
  if (!e) throw notFound('Webhook');
  return e;
}
whatsappRouter.patch('/whatsapp/payperwa-endpoints/:id', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  const e = await ownEndpoint(req);
  if (req.body?.name !== undefined) e.name = str(req.body.name, 'Name', { required: true, max: 80 });
  if (req.body?.active !== undefined) e.active = req.body.active === true;
  res.json(endpointDto(await e.save()));
});
whatsappRouter.delete('/whatsapp/payperwa-endpoints/:id', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  await (await ownEndpoint(req)).deleteOne();
  res.status(204).end();
});

// The PayPerWA webhook names the number by its channelId. Empty clears it.
whatsappRouter.put('/whatsapp-accounts/:id/payperwa-channel', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  const channel = str(req.body?.channel_id, 'channel_id', { max: 100 });
  const acc = await WhatsappAccount.findOne({ _id: id(req.params.id), tenant_id: req.scope.tenantId });
  if (!acc || !req.scope.canSeeBrand(acc.brand_id)) throw notFound('WhatsApp account');
  // checked across tenants (the webhook knows no tenant); the answer does not say whose number has it
  if (channel && await WhatsappAccount.exists({ payperwa_channel_id: channel, _id: { $ne: acc._id } })) {
    throw conflict('This PayPerWA channel is already connected to another WhatsApp number', { code: 'duplicate_channel' });
  }
  acc.payperwa_channel_id = channel;
  await acc.save();
  res.json({ id: acc._id, phone: acc.phone_e164, payperwa_channel_id: acc.payperwa_channel_id });
});

const inboundDto = (r) => ({ id: r._id, provider: r.provider ?? 'meta', status: r.status, created_at: r.created_at, attempts: r.attempts, summary: r.summary, error: r.error, payload: r.payload });

whatsappRouter.get('/whatsapp/inbound', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  const filter = { tenant_id: { $in: [req.scope.tenantId, null] } };          // unmatched calls have no tenant yet
  if (req.query.status) filter.status = String(req.query.status);
  const rows = await WaInbound.find(filter).sort({ created_at: -1 }).limit(100).lean();
  // the brand each call's chat belongs to (a call does not say it itself)
  const convs = await Conversation.find({ _id: { $in: rows.map((r) => r.summary?.conversations?.[0]).filter(Boolean) } }).select('brand_id').lean();
  const brandOf = new Map(convs.map((c) => [String(c._id), c.brand_id]));
  res.json(rows.map((r) => ({ ...inboundDto(r), brand_id: brandOf.get(String(r.summary?.conversations?.[0])) ?? null })));
});

// totals over every stored call (the list above is capped at 100)
whatsappRouter.get('/whatsapp/inbound-stats', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  const rows = await WaInbound.aggregate([
    { $match: { tenant_id: { $in: [req.scope.tenantId, null] } } },
    { $group: { _id: '$status', calls: { $sum: 1 }, stored: { $sum: { $ifNull: ['$summary.stored', 0] } } } },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r]));
  const n = (s) => by[s]?.calls ?? 0;
  // chats Stitch has read, and when it last read one
  const read = { tenant_id: req.scope.tenantId, ai_read_at: { $ne: null } };
  const [readChats, last] = await Promise.all([Conversation.countDocuments(read), Conversation.findOne(read).sort({ ai_read_at: -1 }).select('ai_read_at').lean()]);
  res.json({ total: rows.reduce((a, r) => a + r.calls, 0), processed: n('processed'), unmatched: n('unmatched'), failed: n('failed'), pending: n('pending'), stored_messages: rows.reduce((a, r) => a + r.stored, 0),
    read_chats: readChats, last_read_at: last?.ai_read_at ?? null });
});

whatsappRouter.post('/whatsapp/inbound/:id/retry', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  const r = await WaInbound.findOneAndUpdate(
    { _id: id(req.params.id), tenant_id: { $in: [req.scope.tenantId, null] }, status: { $in: ['unmatched', 'failed'] } },
    { $set: { status: 'pending', attempts: 0, error: null } }, { returnDocument: 'after' },
  ).lean();
  if (!r) throw notFound('Unmatched or failed WhatsApp call');
  kickInbound();
  res.json(inboundDto(r));
});

// A phone reply names no brand number, so with two or more numbers linked it waits. An admin can say which number it belongs to.
whatsappRouter.post('/whatsapp/inbound/:id/place', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  const acc = await WhatsappAccount.findOne({ _id: id(req.body?.account_id), tenant_id: req.scope.tenantId, active: true }).select('_id').lean();
  if (!acc) throw notFound('WhatsApp number');
  const r = await WaInbound.findOneAndUpdate(
    { _id: id(req.params.id), tenant_id: { $in: [req.scope.tenantId, null] }, status: { $in: ['unmatched', 'failed'] } },
    { $set: { status: 'pending', attempts: 0, error: null, place_account_id: acc._id } }, { returnDocument: 'after' },
  ).lean();
  if (!r) throw notFound('Unmatched or failed WhatsApp call');
  kickInbound();
  res.json(inboundDto(r));
});

whatsappRouter.delete('/whatsapp/inbound/:id', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  const r = await WaInbound.findOneAndDelete({ _id: id(req.params.id), tenant_id: { $in: [req.scope.tenantId, null] }, status: { $in: ['unmatched', 'failed'] } }).lean();
  if (!r) throw notFound('Unmatched or failed WhatsApp call');
  res.status(204).end();
});
