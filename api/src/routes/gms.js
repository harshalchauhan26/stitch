// The lead feed for GMS: one row per lead, read with an API key an admin made in Settings (sent as the x-api-key header).
// A key reads only its own business, and only the brands it was given.
// Mounted before the login check. No customer names, phone numbers or emails are sent.
//   GET /v1/gms/leads?brand=RB,KH&from=YYYY-MM-DD&to=YYYY-MM-DD&page=1&limit=200
import crypto from 'node:crypto';
import { Router } from 'express';
import { HttpError, badRequest } from '../lib/errors.js';
import { parsePhone } from '../lib/normalise.js';
import { int, localToDate, todayIso } from '../lib/validate.js';
import { ApiKey, Brand, Client, Conversation, Lead, LeadEvent, Message, User } from '../models/index.js';
import { PAY_LINK } from '../services/payments.js';

export const gmsRouter = Router();

export const hashKey = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
// found by its hash, so no key is ever compared or stored as text
async function checkKey(req) {
  const given = String(req.get('x-api-key') ?? '').trim();
  const key = given && await ApiKey.findOneAndUpdate({ hash: hashKey(given), revoked_at: null, $or: [{ expires_at: null }, { expires_at: { $gt: new Date() } }] },
    { $set: { last_used_at: new Date() }, $inc: { uses: 1 } }, { new: true }).lean();
  if (!key) throw new HttpError(401, 'Wrong, revoked, expired or missing x-api-key', { code: 'bad_key' });
  return key;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = (v, label) => {
  if (v == null || v === '') return null;
  if (!DAY.test(String(v)) || Number.isNaN(localToDate(`${v}T00:00:00`).getTime())) throw badRequest(`${label} must be a date like 2026-12-01`);
  return String(v);
};
// a phone number or email typed into the notes is not sent
const scrub = (s) => (s == null ? null : String(s).replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[hidden]').replace(/\+?\d[\d\s().-]{7,}\d/g, '[hidden]'));

gmsRouter.get('/v1/gms/leads', async (req, res) => { res.json(await gmsFeed(await checkKey(req), req.query)); });

/** One page of the feed for a key ({ tenant_id, brand_ids }) and a query ({ brand, from, to, page, limit }) */
export async function gmsFeed(key, query = {}) {
  const tenant = { _id: key.tenant_id };
  const allowed = (key.brand_ids ?? []).map(String);
  const allBrands = (await Brand.find({ tenant_id: tenant._id }).sort({ code: 1 }).select('code name').lean()).filter((b) => !allowed.length || allowed.includes(String(b._id)));
  const codes = String(query.brand ?? '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean);
  const unknown = codes.filter((c) => !allBrands.some((b) => b.code === c));
  if (unknown.length) throw badRequest(`Unknown brand code ${unknown.join(', ')}. This key can read: ${allBrands.map((b) => b.code).join(', ')}`);
  const brands = codes.length ? allBrands.filter((b) => codes.includes(b.code)) : allBrands;

  const from = day(query.from, 'from'), to = day(query.to, 'to');
  if (from && to && from > to) throw badRequest('from must be on or before to');
  const page = int(query.page, 'page', { min: 1, max: 100_000 }) ?? 1;
  const limit = int(query.limit, 'limit', { min: 1, max: 500 }) ?? 200;

  const filter = { tenant_id: tenant._id, brand_id: { $in: brands.map((b) => b._id) } };
  if (from || to) filter.created_at = { ...(from ? { $gte: localToDate(`${from}T00:00:00`) } : {}), ...(to ? { $lt: new Date(localToDate(`${to}T00:00:00`).getTime() + 864e5) } : {}) };
  const [total, leads] = await Promise.all([
    Lead.countDocuments(filter),
    Lead.find(filter).sort({ created_at: 1, _id: 1 }).skip((page - 1) * limit).limit(limit)
      .select('lead_no brand_id client_id owner_id stage stage_type fields lost_reason created_at updated_at').lean(),
  ]);

  const ids = (xs, k) => [...new Set(xs.map((x) => String(x[k])))];
  const [clients, owners, wins] = await Promise.all([
    Client.find({ _id: { $in: ids(leads, 'client_id') } }).select('customer_type country phone_e164').lean(),
    User.find({ _id: { $in: ids(leads, 'owner_id') } }).select('name').lean(),
    LeadEvent.find({ lead_id: { $in: leads.filter((l) => l.stage_type === 'won').map((l) => l._id) }, type: 'lead.won' }).sort({ at: 1, _id: 1 }).select('lead_id actor.name').lean(),
  ]);
  // leads whose chat has a payment link from the team
  const convs = await Conversation.find({ tenant_id: tenant._id, 'lead_links.lead_id': { $in: leads.map((l) => l._id) } }).select('lead_links').lean();
  const paidConvs = convs.length ? new Set((await Message.find({ conversation_id: { $in: convs.map((c) => c._id) }, role: 'staff', text: PAY_LINK }).select('conversation_id').lean()).map((m) => String(m.conversation_id))) : new Set();
  const linkSent = new Set(convs.filter((c) => paidConvs.has(String(c._id))).flatMap((c) => c.lead_links.map((x) => String(x.lead_id))));
  const map = (xs) => new Map(xs.map((x) => [String(x._id), x]));
  const clientBy = map(clients), ownerBy = map(owners), brandBy = map(allBrands);
  const wonBy = new Map(wins.map((e) => [String(e.lead_id), e.actor?.name ?? null]));          // the latest win, for a lead won twice

  return {
    brands: brands.map((b) => b.code), from, to, page, limit, total, hasMore: page * limit < total,
    leads: leads.map((l) => {
      const f = l.fields ?? {}, b = brandBy.get(String(l.brand_id)), c = clientBy.get(String(l.client_id));
      // not set on the lead: country from the customer's phone, lead source Website (for now). guessed names those fields.
      const phoneCountry = c?.country || parsePhone(c?.phone_e164)?.country || null;
      const guessed = [...(!f.country && phoneCountry ? ['country'] : []), ...(!f.lead_source ? ['lead_source'] : [])];
      return {
        lead_id: l.lead_no,
        brand: { code: b?.code ?? null, name: b?.name ?? null },
        lead_date: todayIso(l.created_at),
        country: f.country || phoneCountry,
        lead_source: f.lead_source || 'Website',
        stage: l.stage,
        stage_type: l.stage_type,
        payment_link_sent: f.payment_link_sent === true || f.payment_link_sent === 'Yes' || linkSent.has(String(l._id)),
        follow_up_date: f.next_followup_date ?? null,
        owner: ownerBy.get(String(l.owner_id))?.name ?? null,
        converted_by: wonBy.get(String(l._id)) ?? null,
        lost_reason: l.lost_reason ?? null,
        notes: scrub(f.notes),
        customer_type: c?.customer_type ?? null,
        last_updated: l.updated_at,
        guessed,
      };
    }),
  };
}
