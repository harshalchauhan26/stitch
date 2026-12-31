// The lead feed for GMS: one row per lead, read with an API key an admin made in Settings (sent as the x-api-key header).
// A key reads only its own business, and only the brands it was given.
// Mounted before the login check. No customer names, phone numbers or emails are sent.
// Only fields Stitch reliably has: lead id, brand, lead date, country, lead source, customer type and last updated.
//   GET /v1/gms/leads?brand=RB,KH&from=YYYY-MM-DD&to=YYYY-MM-DD&page=1&limit=200
import crypto from 'node:crypto';
import { Router } from 'express';
import { HttpError, badRequest } from '../lib/errors.js';
import { parsePhone } from '../lib/normalise.js';
import { int, isoDate, localToDate, todayIso } from '../lib/validate.js';
import { byId } from '../lib/fields.js';
import { ApiKey, Brand, Client, Lead, Tenant } from '../models/index.js';

export const gmsRouter = Router();

export const hashKey = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
// found by its hash, so no key is ever compared or stored as text
async function checkKey(req) {
  const given = String(req.get('x-api-key') ?? '').trim();
  const key = given && await ApiKey.findOneAndUpdate({ hash: hashKey(given), revoked_at: null, $or: [{ expires_at: null }, { expires_at: { $gt: new Date() } }] },
    { $set: { last_used_at: new Date() }, $inc: { uses: 1 } }, { new: true }).lean();
  // like user tokens: a closed company's keys stop working
  if (!key || !(await Tenant.exists({ _id: key.tenant_id, active: true }))) throw new HttpError(401, 'Wrong, revoked, expired or missing x-api-key', { code: 'bad_key' });
  return key;
}


gmsRouter.get('/v1/gms/leads', async (req, res) => { res.json(await gmsFeed(await checkKey(req), req.query)); });

/** One page of the feed for a key ({ tenant_id, brand_ids }) and a query ({ brand, from, to, page, limit }) */
async function gmsFeed(key, query = {}) {
  const tenant = { _id: key.tenant_id };
  const allowed = (key.brand_ids ?? []).map(String);
  const allBrands = (await Brand.find({ tenant_id: tenant._id }).sort({ code: 1 }).select('code name').lean()).filter((b) => !allowed.length || allowed.includes(String(b._id)));
  const codes = String(query.brand ?? '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean);
  const unknown = codes.filter((c) => !allBrands.some((b) => b.code === c));
  if (unknown.length) throw badRequest(`Unknown brand code ${unknown.join(', ')}. This key can read: ${allBrands.map((b) => b.code).join(', ')}`);
  const brands = codes.length ? allBrands.filter((b) => codes.includes(b.code)) : allBrands;

  const from = isoDate(query.from, 'from'), to = isoDate(query.to, 'to');
  if (from && to && from > to) throw badRequest('from must be on or before to');
  const page = int(query.page, 'page', { min: 1, max: 100_000 }) ?? 1;
  const limit = int(query.limit, 'limit', { min: 1, max: 500 }) ?? 200;

  const filter = { tenant_id: tenant._id, brand_id: { $in: brands.map((b) => b._id) } };
  if (from || to) filter.created_at = { ...(from ? { $gte: localToDate(`${from}T00:00:00`) } : {}), ...(to ? { $lt: new Date(localToDate(`${to}T00:00:00`).getTime() + 864e5) } : {}) };
  const [total, leads] = await Promise.all([
    Lead.countDocuments(filter),
    Lead.find(filter).sort({ created_at: 1, _id: 1 }).skip((page - 1) * limit).limit(limit)
      .select('lead_no brand_id client_id fields.country fields.lead_source created_at updated_at').lean(),
  ]);

  const clients = await Client.find({ _id: { $in: [...new Set(leads.map((l) => String(l.client_id)))] } }).select('customer_type country phone_e164').lean();
  const clientBy = byId(clients), brandBy = byId(allBrands);

  return {
    brands: brands.map((b) => b.code), from, to, page, limit, total, hasMore: page * limit < total,
    leads: leads.map((l) => {
      const f = l.fields ?? {}, b = brandBy.get(String(l.brand_id)), c = clientBy.get(String(l.client_id));
      // not set by the team: country from the customer's phone, lead source Website, customer type New
      // (Stitch has no order history to spot a Repeat customer). guessed names those fields.
      const phoneCountry = c?.country || parsePhone(c?.phone_e164)?.country || null;
      const guessed = [...(!f.country && phoneCountry ? ['country'] : []), ...(!f.lead_source ? ['lead_source'] : []), ...(!c?.customer_type ? ['customer_type'] : [])];
      return {
        lead_id: l.lead_no,
        brand: { code: b?.code ?? null, name: b?.name ?? null },
        lead_date: todayIso(l.created_at),
        country: f.country || phoneCountry,
        lead_source: f.lead_source || 'Website',
        customer_type: c?.customer_type || 'New',
        last_updated: l.updated_at,
        guessed,
      };
    }),
  };
}
