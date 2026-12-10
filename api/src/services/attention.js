// "Needs attention" on a lead: what the AI read in the chat that could not become a suggestion (no field for it, no product
// to put it on, out of a field's limits, a second value for one field). Nothing is dropped: a person applies each entry to a
// field (and product), or dismisses it. Entries are the exceptions of the lead's runs, addressed "<run id>.<index>"; the
// same entry from several runs is shown once, and deciding it decides every copy.
import { badRequest, notFound } from '../lib/errors.js';
import { Client, Conversation, Extraction, Lead, Message } from '../models/index.js';
import { editFor, holdsValue, readContext, validateOutput } from './extraction.js';
import { getLead, updateLead } from './leads.js';
import { loadBrandRules } from './rules.js';

// codes a person must look at; the others (computed, not_allowed, not_a_price, staff_text) are the server rightly refusing a wrong value
export const ATTENTION = ['bad_item', 'invalid_value', 'unmapped', 'unassigned', 'unknown_field', 'not_used', 'conflict', 'mixed_currency', 'visit_location'];
const ITEM_ATTRS = ['quantity', 'wearer', 'unit_price'];
const keyOf = (e) => `${e.code}|${e.field ?? ''}|${JSON.stringify(e.value ?? null)}|${e.message_id ?? ''}`;

// one entry per distinct exception; refs = its open copies. A copy re-read later ('reprocessed') counts for nothing.
async function entries(tenantId, leadId) {
  return openEntries(await Extraction.find({ tenant_id: tenantId, lead_id: leadId }).sort({ created_at: -1 }).select('exceptions created_at').lean());
}

/** The open queue entries of these runs (newest first). Also used by the audit job (services/qa.js). */
export function openEntries(runs) {
  const seen = new Map();
  for (const r of runs) {
    r.exceptions.forEach((e, i) => {
      if (!ATTENTION.includes(e.code) || e.status === 'reprocessed') return;
      const k = keyOf(e);
      if (!seen.has(k)) seen.set(k, { ...e, refs: [], at: r.created_at });
      const entry = seen.get(k);
      if ((e.status ?? 'open') === 'open') entry.refs.push(`${r._id}.${i}`);
      else entry.closed = true;                                          // decided on one copy = decided
    });
  }
  return [...seen.values()].filter((e) => !e.closed && e.refs.length);
}

const mark = (refs, set) => Promise.all(refs.map((ref) => {
  const [run, i] = ref.split('.');
  return Extraction.updateOne({ _id: run }, { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`exceptions.${i}.${k}`, v])) });
}));

/**
 * Old unmapped entries that hold no value (chit-chat, image ids: today's filter) or quote the brand's own message are closed
 * ('reprocessed': they count for nothing), without the AI. -> how many
 */
export async function tidyUnmapped(tenantId = null) {
  const open = { code: 'unmapped', status: { $in: ['open', null] } };
  const runs = await Extraction.find({ ...(tenantId ? { tenant_id: tenantId } : {}), exceptions: { $elemMatch: open } }).select('exceptions').lean();
  const ids = runs.flatMap((r) => r.exceptions.filter((e) => e.code === 'unmapped' && e.message_id).map((e) => e.message_id));
  const staff = new Set((await Message.find({ _id: { $in: ids }, role: 'staff' }).select('_id').lean()).map((m) => String(m._id)));
  const refs = runs.flatMap((r) => r.exceptions.map((e, i) => [e, `${r._id}.${i}`]))
    .filter(([e]) => e.code === 'unmapped' && (e.status ?? 'open') === 'open' && (!holdsValue(e.value) || staff.has(String(e.message_id))))
    .map(([, ref]) => ref);
  await mark(refs, { status: 'reprocessed' });
  return refs.length;
}

export async function attentionFor(scope, leadId) {
  const lead = await getLead(scope, leadId);
  const list = await entries(scope.tenantId, lead._id);
  const texts = new Map((await Message.find({ _id: { $in: list.map((e) => e.message_id).filter(Boolean) } }).select('text').lean()).map((m) => [String(m._id), m.text]));
  return list.map((e) => ({
    id: e.refs[0], code: e.code, scope: e.scope ?? null, field: e.field ?? null, label: e.label ?? null, type: e.type ?? null, item_id: e.item_id ?? null,
    value: e.value ?? null, note: e.note ?? null, reason: e.reason, evidence: e.evidence ?? null, message: texts.get(String(e.message_id)) ?? null,
    message_id: e.message_id ?? null, at: e.at,
  }));
}

/** body: { action: 'dismiss' } | { action: 'apply', field, item_id (item fields), value } -> the lead's list as it is now */
export async function resolveAttention(scope, leadId, ref, body = {}) {
  const lead = await getLead(scope, leadId);
  const e = (await entries(scope.tenantId, lead._id)).find((x) => x.refs.includes(String(ref)));
  if (!e) throw notFound('Entry');
  if (!['apply', 'dismiss'].includes(body.action)) throw badRequest('action: apply or dismiss');
  if (body.action === 'apply') {
    const rb = await loadBrandRules(scope.tenantId, lead.brand_id);
    const field = String(body.field ?? e.field ?? '');
    const def = rb.defs.get(field) ?? (ITEM_ATTRS.includes(field) ? { scope: 'item' } : null);
    if (!def) throw badRequest('Choose the field this goes in');
    if (def.scope === 'item' && !body.item_id) throw badRequest('Choose the product this is for');
    // the same checks as any manual edit (updateLead); a value the chat gave is kept on the lead's history with its message
    await updateLead(scope, lead._id, {
      version: lead.version, ...editFor({ scope: def.scope, field, item_id: body.item_id, value: body.value === undefined ? e.value : body.value }),
      source: 'chat', source_message_id: e.message_id ? String(e.message_id) : undefined, reason: 'From the chat (needs attention)',
    });
  }
  // applied_field: where a person put it; the audit learns the chat's words for that field from it (qa.js learned_words)
  await mark(e.refs, { status: body.action === 'apply' ? 'resolved' : 'dismissed', decided_by: scope.user._id, decided_at: new Date(), ...(body.action === 'apply' ? { applied_field: String(body.field ?? e.field ?? '') } : {}) });
  return attentionFor(scope, lead._id);
}

// codes the newer mapping (fields, words, products) may now place
const AGAIN = ['bad_item', 'invalid_value', 'unknown_field', 'not_used'];

/**
 * Once per exception: past bad_item / invalid_value / unknown_field / not_used entries of open leads go through today's
 * mapping. What now fits becomes a pending suggestion on the lead's latest run (confidence 0.6: a person decides); what
 * still does not becomes a new entry; the old copies are marked 'reprocessed'. Runs at each start; idempotent.
 */
export async function reprocessExceptions() {
  const out = { leads: 0, entries: 0, suggestions: 0, still_open: 0, closed_leads: 0 };
  for (const leadId of await Extraction.distinct('lead_id', { exceptions: { $elemMatch: { code: { $in: AGAIN }, status: { $nin: ['reprocessed', 'resolved', 'dismissed'] }, reprocessed: { $ne: true } } } })) {
    const lead = await Lead.findById(leadId).lean();
    const latest = await Extraction.findOne({ lead_id: leadId }).sort({ created_at: -1 });
    if (!lead || !latest) continue;
    if (lead.stage_type !== 'open') { out.closed_leads++; continue; }                 // nothing to fill; the entries stay visible
    const todo = (await entries(lead.tenant_id, leadId)).filter((e) => AGAIN.includes(e.code) && !e.reprocessed);
    if (!todo.length) continue;
    const conv = await Conversation.findById(latest.conversation_id).lean();
    const ctx = await readContext(lead.tenant_id, conv);
    const client = await Client.findById(lead.client_id).lean();
    const idxOf = new Map([...ctx.msg].map(([i, id]) => [String(id), i]));
    const v = validateOutput({
      new_items: [],
      suggestions: todo.map((e) => ({ field: e.field, item: e.item, value: e.value, message: idxOf.get(String(e.message_id)), confidence: 0.6, evidence: e.evidence })),
    }, { ...ctx, client, lead, addItems: [] });
    const pending = new Set(latest.suggestions.filter((s) => s.status === 'pending').map((s) => `${s.scope}|${s.field}|${s.item_id ?? ''}`));
    const add = v.suggestions.filter((s) => !pending.has(`${s.scope}|${s.field}|${s.item_id ?? ''}`));
    latest.suggestions.push(...add);
    latest.exceptions.push(...v.exceptions.map((x) => ({ ...x, reprocessed: true })));
    latest.markModified('exceptions');
    await latest.save();
    await mark(todo.flatMap((e) => e.refs), { status: 'reprocessed' });
    out.leads++; out.entries += todo.length; out.suggestions += add.length; out.still_open += v.exceptions.length;
  }
  return out;
}
