// The Overview page: per-brand analytics for admins, and "Follow up first" (open leads by priority) for everyone.
import { id, oneOf, todayIso } from '../lib/validate.js';
import { byId } from '../lib/fields.js';
import { Brand, Client, Conversation, Lead, Message } from '../models/index.js';
import { PARTS } from './chatQuality.js';
import { leadValue, lookingFor } from './home.js';
import { LATE_MIN, needsAnswer, waits } from './replies.js';
import { requireRole } from './scope.js';

const DAY = 86_400_000;
const MIN_REPLIES = 10, MIN_RATED = 5;                                 // fewer than this says nothing about a brand
const pct = (n, of) => (of ? Math.round((n / of) * 100) : null);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), i = s.length >> 1; return Math.round(s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2); };
/** Good up to 10% slow, okay up to 25%, else poor: now and then is fine, often is not */
export const replyVerdict = (slowPct, n) => (n < MIN_REPLIES ? null : slowPct <= 10 ? 'good' : slowPct <= 25 ? 'okay' : 'poor');
const qualityVerdict = (score, n) => (n < MIN_RATED ? null : score >= 75 ? 'good' : score >= 50 ? 'okay' : 'poor');

const cache = new Map();                                               // reading a month of messages takes seconds: kept 5 minutes
/** days: 1 (today), 7 or 30, in India time. Admins only. */
export async function analytics(scope, { days } = {}) {
  requireRole(scope, 'admin');
  const n = Number(oneOf(days, 'days', ['1', '7', '30']) ?? 7), key = `${scope.tenantId}:${n}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.data;
  const data = await compute(scope.tenantId, n);
  cache.set(key, { at: Date.now(), data });
  return data;
}

async function compute(tenantId, days) {
  const now = new Date(), from = new Date(Date.parse(`${todayIso(now)}T00:00:00+05:30`) - (days - 1) * DAY);
  const [brands, convs, fresh, qualified] = await Promise.all([
    Brand.find({ tenant_id: tenantId, active: { $ne: false } }).select('name code').sort({ name: 1 }).lean(),
    Conversation.find({ tenant_id: tenantId, last_msg_at: { $gte: from } }).select('brand_id client_id last_msg_at quality').lean(),
    Lead.aggregate([{ $match: { tenant_id: tenantId, created_at: { $gte: from } } }, { $group: { _id: '$brand_id', n: { $sum: 1 } } }]),
    Lead.find({ tenant_id: tenantId, 'group.name': 'qualified', 'group.since': { $gte: from } }).select('brand_id group.since').lean(),
  ]);
  const messages = await Message.aggregate([
    { $match: { conversation_id: { $in: convs.map((c) => c._id) }, ts: { $gte: from } } }, { $sort: { conversation_id: 1, idx: 1 } },
    { $project: { conversation_id: 1, ts: 1, role: 1, media: 1, text: { $substrCP: [{ $ifNull: ['$text', ''] }, 0, 80] } } },
  ]);
  const chats = new Map();
  for (const m of messages) { const k = String(m.conversation_id); if (!chats.has(k)) chats.set(k, []); chats.get(k).push(m); }

  const dates = Array.from({ length: days }, (_, i) => todayIso(new Date(+from + i * DAY + DAY / 2)));
  const rows = new Map(brands.map((b) => [String(b._id), { id: b._id, name: b.name, code: b.code, times: [], slow: 0, late: 0, open: 0, rated: [], weak: [], new_leads: 0, byDay: Object.fromEntries(dates.map((d) => [d, 0])) }]));
  for (const c of convs) {
    const r = rows.get(String(c.brand_id));
    if (!r) continue;
    for (const w of waits((chats.get(String(c._id)) ?? []).sort((a, b) => a.ts - b.ts), now)) {
      if (w.answered) { r.times.push(w.minutes); if (w.minutes > LATE_MIN) r.slow++; }
      else if (w.minutes > LATE_MIN) r.late++;                          // still waiting, and already slow
      else r.open++;                                                    // still waiting, not late yet: not counted against the brand
    }
    if (c.quality?.score != null) { r.rated.push(c.quality); if (c.quality.score < 50 && c.quality.tip) r.weak.push(c); }
  }
  for (const f of fresh) { const r = rows.get(String(f._id)); if (r) r.new_leads = f.n; }
  for (const l of qualified) { const r = rows.get(String(l.brand_id)), d = todayIso(l.group.since); if (r && d in r.byDay) r.byDay[d]++; }
  const weak = [...rows.values()].flatMap((r) => r.weak.sort((a, b) => a.quality.score - b.quality.score || b.last_msg_at - a.last_msg_at).slice(0, 5));
  const clients = byId(await Client.find({ _id: { $in: weak.map((c) => c.client_id) } }).select('name phone_e164').lean());
  return {
    days, dates, late_minutes: LATE_MIN, at: now,
    brands: [...rows.values()].map((r) => {
      const asked = r.times.length + r.late, slow = pct(r.slow + r.late, asked), avg = (k) => (r.rated.length ? Math.round(r.rated.reduce((n, q) => n + q[k], 0) / r.rated.length) : null);
      const parts = Object.fromEntries(PARTS.map((k) => [k, avg(k)]));
      return {
        id: r.id, name: r.name, code: r.code,
        replies: { asked, answered: r.times.length, rate: pct(r.times.length, asked), median_minutes: median(r.times), slow: r.slow + r.late, slow_pct: slow, waiting: r.late + r.open, verdict: replyVerdict(slow, asked) },
        quality: { rated: r.rated.length, score: avg('score'), ...parts, verdict: qualityVerdict(avg('score'), r.rated.length) },
        new_leads: r.new_leads, qualified: Object.values(r.byDay).reduce((a, b) => a + b, 0), qualified_by_day: dates.map((d) => r.byDay[d]),
      };
    }),
    weak_chats: weak.map((c) => ({ conversation_id: c._id, brand_id: c.brand_id, client: { name: clients.get(String(c.client_id))?.name ?? null, phone: clients.get(String(c.client_id))?.phone_e164 ?? null }, score: c.quality.score, tip: c.quality.tip })),
  };
}

// ---------------------------------------------------------------- follow up first

const HEAT = { hot: 20, warm: 10, qualified: 10 };
const TO_INR = { INR: 1, USD: 85, GBP: 110, EUR: 95, AED: 23 };        // rough, only to rank: a wrong rupee does not change the order much
/**
 * 0-100: how long it was left (up to 50, more when it is the customer who waits), its value (up to 30, full at 1 lakh),
 * and how close to buying it is (up to 20). waiting: the customer wrote last and needs an answer. hours: since the last message.
 */
export function priority({ hours, waiting, value, currency, group }) {
  const left = 30 * Math.sqrt(Math.min(1, hours / (14 * 24))) + (waiting ? 20 : 0);
  const worth = 30 * Math.min(1, ((value ?? 0) / 100) * (TO_INR[currency] ?? 1) / 100_000);
  const score = Math.round(left + worth + (HEAT[group] ?? 0));
  return { score, level: score >= 60 ? 'high' : score >= 40 ? 'medium' : 'low' };
}

/** Open leads to follow up, most important first: customers waiting for an answer, and hot or warm leads silent for a day. */
export async function followUps(scope, { brand } = {}, { limit = 30 } = {}) {
  const f = scope.brandFilter();
  if (brand) { const b = id(brand, 'brand'); if (!scope.canSeeBrand(b)) return { total: 0, leads: [] }; f.brand_id = b; }
  const leads = await Lead.find({ tenant_id: scope.tenantId, ...f, stage_type: 'open' }).select('lead_no brand_id client_id stage group.name group.reason fields.quote_amount fields.currency items.product items.quantity items.unit_price items.removed_at').lean();
  const convs = await Conversation.find({ tenant_id: scope.tenantId, ...f, 'lead_links.0': { $exists: true }, status: { $ne: 'archived' } }).sort({ last_msg_at: 1 }).select('lead_links last_msg_at last_customer_msg_at last_message').lean();
  const chat = new Map(convs.flatMap((c) => c.lead_links.map((l) => [String(l.lead_id), c])));      // the newest chat of each lead
  const now = Date.now(), out = [];
  for (const l of leads) {
    const c = chat.get(String(l._id));
    if (!c?.last_msg_at) continue;
    const waiting = !!c.last_customer_msg_at && c.last_customer_msg_at >= c.last_msg_at && (c.last_message == null || needsAnswer(c.last_message));
    const hours = (now - c.last_msg_at) / 3600_000, group = l.group?.name ?? null;
    if (!waiting && !(['hot', 'warm'].includes(group) && hours >= 24)) continue;
    const value = leadValue(l), currency = l.fields?.currency ?? 'INR';
    out.push({ lead_id: l._id, lead_no: l.lead_no, brand_id: l.brand_id, client_id: l.client_id, conversation_id: c._id, group, group_reason: l.group?.reason ?? null, waiting, last_at: c.last_msg_at,
      value, currency, looking_for: lookingFor(l)[0] ?? null, ...priority({ hours, waiting, value, currency, group }) });
  }
  out.sort((a, b) => b.score - a.score || a.last_at - b.last_at);
  const top = out.slice(0, limit), clients = byId(await Client.find({ _id: { $in: top.map((x) => x.client_id) } }).select('name phone_e164 city').lean());
  return { total: out.length, leads: top.map(({ client_id, ...x }) => { const c = clients.get(String(client_id)); return { ...x, client: { name: c?.name ?? null, phone: c?.phone_e164 ?? null, city: c?.city ?? null } }; }) };
}
