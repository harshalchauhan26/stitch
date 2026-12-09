// Chat -> suggestions (docs/EXTRACTION_FLOW.md). The LLM never writes to a lead: every proposed value goes through the same
// checks as a manual edit and becomes a pending suggestion; rejected values are kept as exceptions with the reason.
// Only a NEW lead (with its product lines) is written without a click, so the suggestions have a lead to attach to.
import fs from 'node:fs';
import { CLIENT_PATHS } from '../catalogue.js';
import { badRequest, conflict, HttpError, notFound } from '../lib/errors.js';
import { detectCurrency, toMinorUnits } from '../lib/amounts.js';
import { conditionHolds, isFilled, parseFieldValue, valueOf } from '../lib/fields.js';
import { firstLink, pickCatalogue } from '../lib/productMatch.js';
import { id, ids, int, str, todayIso } from '../lib/validate.js';
import { Client, Conversation, Extraction, Lead, Message, Product } from '../models/index.js';
import { clientInput } from './clients.js';
import { getConversation, linkLead } from './conversations.js';
import { complete } from './llm.js';
import { createLead, getLead, updateLead, writableDef } from './leads.js';
import { recountLeads } from './recount.js';
import { loadBrandRules } from './rules.js';

// An amount whose evidence mentions a tracking / order / invoice number and shows no currency is a reference number, not a price.
const REFERENCE_WORDS = /track|awb|consignment|waybill|airway|courier|ship global|\border\s*(no|number|id|#)|invoice|\bref(erence)?\b/i;
const CURRENCY_MARK = /[₹$£€]|\b(rs|inr|usd|gbp|aed|eur|rupees?|dollars?|lakh|lac|crore)\b|\d\s?k\b/i;
const GUIDE = fs.readFileSync(new URL('../prompts/extraction.md', import.meta.url), 'utf8');

// Groq's on-demand tier allows 8,000 tokens a minute (answer included), so only the newest part of a long chat is sent.
// EXTRACT_MAX_CHARS overrides it.
const maxChars = () => Number(process.env.EXTRACT_MAX_CHARS) || 8_000;

// Text compares ignoring case and surrounding spaces, everything else by value; used to skip suggestions that change nothing.
const same = (a, b) => (typeof a === 'string' && typeof b === 'string' ? a.trim().toLowerCase() === b.trim().toLowerCase() : JSON.stringify(a ?? null) === JSON.stringify(b ?? null));

// The model talks in rupees ("2 lakh"), the database stores paise. A range or anything unclear is returned untouched so
// normal parsing refuses it instead of guessing.
const money = toMinorUnits;

// Item attributes live on the item itself, not in item.fields, and are not all in field_defs, so they get their own validators.
const ATTR = {
  quantity: (v) => int(v, 'Quantity', { min: 1, max: 50 }),
  wearer: (v) => str(v, 'Wearer', { max: 120 }),
  unit_price: (v) => int(money(v), 'Price per piece', { min: 0 }),
};
// Not catalogue fields, but chats often mention them, so they are offered to the model too.
const EXTRA_ITEM = [
  { key: 'wearer', label: 'Wearer (who the outfit is for)', scope: 'item', type: 'text' },
  { key: 'unit_price', label: 'Price per piece', scope: 'item', type: 'currency' },
];

// ---------------------------------------------------------------- what the model may fill

/**
 * Fields a chat could supply, keyed by field key: { def, stage, level }. Built from the brand's required_rules, so unused
 * fields are never offered. Excludes computed fields (from payments), phone (identifies the client) and product (an item).
 */
export function fillable(rb) {
  const out = new Map();
  for (const stage of rb.pipeline.open) {
    for (const r of rb.rules.lead) {
      const d = rb.defs.get(r.field);
      if (r.stage !== stage || !d || d.computed || out.has(d.key) || ['phone', 'product'].includes(d.key)) continue;
      out.set(d.key, { def: d, stage, level: r.level });
    }
  }
  return out;
}

// Drops empty values: every token counts against Groq's per-minute limit.
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== ''));
// field_defs.applies_when as readable text, e.g. "country is not India"
const cond = (c) => c && `${c.field} ${c.op === 'eq' ? 'is' : 'is not'} ${c.value}`;

export function schemaFor(fill) {
  const list = [...fill.values()].map(({ def, stage, level }) => compact({
    key: def.key, label: def.label, scope: def.scope, type: def.type, options: def.options, unit: def.unit, min: def.min, max: def.max,
    hint: def.hint, done_when: def.done_values, only_when: cond(def.applies_when), stage, level,
  }));
  for (const e of EXTRA_ITEM) if (!fill.has(e.key)) list.push(compact({ ...e, level: 'optional' }));
  return list;
}

/**
 * schemaFor() as one line per field, about half the size of the JSON, so schema plus chat fit Groq's token limit.
 * e.g. `blouse_size | item | select | one of: XS / S / M / L / XL / XXL / Custom`
 */
export function schemaText(fill) {
  const line = (f) => [
    f.key, f.scope, f.unit ? `${f.type} in ${f.unit}${f.min != null ? ` ${f.min}-${f.max}` : ''}` : f.type,
    f.options && `one of: ${f.options.join(' / ')}`, f.done_when && `counts only as ${f.done_when.join(' / ')}`, f.only_when && `only when ${f.only_when}`, f.hint,
  ].filter(Boolean).join(' | ');
  return `key | scope | type | notes\n${schemaFor(fill).map(line).join('\n')}`;
}

const activeItems = (lead) => (lead.items || []).filter((i) => !i.removed_at);
const rupees = (p) => (p == null ? null : p / 100);

/**
 * system = guide + fillable fields + catalogue; user = what is already known + the numbered chat.
 * Chat lines look like `[12] CUSTOMER (+91 ...): text`; the number becomes source_message_id. A chat longer than maxChars()
 * keeps its newest lines. Returns { system, user, read, truncated }.
 */
export function buildPrompt({ rb, fill, client, lead, products, linked = [], messages, today }) {
  const items = activeItems(lead);
  // the item numbers here (1, 2 ...) are the ones the model must use when it answers about an item
  const known = {
    today, brand: rb.brand.name, lead_stage: lead.stage ?? rb.pipeline.open[0],
    customer: compact({ name: client.name, email: client.email, city: client.city, whatsapp_consent: client.whatsapp_consent === 'Unknown' ? null : client.whatsapp_consent, customer_type: client.customer_type }),
    lead_fields: lead.fields ?? {},
    items: items.map((i, n) => ({ item: n + 1, product: i.product, quantity: i.quantity, wearer: i.wearer, unit_price_rupees: rupees(i.unit_price), fields: i.fields ?? {} })),
  };
  const lines = messages.map((m) => `[${m.idx}] ${m.role.toUpperCase()} (${m.sender ?? '?'}): ${m.text || ''}${m.media ? ` <${m.media}>` : ''}`);
  let used = 0, from = lines.length;
  while (from > 0 && used + lines[from - 1].length < maxChars()) used += lines[--from].length + 1;
  // the newest message alone is over the budget (a pasted brief): send its start rather than an empty chat
  if (from === lines.length && lines.length) lines[--from] = `${lines[from].slice(0, maxChars())} …`;
  const sent = new Set(linked.map((p) => p.sku));                    // products whose page link the customer pasted: certainly what they mean
  const catalogue = products.slice(0, 30).map((p) => `${p.sku} | ${p.name} | ${rupees(p.base_price) ?? '-'}${sent.has(p.sku) ? ' | LINK SENT BY CUSTOMER' : ''}`).join('\n');
  const system = `${GUIDE}\n\n## Fields you may fill\n${schemaText(fill)}\n\n## Product catalogue (sku | name | price in rupees). A product marked LINK SENT BY CUSTOMER is the exact one they linked: use its sku\n${catalogue || '(none)'}`;
  const omitted = from ? `(${from} earlier messages are not shown)\n` : '';
  return { system, user: `## Already known\n${JSON.stringify(known)}\n\n## Chat\n${omitted}${lines.slice(from).join('\n')}`, read: lines.length - from, truncated: from > 0 };
}

// The model may wrap its JSON in a ```json fence. Anything that is not a JSON object fails the run with a 502.
export function parseJson(text) {
  const s = String(text ?? '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { const j = JSON.parse(s); if (j && typeof j === 'object' && !Array.isArray(j)) return j; } catch { /* below */ }
  throw new HttpError(502, 'The model did not return valid JSON, so nothing was read from this chat', { code: 'llm_bad_output', raw: String(text ?? '').slice(0, 500) });
}

// ---------------------------------------------------------------- checking what came back (pure, no database)

/**
 * Models sometimes put the product under suggestions ("product" / "sku") instead of new_items, which would leave the lead
 * with no item and reject every item field. Lift them into new_items; the model's own new_items win if given.
 */
export function liftProducts(out) {
  const list = Array.isArray(out?.suggestions) ? out.suggestions : [];
  const lifted = new Map(), rest = [];
  for (const s of list) {
    const key = String(s?.field ?? '').trim();
    if (key !== 'product' && key !== 'sku') { rest.push(s); continue; }
    const n = Number(s.item) || 1;                                   // no item number means the first product
    const cur = lifted.get(n) ?? { message: s.message, confidence: s.confidence, evidence: s.evidence };
    if (key === 'product') cur.product = s.value; else cur.sku = s.value;
    lifted.set(n, cur);
  }
  if (!lifted.size) return out;
  const asked = Array.isArray(out.new_items) ? out.new_items : [];
  const items = [...lifted].map(([n, i]) => ({ ...i, product: i.product ?? i.sku, quantity: list.find((s) => s?.field === 'quantity' && (Number(s.item) || 1) === n)?.value }));
  return { ...out, suggestions: rest, new_items: asked.length ? asked : items };
}

const clamp = (c) => (Number.isFinite(Number(c)) && c !== null && c !== '' ? Math.min(1, Math.max(0, Number(c))) : null);
// capped so one bad answer cannot bloat the document
const evidenceOf = (s) => (s?.evidence ? String(s.evidence).slice(0, 200) : null);

/**
 * The products the model wants on the lead -> { items, exceptions }. Matched to the catalogue by SKU, exact name, or the one
 * linked product; otherwise kept by name. ctx: { products: Map(SKU -> product), msg: Map(chat line number -> message id) }
 */
export function readNewItems(out, { products, msg, linked = [] }) {
  const items = [], exceptions = [];
  for (const n of Array.isArray(out?.new_items) ? out.new_items : []) {
    const at = { scope: 'new_item', field: 'item', message_id: msg.get(Number(n?.message)) ?? null, evidence: evidenceOf(n) };
    let product, quantity = 1;
    try { product = str(n?.product, 'Product', { required: true, max: 200 }); if (n.quantity != null) quantity = int(n.quantity, 'Quantity', { min: 1, max: 50 }); }
    catch (e) { exceptions.push({ ...at, code: 'invalid_value', value: n?.product ?? null, reason: e.message }); continue; }
    const only = linked.length === 1 && (out.new_items?.length ?? 0) === 1 ? linked[0] : null;
    const p = (n.sku && products.get(String(n.sku).trim().toUpperCase())) || [...products.values()].find((x) => x.name.toLowerCase() === product.toLowerCase()) || only || null;
    items.push({ product, product_id: p?._id ?? null, quantity, confidence: clamp(n.confidence), source_message_id: at.message_id, evidence: at.evidence });
  }
  return { items, exceptions };
}

/**
 * The model's answer -> { suggestions, exceptions, keys }. A value is kept only if the manual edit path would accept it;
 * anything else becomes an exception with a code and reason. Empty values, unchanged values and weaker duplicates are
 * dropped quietly. ctx.addItems: products to propose for an EXISTING lead.
 */
export function validateOutput(out, ctx) {
  const { rb, fill, client, lead, msg } = ctx;
  const items = activeItems(lead);
  const kept = new Map(), exceptions = [];

  // A lead holds ONE currency (detected from each amount's own symbol): the quote's currency, else the most common one,
  // becomes the `currency` suggestion; amounts in another currency become exceptions.
  const asked = Array.isArray(out?.suggestions) ? out.suggestions : [];
  const moneyDef = (s) => (rb.defs.get(String(s?.field ?? '').trim()) ?? EXTRA_ITEM.find((e) => e.key === String(s?.field ?? '').trim()));
  const priced = asked.filter((s) => moneyDef(s)?.type === 'currency' && detectCurrency(s.value)).map((s) => ({ s, code: detectCurrency(s.value) }));
  const tally = priced.reduce((m, p) => m.set(p.code, (m.get(p.code) ?? 0) + 1), new Map());
  const main = priced.find((p) => p.s.field === 'quote_amount')?.code ?? [...tally].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const other = new Set(priced.filter((p) => p.code !== main).map((p) => p.s));
  const suggestions0 = [...asked];
  const first = priced.find((p) => p.code === main);
  if (first && !asked.some((s) => String(s?.field).trim() === 'currency')) {
    suggestions0.push({ field: 'currency', value: main, message: first.s.message, confidence: first.s.confidence, evidence: first.s.evidence });
  }
  const raise = (s, code, reason, scope = null) => exceptions.push({ code, scope, field: s?.field ?? null, item: s?.item ?? null, value: s?.value ?? null, reason, message_id: msg.get(Number(s?.message)) ?? null, evidence: evidenceOf(s) });

  for (const s of suggestions0) {
    if (s?.value === null || s?.value === undefined || String(s.value).trim() === '') continue;        // nothing found is not an error
    if (other.has(s)) { raise(s, 'mixed_currency', `This lead has one currency (${main}) but this amount is in ${detectCurrency(s.value)}. Enter it by hand, or on its own lead`, 'lead'); continue; }
    const key = String(s.field ?? '').trim();
    const attr = ATTR[key];
    const def = rb.defs.get(key) ?? EXTRA_ITEM.find((e) => e.key === key);
    if (def?.type === 'currency' && REFERENCE_WORDS.test(String(s.evidence ?? '')) && !CURRENCY_MARK.test(String(s.evidence ?? ''))) { raise(s, 'not_a_price', 'The chat line is about a tracking, order or invoice number, not a price'); continue; }
    if (!def) { raise(s, 'unknown_field', `Stitch has no field called "${key}"`); continue; }
    if (def.computed) { raise(s, 'computed', `${def.label} is filled in by Stitch from payments and cannot be set from a chat`); continue; }
    if (key === 'phone') { raise(s, 'not_allowed', 'The phone number identifies the customer and is not changed from a chat'); continue; }
    if (key === 'product') { raise(s, 'not_allowed', 'Products are added as items, not as a field'); continue; }
    if (!attr && !fill.has(key)) { raise(s, 'not_used', `This brand does not use "${def.label}"`); continue; }

    const scope = def.scope;
    let item = null;
    if (scope === 'item') {
      item = items[Number(s.item) - 1];
      if (!item) { raise(s, 'bad_item', `Item ${s.item ?? '(none given)'} is not on this lead${items.length ? ` (it has ${items.length})` : ''}. Add the product first, then read the chat again`, 'item'); continue; }
    }

    // the same checks a manual edit goes through
    let value, current;
    try {
      if (scope === 'client') {
        value = parseFieldValue(def, s.value);
        clientInput({ [CLIENT_PATHS[key]]: value });                                                  // email format, consent and customer type lists
        current = client?.[CLIENT_PATHS[key]];
      } else if (attr) {
        value = attr(s.value);
        current = item[key];
      } else {
        writableDef(rb, key, scope);                                                                  // exists, visible for the brand, not computed
        value = parseFieldValue(def, def.type === 'currency' ? money(s.value) : s.value);            // dates, select casing, cm -> inches, rupees -> paise
        current = scope === 'item' ? item.fields?.[key] : lead.fields?.[key];
      }
    } catch (e) { raise(s, 'invalid_value', e.message, scope); continue; }
    if (value === null || same(value, current)) continue;

    // one suggestion per field (per item): the more confident one wins
    const k = `${scope}|${key}|${item?._id ?? ''}`;
    const conf = clamp(s.confidence);
    if (kept.has(k) && (kept.get(k).confidence ?? 0) >= (conf ?? 0)) continue;
    kept.set(k, {
      scope, field: key, label: def.label, type: def.type, item_id: item?._id ?? null, value, previous: current ?? null,
      confidence: conf, evidence: evidenceOf(s), source_message_id: msg.get(Number(s.message)) ?? null,
    });
  }

  // products the chat adds to a lead that already exists wait for a person; a new lead gets them at creation
  const suggestions = [...kept.values()];
  if (ctx.addItems) {
    const have = new Set(items.map((i) => i.product.toLowerCase()));
    for (const n of ctx.addItems) {
      if (have.has(n.product.toLowerCase())) continue;
      suggestions.push({ scope: 'new_item', field: 'item', label: 'Add product', type: null, item_id: null, previous: null,
        value: { product: n.product, product_id: n.product_id ? String(n.product_id) : null, quantity: n.quantity }, confidence: n.confidence, evidence: n.evidence, source_message_id: n.source_message_id });
    }
  }
  return { suggestions, exceptions, keys: new Set([...kept.keys()]) };
}

/**
 * Per offered field (per item for item fields): "suggested", "filled" already, or "not_found".
 * Fields whose applies_when condition does not hold are left out.
 */
export function coverage(fill, { rb, client, lead, keys }) {
  const rows = [];
  // level decides whether a Yes/No "No" counts as filled (same rule as the gap engine)
  const mark = (def, item, level) => {
    const ctx = { client, lead, item };
    if (!conditionHolds(def.applies_when, rb.defs, ctx)) return;
    const state = keys.has(`${def.scope}|${def.key}|${item?._id ?? ''}`) ? 'suggested' : isFilled(def, valueOf(def, ctx), level) ? 'filled' : 'not_found';
    rows.push({ field: def.key, label: def.label, item_id: item?._id ?? null, state });
  };
  for (const { def, level } of fill.values()) {
    if (def.scope === 'item') activeItems(lead).forEach((i) => mark(def, i, level)); else mark(def, null, level);
  }
  return rows;
}

// ---------------------------------------------------------------- running it

export const extractionDto = (e) => ({
  id: e._id, lead_id: e.lead_id, conversation_id: e.conversation_id, model: e.model, created_at: e.created_at, stats: e.stats, exceptions: e.exceptions,
  suggestions: e.suggestions.map((s) => ({
    id: s._id, scope: s.scope, field: s.field, label: s.label, type: s.type, item_id: s.item_id, value: s.value, previous: s.previous,
    confidence: s.confidence, evidence: s.evidence, source_message_id: s.source_message_id, status: s.status, error: s.error,
  })),
});

/**
 * One run over a chat. body: { lead_id } to fill an open lead, or { create_lead: true, owner_id?, confirm_new_purchase? }.
 * Order matters: every check that can refuse runs BEFORE the LLM call (a refusal costs nothing), and a new lead is created
 * only AFTER the model answered (a failed call leaves no empty lead).
 */
export async function extractFromChat(scope, conversationId, body = {}, { onlyIfFound = false } = {}) {   // onlyIfFound: internal (automatic reads), never from a request
  const conv = await getConversation(scope, conversationId);          // 404 for another brand's chat
  const createNew = body.create_lead === true;
  if (!createNew && !body.lead_id) throw badRequest('Say which lead to fill (lead_id), or send create_lead: true to start a new lead from this chat');
  let lead = null;
  if (!createNew) {
    lead = await getLead(scope, body.lead_id);
    if (String(lead.brand_id) !== String(conv.brand_id)) throw badRequest('This chat is on another brand\'s WhatsApp number, so it cannot fill this lead');
    if (lead.stage_type !== 'open') throw conflict(`This lead is ${lead.stage}, so it can no longer be filled from a chat`, { code: 'lead_closed' });
  }
  const client = await Client.findById(conv.client_id).lean();
  // one lead = one purchase: same warning as adding a lead by hand
  if (createNew && body.confirm_new_purchase !== true) {
    const open = await Lead.findOne({ tenant_id: scope.tenantId, client_id: client._id, brand_id: conv.brand_id, stage_type: 'open' }).select('lead_no').lean();
    if (open) throw conflict(`${client.name || client.phone_e164} already has open lead ${open.lead_no}. Fill that one, or send confirm_new_purchase: true if this chat is a separate purchase.`, { code: 'open_lead_exists', lead_id: open._id, lead_no: open.lead_no });
  }

  const rb = await loadBrandRules(scope.tenantId, conv.brand_id);
  const fill = fillable(rb);
  const [messages, productList] = await Promise.all([
    Message.find({ conversation_id: conv._id }).sort({ idx: 1 }).lean(),
    Product.find({ tenant_id: scope.tenantId, brand_id: conv.brand_id, active: true }).select('sku name base_price handle').sort({ name: 1 }).limit(3000).lean(),
  ]);
  const products = new Map(productList.map((p) => [p.sku, p]));
  const msg = new Map(messages.map((m) => [m.idx, m._id]));           // chat line number -> message id
  const { shown, linked } = pickCatalogue(productList, messages.map((m) => m.text));
  const prompt = buildPrompt({ rb, fill, client, lead: lead ?? { items: [], fields: {} }, products: shown, linked, messages, today: todayIso() });
  const { text, model, cutOff } = await complete(prompt);
  // the sweep (whatsappInbound.js) skips the chat until something newer arrives; set only after the model answered,
  // so a failed call is retried at the next sweep
  await Conversation.updateOne({ _id: conv._id }, { $set: { ai_read_at: new Date() } });
  if (cutOff) throw new HttpError(502, 'The model\'s answer was cut off before it finished. Raise EXTRACT_MAX_TOKENS, or read a shorter chat', { code: 'llm_cut_off' });
  const out = liftProducts(parseJson(text));
  // no product from the model and none on the lead: the chat's first product link names it
  const link = firstLink(messages);
  if (link && !out.new_items?.length && !(lead?.items ?? []).some((i) => !i.removed_at)) {
    const known = linked.find((p) => String(p.handle).toLowerCase() === link.handle);
    out.new_items = [{ product: known?.name ?? link.name, sku: known?.sku ?? null, quantity: 1, message: link.idx, confidence: 0.95, evidence: `product link: /products/${link.handle}` }];
  }

  // a new lead gets its products now (via createLead, so its checks apply); an existing lead gets "Add product" suggestions
  const extra = [];
  // an automatic read only starts a lead when the chat gave something ("hi" does not)
  if (createNew && onlyIfFound && !out.new_items?.length && !out.suggestions?.length) return null;
  let addItems = null, warnings = [], created = false;
  if (createNew) {
    const ni = readNewItems(out, { products, msg, linked });
    extra.push(...ni.exceptions);
    const r = await createLead(scope, {
      brand_id: String(conv.brand_id), owner_id: body.owner_id, intake_method: 'Chat export', confirm_new_purchase: body.confirm_new_purchase,
      client: { phone: client.phone_e164, ...(client.name ? { name: client.name } : {}) },
      items: ni.items.map((i) => (i.product_id ? { product_id: String(i.product_id), quantity: i.quantity } : { product: i.product, quantity: i.quantity })),
    });
    lead = await getLead(scope, r.id);
    warnings = r.warnings; created = true;
  } else {
    const ni = readNewItems(out, { products, msg, linked });
    extra.push(...ni.exceptions);
    addItems = ni.items;
  }

  // validated against the lead as it is now, so a new lead's "item 1" exists
  const ctx = { rb, fill, client, lead, products, msg, addItems };
  const v = validateOutput(out, ctx);
  const rows = coverage(fill, { rb, client, lead, keys: v.keys });
  const stats = {
    messages_total: messages.length, messages_read: prompt.read, truncated: prompt.truncated, fields_offered: fill.size + EXTRA_ITEM.length,
    suggested: v.suggestions.length, exceptions: v.exceptions.length + extra.length,
    found: rows.filter((r) => r.state === 'suggested').length, already_filled: rows.filter((r) => r.state === 'filled').length,
    not_found: rows.filter((r) => r.state === 'not_found').map(({ field, label, item_id }) => ({ field, label, item_id })),
  };
  // a new run replaces the pending suggestions of earlier runs for this lead (they are marked dismissed, not deleted)
  await Extraction.updateMany({ tenant_id: scope.tenantId, lead_id: lead._id }, { $set: { 'suggestions.$[s].status': 'dismissed' } }, { arrayFilters: [{ 's.status': 'pending' }] });
  const ex = await Extraction.create({
    tenant_id: scope.tenantId, brand_id: conv.brand_id, lead_id: lead._id, conversation_id: conv._id, model, requested_by: scope.user._id,
    stats, suggestions: v.suggestions, exceptions: [...extra, ...v.exceptions],
  });
  try { await linkLead(scope, conv._id, { lead_id: String(lead._id), note: 'Read by the model' }); }
  catch (e) { if (e.status !== 409) throw e; }                                                          // already linked
  return { ...extractionDto(ex), lead: { id: lead._id, lead_no: lead.lead_no, created }, warnings };
}

// another brand's run answers 404
async function loadExtraction(scope, extractionId) {
  const ex = await Extraction.findOne({ _id: id(extractionId, 'extraction id'), tenant_id: scope.tenantId });
  if (!ex || !scope.canSeeBrand(ex.brand_id)) throw notFound('Extraction');
  return ex;
}

// One suggestion as a PATCH /leads/:id body, so updateLead gives version check, audit, gap recount and undo.
function editFor(s) {
  switch (s.scope) {
    case 'client': return { client: { [CLIENT_PATHS[s.field]]: s.value } };
    case 'lead': return { fields: { [s.field]: s.value } };
    case 'new_item': return { items: [{ ...(s.value.product_id ? { product_id: s.value.product_id } : { product: s.value.product }), quantity: s.value.quantity }] };
    // item: quantity / wearer / unit_price sit on the item itself, everything else in item.fields
    default: return ATTR[s.field]
      ? { items: [{ id: String(s.item_id), [s.field]: s.value }] }
      : { items: [{ id: String(s.item_id), fields: { [s.field]: s.value } }] };
  }
}

/**
 * Accept or dismiss a run's pending suggestions (body.suggestion_ids, or all). Each accept is its own updateLead with a
 * fresh version; one that no longer applies is marked failed and the rest still go through.
 */
export async function decide(scope, extractionId, body, action) {
  const ex = await loadExtraction(scope, extractionId);
  const want = ids(body?.suggestion_ids, 'suggestion_ids');
  const pending = ex.suggestions.filter((s) => s.status === 'pending' && (!want || want.some((w) => w.equals(s._id))));
  if (!pending.length) throw badRequest('Nothing pending to decide');
  let applied = 0, failed = 0, clientChanged = false;
  for (const s of pending) {
    s.decided_by = scope.user._id; s.decided_at = new Date();
    if (action === 'dismiss') { s.status = 'dismissed'; continue; }
    try {
      const lead = await getLead(scope, ex.lead_id);                                                     // fresh version for each edit
      await updateLead(scope, lead._id, {
        version: lead.version, ...editFor(s), source: 'chat', source_message_id: s.source_message_id ? String(s.source_message_id) : undefined,
        reason: 'Accepted from a chat suggestion',
      });
      s.status = 'accepted'; applied++;
      if (s.scope === 'client') clientChanged = true;
    } catch (e) { s.status = 'failed'; s.error = e.message; failed++; }
  }
  await ex.save();
  // a client detail (email, city ...) can change the gaps of the client's other open leads too
  if (clientChanged) await recountLeads(scope.tenantId, { client_id: (await getLead(scope, ex.lead_id)).client_id });
  return { ...extractionDto(ex), applied, failed };
}
