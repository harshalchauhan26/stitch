// The daily AI quality audit: every chat of a tenant (not a sample), split by brand and by the model of its latest read.
// Stored as a QaRun per tenant; the admin "AI quality" page shows the latest one and the history. Read-only on leads.
import { Brand, Conversation, Extraction, Lead, Message, QaRun, Tenant } from '../models/index.js';
import { ATTENTION, openEntries } from './attention.js';
import { REFERENCE_WORDS, namedField, numbersIn, trustOf } from './extraction.js';
import { loadBrandRules } from './rules.js';
import { acceptThresholds, autoAcceptable, money } from './whatsappInbound.js';

const STALE_MS = 4.25 * 3_600_000;                       // the sweep reads within 4 hours; 15 minutes of slack
const IGNORED = ['computed', 'not_allowed', 'not_a_price'];  // deliberate refusals (not something the customer gave): not queued
const DEADLINES = ['event_date', 'delivery_deadline'];
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const DATE = new RegExp(`\\b(?:\\d{1,2}(?:st|nd|rd|th)?\\s*(?:of\\s+)?${MONTH}|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?\\b|\\d{1,2}[/.-]\\d{1,2}(?:[/.-]\\d{2,4})?\\b)`, 'i');
const NEED = /\b(need|needed|by|before|wedding|shaadi|function|event|ceremony|reception|sangeet|mehendi|haldi|engagement|deliver|delivery|reach|latest|required)\b/i;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const blank = (v) => v === null || v === undefined || v === '';
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

const zero = () => ({
  chats: 0, read: 0, unread: 0, stale: 0, truncated: 0, silent_drops: 0, drops_unmeasured: 0,
  suggestions: 0, quotes: 0, derived: 0, flags_missing: 0, money_suggestions: 0, auto_candidates: 0, auto_money_or_derived: 0,
  exceptions_open: 0, hidden_exceptions: 0, wrong_field: 0, exceptions_by_code: {}, exceptions_by_field: {},
  measurement_mentions: 0, measurement_found: 0, deadline_chats: 0, deadline_found: 0,
});
const finish = (m) => ({
  ...m, quote_pct: pct(m.quotes, m.suggestions), derived_pct: pct(m.derived, m.suggestions),
  measurement_recall: pct(m.measurement_found, m.measurement_mentions), deadline_recall: pct(m.deadline_found, m.deadline_chats),
});

/** Measurements the customer wrote ("bust 36", "around arm 16"): the brand's inch fields, longest word first. -> [{ key, n }] */
function mentionsOf(defs) {
  const words = defs.flatMap((d) => (d.aliases ?? []).map((a) => [a.toLowerCase(), d])).sort((a, b) => b[0].length - a[0].length);
  if (!words.length) return () => [];
  const byWord = new Map(words);
  const re = new RegExp(`(?<![a-z])(${words.map(([a]) => esc(a)).join('|')})(?![a-z])[^0-9\\n]{0,12}?(\\d{1,2}(?:\\.\\d+)?)`, 'gi');
  return (text) => [...String(text ?? '').matchAll(re)].map((m) => ({ def: byWord.get(m[1].toLowerCase()), n: Number(m[2]) }))
    .filter(({ def, n }) => n >= (def.min ?? 0) && n <= (def.max ?? 99)).map(({ def }) => def.key);
}

const filledKeys = (leads) => {
  const keys = new Set();
  for (const l of leads) {
    for (const [k, v] of Object.entries(l.fields ?? {})) if (!blank(v)) keys.add(k);
    for (const it of l.items ?? []) for (const [k, v] of Object.entries(it.fields ?? {})) if (!blank(v)) keys.add(k);
  }
  return keys;
};

/** Why an accepted value looks wrong, from the chat line it came from ([] = fine). */
function doubts(s, def, source, measures) {
  if (s.scope === 'new_item') return [];
  const out = [];
  // flags set at read time saw the model's own value ("76 cm"); only values accepted before then are checked again
  const t = s.evidence_type ? s : trustOf(def ?? { type: s.type, key: s.field }, s.value, s.evidence, source);
  if (t.derived) out.push('worked out: the number is not in the chat line');
  if (t.evidence_type === 'paraphrase') out.push('the evidence is not the customer\'s words');
  if (s.type === 'currency' && REFERENCE_WORDS.test(String(s.evidence ?? ''))) out.push('the line is about a tracking or order number');
  const named = measures.some((d) => d.key === s.field) && namedField(s.evidence, [s.value], measures, def);
  if (named) out.push(`the chat says "${named.alias}": that is ${named.def.label}`);
  return out;
}

/** The audit of one tenant. -> { totals, by_brand, by_model, pass, review } */
export async function auditTenant(tenantId, { now = Date.now() } = {}) {
  const min = acceptThresholds();
  const totals = zero(), brands = new Map(), models = new Map(), review = [], rules = new Map();
  const brandNames = new Map((await Brand.find({ tenant_id: tenantId }).select('name').lean()).map((b) => [String(b._id), b.name]));
  const group = (map, key, extra) => { if (!map.has(key)) map.set(key, { ...extra, ...zero() }); return map.get(key); };

  for await (const conv of Conversation.find({ tenant_id: tenantId, status: { $ne: 'archived' }, customer_message_count: { $gt: 0 } }).lean()) {
    const b = String(conv.brand_id);
    if (!rules.has(b)) {
      const rb = await loadBrandRules(tenantId, conv.brand_id);
      const measures = [...rb.defs.values()].filter((d) => d.unit === 'in' && d.aliases?.length);
      rules.set(b, { rb, measures, mentions: mentionsOf(measures) });
    }
    const { rb, measures, mentions } = rules.get(b);
    const [runs, msgs, leads] = await Promise.all([
      Extraction.find({ tenant_id: tenantId, conversation_id: conv._id }).sort({ created_at: -1 }).lean(),
      Message.find({ conversation_id: conv._id }).select('role text ts').lean(),
      Lead.find({ tenant_id: tenantId, _id: { $in: conv.lead_ids ?? [] } }).select('lead_no fields items').lean(),
    ]);
    const x = runs[0];
    const ms = [totals, group(brands, b, { brand_id: b, brand: brandNames.get(b) ?? b }), group(models, x?.model ?? 'not read', { model: x?.model ?? 'not read' })];
    const add = (k, n = 1) => { for (const m of ms) m[k] += n; };
    const bump = (k, sub) => { for (const m of ms) m[k][sub] = (m[k][sub] ?? 0) + 1; };
    const textOf = new Map(msgs.map((m) => [String(m._id), m.text ?? '']));
    const customer = msgs.filter((m) => m.role === 'customer');

    // freshness: a customer message more than 4h15m old that no read has covered
    add('chats');
    const readAt = Math.max(x ? +x.created_at : 0, conv.ai_read_at ? +conv.ai_read_at : 0);
    const late = customer.filter((m) => +new Date(m.ts) > readAt);
    if (late.length) add('unread');
    if (late.length && now - Math.min(...late.map((m) => +new Date(m.ts))) > STALE_MS) add('stale');

    if (x) {
      add('read');
      if (x.stats?.truncated) add('truncated');
      if (x.stats?.dropped == null) add('drops_unmeasured'); else add('silent_drops', x.stats.dropped);
      for (const s of x.suggestions) {
        add('suggestions');
        if (s.evidence_type === 'quote') add('quotes');
        if (!s.evidence_type) add('flags_missing');
        if (s.derived) add('derived');
        if (money(s)) add('money_suggestions');
        if (s.status === 'pending' && autoAcceptable(s, min)) add('auto_candidates');
        if (measures.some((d) => d.key === s.field) && namedField(s.evidence, [s.value], measures, rb.defs.get(s.field))) add('wrong_field');
      }
      for (const e of x.exceptions ?? []) {
        if ((e.status ?? 'open') === 'open' && !ATTENTION.includes(e.code) && !IGNORED.includes(e.code)) add('hidden_exceptions');
      }
    }
    for (const e of openEntries(runs)) { add('exceptions_open'); bump('exceptions_by_code', e.code); if (e.field) bump('exceptions_by_field', e.field); }

    // recall, estimated from the customer's own words: a measurement or deadline they wrote is found when any read of this chat
    // suggested it or queued it, or the lead already holds it
    const found = filledKeys(leads);
    for (const r of runs) {
      for (const s of r.suggestions) { found.add(s.field); for (const k of Object.keys(s.value?.fields ?? {})) found.add(k); }
      for (const e of r.exceptions ?? []) if (e.field) found.add(e.field);
    }
    const said = new Set(customer.flatMap((m) => mentions(m.text)));
    add('measurement_mentions', said.size);
    add('measurement_found', [...said].filter((k) => found.has(k)).length);
    if (customer.some((m) => DATE.test(m.text ?? '') && NEED.test(m.text ?? ''))) {
      add('deadline_chats');
      if (DEADLINES.some((k) => found.has(k))) add('deadline_found');
    }

    // accepted values (by a person or the automatic pass) that look wrong: listed for a person, never changed here
    const leadNo = new Map(leads.map((l) => [String(l._id), l.lead_no]));
    for (const r of runs) {
      for (const s of r.suggestions) {
        if (s.status !== 'accepted') continue;
        if (s.auto && (money(s) || s.derived)) add('auto_money_or_derived');
        const why = doubts(s, rb.defs.get(s.field), textOf.get(String(s.source_message_id)) ?? '', measures);
        if (why.length && review.length < 500) {
          review.push({
            conversation_id: String(conv._id), lead_id: String(r.lead_id), lead_no: leadNo.get(String(r.lead_id)) ?? null, brand: brandNames.get(b) ?? b,
            field: s.field, label: s.label, type: s.type, value: s.value, evidence: s.evidence, why, auto: !!s.auto, accepted_at: s.decided_at,
          });
        }
      }
    }
  }

  const t = finish(totals);
  const pass = {
    stale: t.stale === 0, silent_drops: t.silent_drops === 0, exceptions_visible: t.hidden_exceptions === 0, flags_filled: t.flags_missing === 0,
    no_auto_money_or_derived: t.auto_money_or_derived === 0,
    measurement_recall: t.measurement_recall === null || t.measurement_recall >= 90, deadline_recall: t.deadline_recall === null || t.deadline_recall >= 95,
  };
  return { totals: t, by_brand: [...brands.values()].map(finish), by_model: [...models.values()].map(finish), pass, review };
}

/** Audits every tenant and stores one QaRun each. */
export async function runAudit({ now = Date.now() } = {}) {
  const out = [];
  for (const tenant of await Tenant.find().select('_id').lean()) {
    const r = await auditTenant(tenant._id, { now });
    await QaRun.create({ tenant_id: tenant._id, ...r });
    out.push({ tenant: String(tenant._id), chats: r.totals.chats, pass: r.pass });
  }
  return out;
}

/** Daily, first run 10 minutes after start (after the startup backfills). QA_AUDIT=off turns it off. */
export function startDailyAudit() {
  if (process.env.QA_AUDIT === 'off') return;
  const run = () => runAudit().then((r) => console.log('qa audit:', JSON.stringify(r))).catch((e) => console.error('qa audit:', e?.message ?? e));
  setTimeout(run, 10 * 60_000).unref();
  setInterval(run, 24 * 3_600_000).unref();
}
