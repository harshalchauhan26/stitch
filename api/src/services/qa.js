// The daily AI quality audit: every chat of a tenant (not a sample), split by brand and by the model of its latest read.
// Stored as a QaRun per tenant; the admin "AI quality" page shows the latest one and the history. Read-only on leads, except the
// review list's buttons a person clicks, and values the automatic pass saved on the wrong field (moved to the named field).
import { CLIENT_PATHS } from '../catalogue.js';
import { badRequest, conflict } from '../lib/errors.js';
import { Brand, Client, Conversation, Extraction, FieldDef, Lead, Message, QaRun, Tenant, User } from '../models/index.js';
import { ATTENTION, openEntries } from './attention.js';
import { CUSTOMER_ONLY as CUSTOMER_FIELDS, REFERENCE_WORDS, decide, editFor, fieldKey, isVisit, measuresOf, namedField, trustOf } from './extraction.js';
import { getLead, updateLead } from './leads.js';
import { loadBrandRules } from './rules.js';
import { id } from '../lib/validate.js';
import { loadScope } from './scope.js';
import { acceptThresholds, autoAcceptable, money, openFields } from './whatsappInbound.js';

const STALE_MS = 4.25 * 3_600_000;                       // the sweep reads within 4 hours; 15 minutes of slack
const IGNORED = ['computed', 'not_allowed', 'not_a_price', 'staff_text'];  // deliberate refusals (not something the customer gave): not queued
const DEADLINES = ['event_date', 'delivery_deadline'];
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const DATE = new RegExp(`\\b(?:\\d{1,2}(?:st|nd|rd|th)?\\s*(?:of\\s+)?${MONTH}|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?\\b|\\d{1,2}[/.-]\\d{1,2}(?:[/.-]\\d{2,4})?\\b)`, 'i');
const NEED = /\b(need|needed|by|before|wedding|shaadi|function|event|ceremony|reception|sangeet|mehendi|haldi|engagement|deliver|delivery|reach|latest|required)\b/i;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = (t) => String(t ?? '').toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, ' ').trim();
const blank = (v) => v == null || String(v).trim() === '';
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

const zero = () => ({
  // chats: read = a stored read; read_no_lead = read by the sweep, nothing worth a lead (unlinked chats); never_read
  chats: 0, read: 0, read_no_lead: 0, never_read: 0, unread: 0, stale: 0, truncated: 0,
  // drops: measured on reads that count them; unmeasured = older reads (open leads are read again; closed ones cannot be)
  silent_drops: 0, drops_unmeasured: 0, drops_unmeasured_closed: 0,
  suggestions: 0, quotes: 0, derived: 0, flags_missing: 0, money_suggestions: 0, auto_candidates: 0, auto_money_or_derived: 0,
  // wrong field: pending on the latest read, and accepted values still on the lead, by who accepted them
  wrong_field: 0, wrong_field_pending: 0, wrong_field_auto: 0, wrong_field_person: 0, auto_wrong_field: 0,
  exceptions_open: 0, hidden_exceptions: 0, exceptions_by_code: {}, exceptions_by_field: {},
  // recall: _read = in chats with a stored read (the target); without = every chat; no_lead = said in chats that made no lead
  measurement_mentions: 0, measurement_found: 0, measurement_mentions_read: 0, measurement_found_read: 0, measurement_mentions_no_lead: 0,
  deadline_chats: 0, deadline_found: 0, deadline_chats_read: 0, deadline_found_read: 0, deadline_chats_no_lead: 0,
  review_by_kind: {},
});
const finish = (m) => ({
  ...m, coverage: pct(m.read, m.chats), quote_pct: pct(m.quotes, m.suggestions), derived_pct: pct(m.derived, m.suggestions),
  measurement_recall: pct(m.measurement_found_read, m.measurement_mentions_read), deadline_recall: pct(m.deadline_found_read, m.deadline_chats_read),
  measurement_recall_all: pct(m.measurement_found, m.measurement_mentions), deadline_recall_all: pct(m.deadline_found, m.deadline_chats),
});

/** Measurements the customer wrote ("bust 36", "around arm 16"): the brand's inch fields, longest word first. -> [key] */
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

/**
 * Why an accepted value looks wrong. kinds: wrong_field, derived, staff_text (the brand's own words: a template, the store
 * address), ai_summary (words in no message: the AI's own summary), other_line (the customer's words, another line),
 * reference_number, visit_location (a city where the customer is today). -> { why: [sentence], kinds: [kind], move_to }
 */
function doubts(s, def, source, measures, msgs, uses = () => true) {
  const why = [], kinds = [];
  const say = (k, w) => { kinds.push(k); why.push(w); };
  // flags set at read time saw the model's own value ("76 cm"); only values accepted before then are checked again
  const t = s.evidence_type ? s : trustOf(def ?? { type: s.type, key: s.field }, s.value, s.evidence, source?.text);
  const named = measures.some((d) => d.key === s.field) && namedField(s.evidence, [s.value], measures, def);
  const usable = named && uses(named.def.key);                       // a field the brand does not use cannot take it
  if (named) say('wrong_field', `the chat says "${named.alias}": that is ${named.def.label}${usable ? '' : ', which this brand does not use'}`);
  if (t.derived) say('derived', 'worked out: the number is not in the chat line');
  if (s.type === 'currency' && REFERENCE_WORDS.test(String(s.evidence ?? ''))) say('reference_number', 'the line is about a tracking or order number');
  if (s.field === 'city' && isVisit(s.evidence, source?.text)) say('visit_location', 'where the customer is today (a visit), not where they live');
  const ev = norm(String(s.evidence ?? '').replace(/\s*…$/, ''));
  if (t.evidence_type === 'paraphrase' || (source?.role === 'staff' && CUSTOMER_FIELDS.includes(s.field))) {
    const from = ev.length >= 4 ? msgs.find((m) => norm(m.text).includes(ev)) : null;
    if (source?.role === 'staff' && CUSTOMER_FIELDS.includes(s.field)) say('staff_text', 'taken from the brand\'s own message, not the customer\'s');
    else if (!from) say('ai_summary', 'the evidence is the AI\'s own summary, in no message');
    else if (from.role === 'staff') say('staff_text', 'the evidence is the brand\'s own words');
    else say('other_line', 'the customer\'s words, but another line than the one cited');
  }
  const to = named ? { key: named.def.key, label: named.def.label } : null;
  return { why, kinds, move_to: usable ? to : null, not_used: named && !usable ? to : null };
}

// what the lead (or its client / item) holds now for an accepted suggestion's field
const heldNow = (s, lead, client) => (s.scope === 'client' ? client?.[CLIENT_PATHS[s.field]]
  : s.scope === 'lead' ? lead?.fields?.[s.field]
    : (lead?.items ?? []).find((i) => String(i._id) === String(s.item_id) && !i.removed_at)?.fields?.[s.field]);
/**
 * What the newest read of the chat says about an accepted value (old vs new): confirmed (the read finds the same value),
 * changed (a pending suggestion of another value: "Use new"), flagged (an entry on that field, e.g. the brand's own text),
 * not_found (a whole-chat read does not find it), or not_reread (no whole read since it was accepted).
 */
function newestSays(s, run, runs) {
  const x = runs[0];
  if (!x || x === run || +x.created_at <= +(s.decided_at ?? run.created_at)) return { state: 'not_reread' };
  const same = (y) => y.scope === s.scope && y.field === s.field && String(y.item_id ?? '') === String(s.item_id ?? '');
  const ns = x.suggestions.find((y) => y.status === 'pending' && same(y));
  if (ns) return sameValue(ns.value, s.value) ? { state: 'confirmed' } : { state: 'changed', value: ns.value, evidence: ns.evidence, run_id: String(x._id), suggestion_id: String(ns._id) };
  const ne = (x.exceptions ?? []).find((e) => e.field === s.field && (e.status ?? 'open') !== 'reprocessed' && (!e.item_id || String(e.item_id) === String(s.item_id ?? '')));
  if (ne) return { state: 'flagged', code: ne.code, reason: ne.reason };
  if ((x.stats?.confirmed ?? []).includes(fieldKey(s.scope, s.field, s.item_id))) return { state: 'confirmed' };
  return x.stats?.full ? { state: 'not_found' } : { state: 'not_reread' };
}
const sameValue = (a, b) => (typeof a === 'number' || typeof b === 'number' ? Number(a) === Number(b) : String(a ?? '') === String(b ?? ''));
// "Mr. Chen Feiyu wearer, return 25 Dec" -> "mr chen feiyu wearer": the words of an unmapped entry, numbers left out
const labelOf = (text) => norm(text).replace(/\b\d+\w*\b/g, ' ').split(/\s+/).filter(Boolean).slice(0, 4).join(' ') || '(numbers only)';
// "lower back 14" -> "lower back": the (up to 3) words right before the first number, the way a customer names a value
const wordBefore = (text) => { const m = String(text ?? '').toLowerCase().match(/([a-z][a-z ]{1,40}?)\s*[:=-]?\s*\d/); return m ? m[1].trim().split(/\s+/).slice(-3).join(' ') : null; };

/** The audit of one tenant. -> { totals, by_brand, by_model, pass, review, unmapped_top, learned_words } */
export async function auditTenant(tenantId, { now = Date.now() } = {}) {
  const min = acceptThresholds();
  const totals = zero(), brands = new Map(), models = new Map(), review = [], rules = new Map(), unmapped = new Map(), learned = new Map();
  const brandNames = new Map((await Brand.find({ tenant_id: tenantId }).select('name').lean()).map((b) => [String(b._id), b.name]));
  const group = (map, key, extra) => { if (!map.has(key)) map.set(key, { ...extra, ...zero() }); return map.get(key); };

  for await (const conv of Conversation.find({ tenant_id: tenantId, status: { $ne: 'archived' }, customer_message_count: { $gt: 0 } }).lean()) {
    const b = String(conv.brand_id);
    if (!rules.has(b)) {
      const rb = await loadBrandRules(tenantId, conv.brand_id);
      const measures = measuresOf(rb);
      rules.set(b, { rb, measures, mentions: mentionsOf(measures) });
    }
    const { rb, measures, mentions } = rules.get(b);
    const [runs, msgs, client] = await Promise.all([
      Extraction.find({ tenant_id: tenantId, conversation_id: conv._id }).sort({ created_at: -1 }).lean(),
      Message.find({ conversation_id: conv._id }).select('role text ts').lean(),
      conv.client_id ? Client.findById(conv.client_id).lean() : null,
    ]);
    // the chat's leads: linked ones and any a read filled
    const leadIds = [...new Set([...(conv.lead_links ?? []).map((l) => String(l.lead_id)), ...runs.map((r) => String(r.lead_id))])];
    const leads = leadIds.length ? await Lead.find({ tenant_id: tenantId, _id: { $in: leadIds } }).select('lead_no stage_type fields items').lean() : [];
    const leadOf = new Map(leads.map((l) => [String(l._id), l]));
    const x = runs[0];
    const state = x ? 'read' : conv.ai_read_at ? 'read_no_lead' : 'never_read';
    const model = x?.model ?? (state === 'read_no_lead' ? 'read, no lead' : 'never read');
    const ms = [totals, group(brands, b, { brand_id: b, brand: brandNames.get(b) ?? b }), group(models, model, { model })];
    const add = (k, n = 1) => { for (const m of ms) m[k] += n; };
    const bump = (k, sub) => { for (const m of ms) m[k][sub] = (m[k][sub] ?? 0) + 1; };
    const msgOf = new Map(msgs.map((m) => [String(m._id), m]));
    const customer = msgs.filter((m) => m.role === 'customer');

    // freshness: a customer message more than 4h15m old that no read has covered (never-read chats included)
    add('chats'); add(state);
    const readAt = Math.max(x ? +x.created_at : 0, conv.ai_read_at ? +conv.ai_read_at : 0);
    const late = customer.filter((m) => +new Date(m.ts) > readAt);
    if (late.length) add('unread');
    if (late.length && now - Math.min(...late.map((m) => +new Date(m.ts))) > STALE_MS) add('stale');

    if (x) {
      if (x.stats?.truncated) add('truncated');
      if (x.stats?.dropped != null) add('silent_drops', x.stats.dropped);
      else add(leadOf.get(String(x.lead_id))?.stage_type === 'open' ? 'drops_unmeasured' : 'drops_unmeasured_closed');
      const open = x.suggestions.some((s) => s.status === 'pending') ? await openFields(tenantId, x.lead_id) : null;
      for (const s of x.suggestions) {
        add('suggestions');
        if (s.evidence_type === 'quote') add('quotes');
        if (!s.evidence_type) add('flags_missing');
        if (s.derived) add('derived');
        if (money(s)) add('money_suggestions');
        if (s.status === 'pending' && autoAcceptable(s, min, { measures, open, source: msgOf })) add('auto_candidates');
        if (s.status === 'pending' && measures.some((d) => d.key === s.field) && namedField(s.evidence, [s.value], measures, rb.defs.get(s.field))) { add('wrong_field'); add('wrong_field_pending'); }
      }
      for (const e of x.exceptions ?? []) {
        if ((e.status ?? 'open') === 'open' && !ATTENTION.includes(e.code) && !IGNORED.includes(e.code)) add('hidden_exceptions');
      }
    }
    // words people taught by putting an unmapped value into a field by hand, not yet a word of that field
    for (const r of runs) {
      for (const e of r.exceptions ?? []) {
        const def = e.code === 'unmapped' && e.status === 'resolved' && e.applied_field ? rb.defs.get(e.applied_field) : null;
        const word = def && wordBefore(e.value);
        if (!word || (def.aliases ?? []).includes(word) || word === def.label.toLowerCase()) continue;
        const k = `${def.key}|${word}`;
        const l = learned.get(k) ?? { field: def.key, label: def.label, word, n: 0, example: String(e.value).slice(0, 120) };
        l.n++; learned.set(k, l);
      }
    }
    for (const e of openEntries(runs)) {
      add('exceptions_open'); bump('exceptions_by_code', e.code); if (e.field) bump('exceptions_by_field', e.field);
      if (e.code === 'unmapped') {
        const k = labelOf(e.value);
        const u = unmapped.get(k) ?? { label: k, n: 0, example: String(e.value).slice(0, 120) };
        u.n++; unmapped.set(k, u);
      }
    }

    // recall, estimated from the customer's own words: a measurement or deadline they wrote is found when any read of this chat
    // suggested it or queued it, or the lead already holds it. The target counts chats with a stored read only.
    const found = filledKeys(leads);
    for (const r of runs) {
      for (const s of r.suggestions) { found.add(s.field); for (const k of Object.keys(s.value?.fields ?? {})) found.add(k); }
      for (const e of r.exceptions ?? []) if (e.field) found.add(e.field);
    }
    const said = [...new Set(customer.flatMap((m) => mentions(m.text)))];
    const hit = said.filter((k) => found.has(k)).length;
    add('measurement_mentions', said.length); add('measurement_found', hit);
    if (state === 'read') { add('measurement_mentions_read', said.length); add('measurement_found_read', hit); }
    else add('measurement_mentions_no_lead', said.length);
    if (customer.some((m) => DATE.test(m.text ?? '') && NEED.test(m.text ?? ''))) {
      const got = DEADLINES.some((k) => found.has(k));
      add('deadline_chats'); if (got) add('deadline_found');
      if (state === 'read') { add('deadline_chats_read'); if (got) add('deadline_found_read'); } else add('deadline_chats_no_lead');
    }

    // accepted values (by a person or the automatic pass) that look wrong AND are still on the lead (a fixed one drops off):
    // listed for a person, never changed here. move_to = the field the chat's words name (the page's "Move" button).
    for (const r of runs) {
      const lead = leadOf.get(String(r.lead_id));
      for (const s of r.suggestions) {
        if (s.status !== 'accepted' || s.scope === 'new_item' || s.reviewed_at || !sameValue(heldNow(s, lead, client), s.value)) continue;
        if (s.auto && (money(s) || s.derived)) add('auto_money_or_derived');
        const { why, kinds, move_to, not_used } = doubts(s, rb.defs.get(s.field), msgOf.get(String(s.source_message_id)), measures, msgs, (k) => rb.visible.lead.has(k));
        if (move_to || not_used) { add('wrong_field'); add(s.auto ? 'wrong_field_auto' : 'wrong_field_person'); if (s.auto) add('auto_wrong_field'); }
        for (const k of new Set(kinds)) bump('review_by_kind', k);
        if (why.length && review.length < 500) {
          review.push({
            conversation_id: String(conv._id), lead_id: String(r.lead_id), lead_no: lead?.lead_no ?? null, brand: brandNames.get(b) ?? b,
            scope: s.scope, item_id: s.item_id ? String(s.item_id) : null, field: s.field, label: s.label, type: s.type, value: s.value, evidence: s.evidence,
            why, kinds: [...new Set(kinds)], move_to, not_used, accepted_by: s.auto ? 'auto' : 'person', auto: !!s.auto, accepted_at: s.decided_at,
            run_id: String(r._id), suggestion_id: String(s._id), now: newestSays(s, r, runs),
          });
        }
      }
    }
  }

  const t = finish(totals);
  const pass = {
    stale: t.stale === 0, silent_drops: t.silent_drops === 0 && t.drops_unmeasured === 0, exceptions_visible: t.hidden_exceptions === 0, flags_filled: t.flags_missing === 0,
    no_auto_money_or_derived: t.auto_money_or_derived === 0, no_auto_wrong_field: t.auto_wrong_field === 0,
    measurement_recall: t.measurement_recall === null || t.measurement_recall >= 90, deadline_recall: t.deadline_recall === null || t.deadline_recall >= 95,
  };
  const unmapped_top = [...unmapped.values()].sort((a, b) => b.n - a.n).slice(0, 40);
  const learned_words = [...learned.values()].sort((a, b) => b.n - a.n).slice(0, 40);
  return { totals: t, by_brand: [...brands.values()].map(finish), by_model: [...models.values()].map(finish), pass, review, unmapped_top, learned_words };
}

// kinds of words the automatic pass saved that are not the customer's value for that field
const CLEAR_KINDS = ['staff_text', 'ai_summary', 'visit_location'];
/**
 * Values the automatic pass saved wrongly (never a person's), fixed as the first admin while the field still holds them: on
 * the wrong field -> moved to the field the chat names when it is empty; named a field the brand does not use -> cleared, the
 * number kept in the lead's queue ("not used"); the brand's own text, an AI summary, a visit city -> cleared.
 * -> { auto_fixed: [{ lead_no, field, value, to, action, wrong_field, moved, why }], review: the list without the fixed rows }
 */
async function fixAutoValues(tenantId, review) {
  const rows = review.filter((r) => r.auto && (r.move_to || r.not_used || r.kinds.some((k) => CLEAR_KINDS.includes(k))));
  const admin = rows.length ? await User.findOne({ tenant_id: tenantId, role: 'admin', active: true }).sort({ created_at: 1 }) : null;
  if (!admin) return { auto_fixed: [], review };
  const scope = await loadScope(admin);
  const auto_fixed = [], fixed = new Set();
  for (const r of rows) {
    const row = { lead_no: r.lead_no, field: r.field, value: r.value, to: r.move_to?.key ?? null, action: r.move_to ? 'moved' : 'cleared', wrong_field: !!(r.move_to || r.not_used) };
    try {
      await moveValue(scope, { lead_id: r.lead_id, item_id: r.item_id, from: r.field, ...(r.move_to ? { to: r.move_to.key } : {}), value: r.value });
      if (r.not_used) {
        await Extraction.updateOne({ _id: r.run_id }, { $push: { exceptions: { code: 'not_used', scope: r.scope, field: r.not_used.key, label: r.not_used.label, type: r.type, item_id: r.item_id,
          value: r.value, evidence: r.evidence, status: 'open', reason: `This brand does not use ${r.not_used.label}; the automatic pass had saved it as ${r.label}` } } });
      }
      auto_fixed.push({ ...row, moved: true }); fixed.add(r);
    } catch (e) { auto_fixed.push({ ...row, moved: false, why: e.message }); }
  }
  return { auto_fixed, review: review.filter((r) => !fixed.has(r)) };
}

/**
 * One tenant: the audit, then the automatic fixes, stored. Counts stay as measured (auto_wrong_field: how often the automatic
 * pass got the field wrong); auto_wrong_field_left and the pass check count what is still on leads after the fixes.
 */
export async function auditAndStore(tenantId, { now = Date.now() } = {}) {
  const r = await auditTenant(tenantId, { now });
  const fix = await fixAutoValues(tenantId, r.review);
  const left = r.totals.auto_wrong_field - fix.auto_fixed.filter((f) => f.moved && f.wrong_field).length;
  return QaRun.create({ tenant_id: tenantId, ...r, ...fix, totals: { ...r.totals, auto_wrong_field_left: left }, pass: { ...r.pass, no_auto_wrong_field: left === 0 } });
}

/** Audits every tenant and stores one QaRun each. */
export async function runAudit({ now = Date.now() } = {}) {
  const out = [];
  for (const tenant of await Tenant.find().select('_id').lean()) {
    const r = await auditAndStore(tenant._id, { now });
    out.push({ tenant: String(tenant._id), chats: r.totals.chats, pass: r.pass, auto_fixed: r.auto_fixed.filter((f) => f.moved).length });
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

/**
 * The review list's "Move" (to given): a value accepted on the wrong field goes to the field the chat named; "Clear" (no to):
 * the value is removed (the brand's own text, a visit city). Only while the field still holds that value (and the new one is
 * empty); through updateLead (checks, history, undo). body: { lead_id, item_id (item fields), from, to?, value } -> the lead
 */
export async function moveValue(scope, body = {}) {
  const lead = await getLead(scope, body.lead_id);
  const rb = await loadBrandRules(scope.tenantId, lead.brand_id);
  const from = rb.defs.get(String(body.from ?? '')), to = body.to ? rb.defs.get(String(body.to)) : null;
  if (!from || !['item', 'lead', 'client'].includes(from.scope) || (body.to && (!to || to.scope !== from.scope || to.scope === 'client'))) {
    throw badRequest('from: a field; to (for a move): another field of the same kind');
  }
  const s = { scope: from.scope, field: from.key, item_id: body.item_id };
  if (s.scope === 'item' && !(lead.items ?? []).some((i) => String(i._id) === String(body.item_id))) throw badRequest('item_id: a product on this lead');
  const client = s.scope === 'client' ? await Client.findById(lead.client_id).lean() : null;
  if (!sameValue(heldNow(s, lead, client), body.value)) throw conflict(`${from.label} no longer holds ${body.value}: it was changed since the audit`);
  if (!to) return updateLead(scope, lead._id, { version: lead.version, ...editFor({ ...s, value: null }), reason: `Cleared ${from.label} (AI quality review)` });
  if (!blank(heldNow({ ...s, field: to.key }, lead))) throw conflict(`${to.label} already has a value: change it by hand`);
  const fields = { [to.key]: body.value, [from.key]: null };
  return updateLead(scope, lead._id, {
    version: lead.version, ...(s.scope === 'item' ? { items: [{ id: String(body.item_id), fields }] } : { fields }),
    reason: `Moved from ${from.label} to ${to.label} (AI quality review)`,
  });
}

/**
 * The review list's "Keep": a person checked the accepted value; it leaves the list. A newer pending suggestion for the field
 * (the "new" side) is dismissed. body: { run_id, suggestion_id, new_run_id?, new_suggestion_id? }
 */
export async function keepValue(scope, body = {}) {
  const r = await Extraction.updateOne({ _id: id(body.run_id, 'run_id'), tenant_id: scope.tenantId, suggestions: { $elemMatch: { _id: id(body.suggestion_id, 'suggestion_id'), status: 'accepted' } } },
    { $set: { 'suggestions.$.reviewed_at': new Date(), 'suggestions.$.reviewed_by': scope.user._id } });
  if (!r.matchedCount) throw badRequest('run_id and suggestion_id: an accepted value on the review list');
  if (body.new_run_id && body.new_suggestion_id) {
    await decide(scope, body.new_run_id, { suggestion_ids: [body.new_suggestion_id] }, 'dismiss').catch((e) => { if (e.status !== 400) throw e; });   // decided since
  }
  return { kept: true };
}

/** "Add word" on a learned word: the AI reads it, and a value whose chat words name the field is moved there, for every chat */
export async function addWord(scope, body = {}) {
  const word = String(body.word ?? '').trim().toLowerCase();
  if (!word || word.length > 40) throw badRequest('word: 1 to 40 characters');
  const r = await FieldDef.updateMany({ tenant_id: scope.tenantId, key: String(body.field ?? '') }, { $addToSet: { aliases: word } });
  if (!r.matchedCount) throw badRequest('field: a field of this organisation');
  return { field: body.field, word };
}
