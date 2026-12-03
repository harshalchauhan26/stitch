// The WhatsApp webhook (services/whatsappInbound.js). Mounted BEFORE the login check: Meta and providers cannot sign in, so
// they are checked by signature or URL key instead. The two admin routes check the login themselves.
//
//   GET  /whatsapp/webhook              Meta's one-time check when the URL is saved (hub.verify_token must be WA_VERIFY_TOKEN)
//   POST /whatsapp/webhook              every message; stored, answered 200 at once, processed right after
//   POST /whatsapp/payperwa             the same for PayPerWA's webhook (its own format and signature)
//   PUT  /whatsapp-accounts/:id/payperwa-channel   admin: which PayPerWA channel a number is
//   GET  /whatsapp/inbound              admin: the latest calls with what happened to each (for the pilot)
//   GET  /whatsapp/inbound-stats        admin: real totals over every stored call (the list is capped at the latest 100)
//   POST /whatsapp/inbound/:id/retry    admin: process an unmatched or failed call again (after adding the number to a brand)
import { Router } from 'express';
import { HttpError, conflict, notFound } from '../lib/errors.js';
import { id, str } from '../lib/validate.js';
import { WaInbound, WhatsappAccount } from '../models/index.js';
import { requireRole } from '../services/scope.js';
import { checkCaller, checkPayPerWA, kickInbound } from '../services/whatsappInbound.js';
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

// PayPerWA calls the same way, in its own format and with its own check (X-PayPerWA-Signature). It sends each event once and never
// retries, so the call is stored first and answered 200 at once; kickInbound() does the rest, with the same queue and retry as Meta's.
whatsappRouter.post('/whatsapp/payperwa', async (req, res) => {
  const problem = checkPayPerWA({ rawBody: req.rawBody, signature: req.get('x-payperwa-signature') });
  if (problem) console.warn(`payperwa webhook refused: ${problem}`);   // a refused call stores nothing, so this log line is its only trace (never the secret or the body)
  if (problem === 'not_configured') throw new HttpError(503, 'PayPerWA is not set up: set PAYPERWA_WEBHOOK_SECRET', { code: 'payperwa_not_configured' });
  if (problem) throw new HttpError(401, 'Invalid signature', { code: 'bad_signature' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new HttpError(400, 'Expected a JSON object');
  await WaInbound.create({ payload: req.body, provider: 'payperwa' });
  res.status(200).json({ ok: true });
  kickInbound();
});

// Admin: which PayPerWA channel is this WhatsApp number (the webhook names the number by its channelId). Empty clears it.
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
  res.json(rows.map(inboundDto));
});

// Admin: real totals over EVERY stored call (the list above shows only the latest 100), for the Live feed's pipeline strip
whatsappRouter.get('/whatsapp/inbound-stats', requireAuth, async (req, res) => {
  requireRole(req.scope, 'admin');
  const rows = await WaInbound.aggregate([
    { $match: { tenant_id: { $in: [req.scope.tenantId, null] } } },
    { $group: { _id: '$status', calls: { $sum: 1 }, stored: { $sum: { $ifNull: ['$summary.stored', 0] } } } },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r]));
  const n = (s) => by[s]?.calls ?? 0;
  res.json({ total: rows.reduce((a, r) => a + r.calls, 0), processed: n('processed'), unmatched: n('unmatched'), failed: n('failed'), pending: n('pending'), stored_messages: rows.reduce((a, r) => a + r.stored, 0) });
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
