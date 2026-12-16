// The fixes from the Dec 2026 AI audit, end to end with a mocked model: worked-out values, field routing, synonyms, auto-accept
// rules, measurements for a product not on the lead yet, the sweep retrying failed reads, new fields for existing brands, and
// the API audit script (scripts/audit-api.js) itself.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { audit } from '../scripts/audit-api.js';
import { BrandTemplate, Client, Conversation, Extraction, FieldDef, Lead, Message, RequiredRule, Tenant } from '../src/models/index.js';
import { reprocessExceptions } from '../src/services/attention.js';
import { seedCatalogue, splitChestFromBust } from '../src/services/bootstrap.js';
import { trustOf } from '../src/services/extraction.js';
import { setLlm } from '../src/services/llm.js';
import { acceptPending, acceptThresholds, autoAcceptable, backfillProgress, backfillReads, backfillTrust, fillCustomerTimes, sweepUnread } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

let t, o, account;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const upload = async (phone, lines) => ok(await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: `WhatsApp Chat with ${phone}.txt`, text: lines.join('\n') }, o.tokens.priya), 201).id;
const idxOf = async (conv, words) => (await t.api('GET', `/conversations/${conv}?limit=100`, undefined, o.admin)).body.messages.find((m) => m.text.includes(words)).idx;
const byField = (run, f) => run.suggestions.find((s) => s.field === f);

before(async () => {
  t = await startApp(); o = await seedOrg(t);
  for (const k of ['GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];
  account = (await t.api('GET', `/brands/${o.na.id}/whatsapp-accounts`, undefined, o.admin)).body[0];
});
after(async () => { setLlm(null); await t.close(); });

let chatA, runA;
test('a worked-out quote is flagged and capped; wrong fields are routed; words become options; summaries are marked', async () => {
  chatA = await upload('+91 98111 30001', [
    '[01/12/26, 10:00:00 AM] +91 98111 30001: https://shop.com/products/blue-anarkali-set I want this',
    '[01/12/26, 10:05:00 AM] Noor Atelier: We are taking 30% advance. Advance Amount: Rs.7000',
    '[01/12/26, 10:10:00 AM] +91 98111 30001: Bust 38 Waist 32.5 around arm 16 kurta length 45',
    '[01/12/26, 10:12:00 AM] +91 98111 30001: Size small please, I found you online',
    '[01/12/26, 10:15:00 AM] Noor Atelier: Express charges Rs. 1200 each outfit',
  ]);
  const [adv, meas, size, ship] = await Promise.all(['Advance Amount', 'Bust 38', 'Size small', 'Express'].map((w) => idxOf(chatA, w)));
  setLlm(async () => JSON.stringify({
    new_items: [{ product: 'Blue anarkali set', quantity: 3, message: 0, confidence: 0.95, evidence: 'blue-anarkali-set' }],
    suggestions: [
      { field: 'quote_amount', value: '23333.33', message: adv, confidence: 0.8, evidence: 'Advance Amount: Rs.7000' },
      { field: 'shipping_cost', value: 'Rs 3600', message: ship, confidence: 0.9, evidence: 'Express charges Rs. 1200 each outfit' },
      { field: 'bust', item: 1, value: 38, message: meas, confidence: 0.95, evidence: 'Bust 38' },
      { field: 'blouse_length', item: 1, value: 45, message: meas, confidence: 0.9, evidence: 'kurta length 45' },
      { field: 'arm_round', item: 1, value: 16, message: meas, confidence: 0.9, evidence: 'around arm 16' },
      { field: 'blouse_size', item: 1, value: 'Small', message: size, confidence: 0.9, evidence: 'Size small please' },
      { field: 'lead_source', value: 'Online', message: size, confidence: 0.9, evidence: 'I found you online' },
      { field: 'city', value: 'Pune', message: size, confidence: 0.7, evidence: 'customer seems to be from Pune' },
    ],
  }));
  runA = ok(await t.api('POST', `/conversations/${chatA}/extract`, { create_lead: true }, o.tokens.priya), 201);
  assert.deepEqual(runA.exceptions, [], 'nothing is thrown away');
  const q = byField(runA, 'quote_amount');
  assert.deepEqual([q.derived, q.confidence], [true, 0.5], 'a total worked out from the advance is flagged and capped at 0.5');
  assert.equal(byField(runA, 'shipping_cost').derived, true, '1200 each x 3 is not written in the chat');
  assert.equal(byField(runA, 'bust').derived, false);
  assert.equal(byField(runA, 'kurta_length').value, 45, 'a 45 in "blouse length" is a kurta length');
  assert.match(byField(runA, 'kurta_length').note, /Blouse length; the chat says "kurta length"/);
  assert.ok(!byField(runA, 'blouse_length'));
  assert.equal(byField(runA, 'arm_round').value, 16);
  assert.equal(byField(runA, 'blouse_size').value, 'S');
  assert.equal(byField(runA, 'lead_source').value, 'Website');
  assert.equal(byField(runA, 'bust').evidence_type, 'quote');
  assert.equal(byField(runA, 'city').evidence_type, 'paraphrase');
  const s = runA.stats;
  assert.equal(s.found + s.already_filled + s.not_found.length + s.exception_fields, s.fields_offered, 'the counts add up');
});

test('the automatic pass saves only confident, written, non-money values', async () => {
  await acceptPending({ olderThanHours: 0, minConfidence: 0.8 });
  const run = (await t.api('GET', `/conversations/${chatA}/extractions`, undefined, o.admin)).body[0];
  const status = Object.fromEntries(run.suggestions.map((x) => [x.field, x.status]));
  assert.equal(status.bust, 'accepted');
  assert.equal(status.kurta_length, 'pending', 'moved from blouse length by the server: a person checks');
  assert.equal(status.quote_amount, 'pending', 'worked out, and money');
  assert.equal(status.shipping_cost, 'pending', 'money always needs a person');
  assert.equal(status.city, 'pending', 'below 0.8 and not a real quote');
});

test('trust is decided by the server: quote vs paraphrase, worked-out numbers and dates', () => {
  const num = { type: 'number', key: 'sleeve_length' };
  assert.deepEqual(trustOf(num, 10.5, 'sleeve 10½', 'Sleeve 10½ please'), { evidence_type: 'quote', derived: false });
  assert.equal(trustOf(num, 28.5, 'x', 'length twenty-eight, 28 and a half').derived, false);
  assert.equal(trustOf({ type: 'currency', key: 'quote_amount' }, 2333333, 'Advance Rs.7000', 'Advance Rs.7000').derived, true);
  assert.equal(trustOf({ type: 'currency', key: 'quote_amount' }, 8500000, '85,000', 'Total Rs 85,000').derived, false);
  assert.equal(trustOf({ type: 'date', key: 'delivery_deadline' }, '2026-12-15', 'by 15th dec', 'Can it be delivered by 15th dec?').derived, false);
  assert.equal(trustOf({ type: 'date', key: 'delivery_deadline' }, '2026-12-15', 'soon', 'Need it soon').derived, true);
  assert.equal(trustOf({ type: 'date', key: 'event_date' }, '2026-12-11', 'next friday', 'wedding is next friday').derived, false);
  assert.equal(trustOf({ type: 'text', key: 'city' }, 'Pune', 'customer is from Pune', 'I live in Pune').evidence_type, 'paraphrase');
  assert.equal(trustOf({ type: 'text', key: 'city' }, 'Pune', null, 'I live in Pune').evidence_type, 'paraphrase', 'no evidence is not a quote');
});

test('auto-accept: a quote, not worked out, not money, an empty field, and confident enough for the field type', () => {
  const s = { scope: 'item', field: 'bust', type: 'number', value: 38, confidence: 0.85, evidence_type: 'quote', derived: false, previous: null };
  const min = acceptThresholds('{"default":0.8,"text":0.9}');
  assert.deepEqual(min, { default: 0.8, text: 0.9 });
  assert.deepEqual(acceptThresholds('0.7'), { default: 0.7 });
  assert.deepEqual(acceptThresholds('nonsense'), { default: 0.8 });
  assert.equal(autoAcceptable(s, min), true);
  assert.equal(autoAcceptable({ ...s, evidence_type: 'paraphrase' }, min), false, 'a summary waits');
  assert.equal(autoAcceptable({ ...s, evidence_type: null }, min), false, 'not checked yet waits');
  assert.equal(autoAcceptable({ ...s, derived: true }, min), false);
  assert.equal(autoAcceptable({ ...s, previous: 36 }, min), false, 'never overwrites');
  assert.equal(autoAcceptable({ ...s, type: 'text', field: 'city', scope: 'client' }, min), false, 'text needs 0.9 here');
  assert.equal(autoAcceptable({ ...s, type: 'currency', field: 'advance' }, min), false);
  assert.equal(autoAcceptable({ ...s, scope: 'new_item', type: null, field: 'item', value: { product: 'Set', fields: { shipping_cost: 120000 } } }, min), false, 'money inside a new product');
});

test('a field filled by hand after the read is not overwritten by the automatic pass; the backfill fills the trust flags', async () => {
  const conv = await upload('+91 98111 30009', ['[02/12/26, 11:00:00 AM] +91 98111 30009: I live in Jaipur, need a sharara']);
  setLlm(async () => JSON.stringify({ new_items: [{ product: 'Sharara', quantity: 1, message: 0 }], suggestions: [{ field: 'city', value: 'Jaipur', message: 0, confidence: 0.95, evidence: 'I live in Jaipur' }] }));
  const run = ok(await t.api('POST', `/conversations/${conv}/extract`, { create_lead: true }, o.tokens.priya), 201);
  assert.equal(byField(run, 'city').evidence_type, 'quote');

  // an old run: flags missing, as before the server decided them
  await Extraction.collection.updateOne({ _id: new mongoose.Types.ObjectId(run.id) }, { $set: { 'suggestions.$[].evidence_type': null } });
  const b = await backfillTrust();
  assert.ok(b.pending >= 1 && b.auto_candidates >= 1);
  assert.equal(byField((await t.api('GET', `/conversations/${conv}/extractions`, undefined, o.admin)).body[0], 'city').evidence_type, 'quote');

  await Client.updateOne({ _id: (await Lead.findById(run.lead.id)).client_id }, { $set: { city: 'Udaipur' } });
  await acceptPending({ olderThanHours: 0, minConfidence: acceptThresholds() });
  assert.equal(byField((await t.api('GET', `/conversations/${conv}/extractions`, undefined, o.admin)).body[0], 'city').status, 'pending', 'a person decides');
  assert.equal((await Client.findOne({ city: 'Udaipur' })).city, 'Udaipur');
});

test('measurements for a product the chat links to (not on the lead yet) ride on its "Add product" suggestion', async () => {
  const lead = ok(await t.api('POST', '/leads', { brand_id: o.na.id, client: { phone: '+91 98111 30002' }, items: [{ product: 'Sharara' }], confirm_new_purchase: true }, o.tokens.priya), 201);
  const conv = await upload('+91 98111 30002', [
    '[02/12/26, 11:00:00 AM] +91 98111 30002: also this one https://shop.com/products/blue-anarkali-set',
    '[02/12/26, 11:05:00 AM] +91 98111 30002: for the anarkali: Bust 36 Waist 30',
  ]);
  const m = await idxOf(conv, 'Bust 36');
  setLlm(async () => JSON.stringify({ new_items: [], suggestions: [
    { field: 'bust', item: 2, value: 36, message: m, confidence: 0.95, evidence: 'Bust 36' },
    { field: 'waist', item: 2, value: 30, message: m, confidence: 0.95, evidence: 'Waist 30' },
  ] }));
  const run = ok(await t.api('POST', `/conversations/${conv}/extract`, { lead_id: lead.id }, o.tokens.priya), 201);
  assert.deepEqual(run.exceptions, [], 'nothing dropped, nothing left over');
  const add = run.suggestions.find((x) => x.scope === 'new_item');
  assert.deepEqual([add.value.product, add.value.fields], ['Blue Anarkali Set', { bust: 36, waist: 30 }]);
  ok(await t.api('POST', `/extractions/${run.id}/accept`, { suggestion_ids: [add.id] }, o.tokens.priya));
  const after = ok(await t.api('GET', `/leads/${lead.id}`, undefined, o.tokens.priya));
  assert.deepEqual([after.items.length, after.items[1].fields.bust, after.items[1].fields.waist], [2, 36, 30]);
});

let lead2, conv2;
test('no product to put it on, no field for it, or a second value: it waits in "Needs attention" to be saved or dismissed', async () => {
  lead2 = ok(await t.api('POST', '/leads', { brand_id: o.na.id, client: { phone: '+91 98111 30011' }, items: [{ product: 'Sharara' }, { product: 'Lehenga' }], confirm_new_purchase: true }, o.tokens.priya), 201);
  conv2 = await upload('+91 98111 30011', ['[02/12/26, 11:00:00 AM] +91 98111 30011: waist 30, lower back 14, wedding in Pune, actually Jaipur']);
  setLlm(async () => JSON.stringify({ new_items: [], unmapped: [{ text: 'lower back 14', message: 0 }], suggestions: [
    { field: 'waist', value: 30, message: 0, confidence: 0.95, evidence: 'waist 30' },
    { field: 'city', value: 'Pune', message: 0, confidence: 0.6, evidence: 'wedding in Pune' },
    { field: 'city', value: 'Jaipur', message: 0, confidence: 0.9, evidence: 'actually Jaipur' },
  ] }));
  ok(await t.api('POST', `/conversations/${conv2}/extract`, { lead_id: lead2.id }, o.tokens.priya), 201);
  ok(await t.api('POST', `/conversations/${conv2}/extract`, { lead_id: lead2.id }, o.tokens.priya), 201);   // read twice: still listed once
  let list = ok(await t.api('GET', `/leads/${lead2.id}/attention`, undefined, o.tokens.priya));
  assert.deepEqual(list.map((e) => [e.code, e.field, e.value]).sort(), [['conflict', 'city', 'Pune'], ['unassigned', 'waist', 30], ['unmapped', null, 'lower back 14']]);
  assert.match(list[0].message, /lower back 14/, 'with the chat message');

  const waist = list.find((e) => e.code === 'unassigned');
  assert.equal((await t.api('POST', `/leads/${lead2.id}/attention/${waist.id}`, { action: 'apply', field: 'waist', value: 30 }, o.tokens.priya)).status, 400, 'which product?');
  const items = ok(await t.api('GET', `/leads/${lead2.id}`, undefined, o.tokens.priya)).items;
  list = ok(await t.api('POST', `/leads/${lead2.id}/attention/${waist.id}`, { action: 'apply', field: 'waist', item_id: items[1].id, value: 30 }, o.tokens.priya));
  assert.equal(ok(await t.api('GET', `/leads/${lead2.id}`, undefined, o.tokens.priya)).items[1].fields.waist, 30);
  list = ok(await t.api('POST', `/leads/${lead2.id}/attention/${list.find((e) => e.code === 'unmapped').id}`, { action: 'dismiss' }, o.tokens.priya));
  assert.deepEqual(list.map((e) => e.code), ['conflict']);
});

test('past exceptions go through the current mapping once: what fits now becomes a suggestion, the old copies are closed', async () => {
  const msgId = (await Message.findOne({ conversation_id: conv2 }))._id;
  const old = await Extraction.findOne({ lead_id: lead2.id }).sort({ created_at: 1 });
  old.exceptions.push({ code: 'unknown_field', field: 'tummy', item: 1, value: 33, reason: 'no such field (before it existed)', message_id: msgId, evidence: 'waist 30' });
  old.markModified('exceptions'); await old.save();
  const r = await reprocessExceptions();
  assert.ok(r.entries >= 1 && r.suggestions >= 1);
  const latest = (await t.api('GET', `/leads/${lead2.id}/extractions`, undefined, o.tokens.priya)).body[0];
  assert.deepEqual(latest.suggestions.filter((s) => s.field === 'tummy').map((s) => [s.value, s.status, s.derived, s.confidence]), [[33, 'pending', true, 0.5]], '33 is not in the cited message: worked out, capped');
  assert.equal((await Extraction.findById(old._id)).exceptions.at(-1).status, 'reprocessed');
  assert.equal((await reprocessExceptions()).entries, 0, 'once');
});

test('a read that fails does not mark the chat read, and a chat that keeps failing does not hold up the others', async () => {
  const bad = await upload('+91 98111 30003', ['[01/11/26, 09:00:00 AM] +91 98111 30003: Need a lehenga, budget 2 lakh']);   // older: first in line
  const good = await upload('+91 98111 30004', ['[03/12/26, 09:00:00 AM] +91 98111 30004: Need a sherwani for 20 Dec']);
  const conv = (id) => t.api('GET', `/conversations/${id}?limit=1`, undefined, o.admin).then((r) => r.body);
  // the other chats in this file are already read; only these two are unread
  setLlm(async ({ user }) => { if (user.includes('30003') || user.includes('budget 2 lakh')) throw Object.assign(new Error('model down'), { extra: { code: 'llm_error' } }); return JSON.stringify({ new_items: [{ product: 'Sherwani', quantity: 1, message: 0 }], suggestions: [] }); });
  const first = await sweepUnread({ gapMs: 0, max: 1 });
  assert.deepEqual([first.read, first.failed], [0, 1], 'the older chat is tried first and fails');
  assert.equal((await conv(bad)).ai_read_at, null, 'a failed read leaves the chat unread');
  assert.match((await conv(bad)).ai_read_error, /model down/);
  const second = await sweepUnread({ gapMs: 0, max: 1 });
  assert.equal(second.read, 1, 'the next sweep moves on to the chat that was never tried');
  assert.ok((await conv(good)).ai_read_at);
});

test('a field added to the catalogue later is offered to existing brands once, as optional, next to their measurements', async () => {
  const tenant = await Tenant.findOne({ slug: 'test' }).lean();
  await RequiredRule.deleteMany({ tenant_id: tenant._id, field: { $in: ['arm_round', 'order_number'] } });
  await FieldDef.deleteMany({ tenant_id: tenant._id, key: { $in: ['arm_round', 'order_number'] } });
  await seedCatalogue(tenant._id);
  const rules = await RequiredRule.find({ tenant_id: tenant._id, brand_id: o.na.id, field: { $in: ['arm_round', 'bust', 'order_number', 'quote_amount'] } }).lean();
  const at = (f) => rules.find((r) => r.field === f);
  assert.deepEqual([at('arm_round').stage, at('arm_round').level], [at('bust').stage, 'optional']);
  assert.equal(at('order_number').stage, at('quote_amount').stage);
  await RequiredRule.deleteMany({ tenant_id: tenant._id, field: 'arm_round' });
  await seedCatalogue(tenant._id);
  assert.equal(await RequiredRule.countDocuments({ tenant_id: tenant._id, field: 'arm_round' }), 0, 'removed by an admin: not added back');
});

test('the words in the quote decide the field; ranges and fractions are read; what has no field is kept as unmapped', async () => {
  ok(await t.api('PATCH', `/brands/${o.na.id}/fields/arm_round`, { stage: 'Quoted', level: 'optional' }, o.admin));   // removed by the test above
  const conv = await upload('+91 98111 30010', [
    '[03/12/26, 10:00:00 AM] +91 98111 30010: https://shop.com/products/blue-anarkali-set this one',
    '[03/12/26, 10:05:00 AM] +91 98111 30010: Tummy at fullest – 36. Upper 36 Bust 38 Under 32.5 Skirt waist 32.5',
    '[03/12/26, 10:06:00 AM] +91 98111 30010: hip 40-42, around arm 16, sleeve 10½, lower back 14',
  ]);
  const [a, b] = await Promise.all(['Tummy', 'hip 40'].map((w) => idxOf(conv, w)));
  setLlm(async () => JSON.stringify({
    new_items: [{ product: 'Blue anarkali set', quantity: 1, message: 0, confidence: 0.95, evidence: 'blue-anarkali-set' }],
    suggestions: [
      { field: 'waist', item: 1, value: 36, message: a, confidence: 0.95, evidence: 'Tummy at fullest – 36' },
      { field: 'bust', item: 1, value: 38, message: a, confidence: 0.95, evidence: 'Bust 38' },
      { field: 'waist', item: 1, value: 32.5, message: a, confidence: 0.9, evidence: 'Skirt waist 32.5' },
      { field: 'hip', item: 1, value: '40-42', message: b, confidence: 0.9, evidence: 'hip 40-42' },
      { field: 'armhole', item: 1, value: 16, message: b, confidence: 0.9, evidence: 'around arm 16' },
      { field: 'sleeve_length', item: 1, value: '10½', message: b, confidence: 0.9, evidence: 'sleeve 10½' },
    ],
    unmapped: [{ text: 'lower back 14', message: b, item: 1 }],
  }));
  const run = ok(await t.api('POST', `/conversations/${conv}/extract`, { create_lead: true }, o.tokens.priya), 201);
  const v = (f) => byField(run, f)?.value;
  assert.deepEqual([v('tummy'), v('bottom_waist'), v('arm_round'), v('bust'), v('hip'), v('sleeve_length')], [36, 32.5, 16, 38, 42, 10.5]);
  assert.ok(!byField(run, 'waist') && !byField(run, 'armhole'), 'nothing left in the near-miss fields');
  assert.match(byField(run, 'tummy').note, /Waist; the chat says "tummy/);
  assert.match(byField(run, 'hip').note, /range \(40-42\)/);
  assert.equal(byField(run, 'bust').note, null);
  assert.deepEqual(run.exceptions.map((e) => [e.code, e.value]), [['unmapped', 'lower back 14']]);
});

test('bust and chest are two fields again: menswear asks for chest, saved bust values are never moved', async () => {
  const tenant = await Tenant.findOne({ slug: 'test' }).lean();
  // a tenant from the merged days: bust "Bust / chest" with chest as its word, chest switched off, every brand asking for bust
  await FieldDef.updateOne({ tenant_id: tenant._id, key: 'bust' }, { $set: { label: 'Bust / chest', aliases: ['bust', 'full bust', 'chest'] } });
  await FieldDef.updateOne({ tenant_id: tenant._id, key: 'chest' }, { $set: { active: false } });
  await RequiredRule.deleteMany({ tenant_id: tenant._id, field: 'chest' });
  await RequiredRule.updateOne({ tenant_id: tenant._id, brand_id: o.vm.id, record_type: 'lead', field: 'waist' }, { $set: { field: 'bust' } });
  const before = await RequiredRule.findOne({ tenant_id: tenant._id, brand_id: o.vm.id, field: 'bust' }).lean();
  const lead = ok(await t.api('POST', '/leads', { brand_id: o.vm.id, client: { phone: '+91 98111 30020' }, items: [{ product: 'Sherwani' }], confirm_new_purchase: true }, o.admin), 201);
  await Lead.updateOne({ _id: lead.id }, { $set: { 'items.0.fields.bust': 40 } });
  const pending = await Extraction.create({ tenant_id: tenant._id, brand_id: o.vm.id, lead_id: lead.id, conversation_id: new mongoose.Types.ObjectId(), model: 'x',
    suggestions: [{ scope: 'item', field: 'bust', label: 'Bust / chest', type: 'number', value: 41, status: 'pending' }] });

  assert.equal(await splitChestFromBust(tenant._id), true);
  const def = async (k) => FieldDef.findOne({ tenant_id: tenant._id, key: k }).lean();
  assert.deepEqual([(await def('bust')).label, (await def('bust')).aliases], ['Bust', ['bust', 'full bust']]);
  assert.deepEqual([(await def('chest')).active, (await def('chest')).aliases], [true, ['chest']]);
  const rule = (b, f) => RequiredRule.findOne({ tenant_id: tenant._id, brand_id: b, field: f }).lean();
  assert.deepEqual([(await rule(o.vm.id, 'chest')).level, (await rule(o.vm.id, 'chest')).stage, (await rule(o.vm.id, 'bust')).level], [before.level, before.stage, 'optional'], 'menswear asks for chest; bust stays in view');
  const naBust = await rule(o.na.id, 'bust');
  assert.deepEqual([(await rule(o.na.id, 'chest')).level, (await rule(o.na.id, 'chest')).stage, naBust.level], ['optional', naBust.stage, 'needed'], 'womenswear keeps bust, chest offered');
  assert.equal((await Lead.findById(lead.id).lean()).items[0].fields.bust, 40, 'a saved value is never moved');
  assert.deepEqual((await Extraction.findById(pending._id).lean()).suggestions.map((x) => [x.field, x.label]), [['chest', 'Chest']], 'a pending menswear suggestion is a chest');
  const men = await BrandTemplate.findOne({ tenant_id: tenant._id, key: 'menswear' }).lean();
  assert.ok(men.field_keys.includes('chest') && !men.field_keys.includes('bust'));
  assert.equal(await splitChestFromBust(tenant._id), false, 'once');
});

test('the words table: seeded once for existing fields, editable by an admin, shared fields only by an admin', async () => {
  const tenant = await Tenant.findOne({ slug: 'test' }).lean();
  await FieldDef.updateOne({ tenant_id: tenant._id, key: 'tummy' }, { $unset: { aliases: 1 } });
  await seedCatalogue(tenant._id);
  assert.ok((await FieldDef.findOne({ tenant_id: tenant._id, key: 'tummy' })).aliases.includes('belly'), 'filled in for a field from before the table');
  // the 10 Dec word fixes reach tenants seeded with the old words
  await FieldDef.updateOne({ tenant_id: tenant._id, key: 'bust' }, { $set: { aliases: ['bust', 'full bust', 'chest'] } });
  await FieldDef.updateOne({ tenant_id: tenant._id, key: 'dress_length' }, { $set: { aliases: ['dress length', 'gown length'] } });
  await FieldDef.updateOne({ tenant_id: tenant._id, key: 'occasion_type' }, { $set: { options: ['Wedding', 'Engagement', 'Sangeet', 'Reception', 'Festive', 'Other'] } });
  await seedCatalogue(tenant._id);
  const word = async (k) => (await FieldDef.findOne({ tenant_id: tenant._id, key: k }).lean()).aliases;
  assert.deepEqual([await word('bust'), await word('dress_length')], [['bust', 'full bust'], ['gown length', 'maxi length']]);
  assert.deepEqual((await FieldDef.findOne({ tenant_id: tenant._id, key: 'occasion_type' }).lean()).options, ['Wedding', 'Engagement', 'Sangeet', 'Mehendi', 'Haldi', 'Reception', 'Festive', 'Other']);
  assert.ok((await word('kurta_length')).includes('dress length'));
  const saved = ok(await t.api('PATCH', `/brands/${o.na.id}/fields/hip`, { aliases: ['hip', 'Seat', 'lower hip'] }, o.admin));
  assert.deepEqual(saved.fields.find((f) => f.key === 'hip').aliases, ['hip', 'seat', 'lower hip']);
  await seedCatalogue(tenant._id);
  assert.deepEqual((await FieldDef.findOne({ tenant_id: tenant._id, key: 'hip' })).aliases, ['hip', 'seat', 'lower hip'], 'an edit is never reset');
  assert.equal((await t.api('PATCH', `/brands/${o.na.id}/fields/hip`, { aliases: ['x'] }, o.tokens.priya)).status, 403);
  assert.equal((await t.api('PATCH', `/brands/${o.na.id}/fields/blouse_size`, { value_aliases: { tiny: 'XXS' } }, o.admin)).status, 400, 'only real options');
});

test('a long chat is read whole, in overlapping parts; answers merge, the latest value wins; a re-read reads only new parts', async () => {
  const before = process.env.EXTRACT_MAX_CHARS;
  process.env.EXTRACT_MAX_CHARS = '1500';
  try {
    const pad = ' '.repeat(0) + 'and some more chat about the outfit, colours, delivery, fabrics and the wedding plans'.repeat(1);
    const lines = Array.from({ length: 24 }, (_, i) => `[04/12/26, 10:${String(i).padStart(2, '0')}:00 AM] +91 98111 30012: ${i === 1 ? 'I live in Pune' : i === 2 ? 'Bust 36 for the lehenga' : i === 22 ? 'we moved, now in Jaipur' : i === 23 ? 'blouse too: waist 30' : `message ${i} ${pad}`}`);
    const conv = await upload('+91 98111 30012', lines);
    const calls = [];
    setLlm(async ({ user }) => {
      calls.push(user);
      const has = (n) => user.includes(`[${n}] CUSTOMER`);
      const out = { suggestions: [], new_items: [] };
      if (has(1)) out.suggestions.push({ field: 'city', value: 'Pune', message: 1, confidence: 0.9, evidence: 'I live in Pune' });
      if (has(2)) { out.new_items.push({ product: 'Lehenga', quantity: 1, message: 2 }); out.suggestions.push({ field: 'bust', item: 1, value: 36, message: 2, confidence: 0.95, evidence: 'Bust 36' }); }
      if (has(22)) out.suggestions.push({ field: 'city', value: 'Jaipur', message: 22, confidence: 0.8, evidence: 'now in Jaipur' });
      if (has(23)) { out.new_items.push({ product: 'Blouse', quantity: 1, message: 23 }); out.suggestions.push({ field: 'waist', item: 1, value: 30, message: 23, confidence: 0.95, evidence: 'waist 30' }); }
      return JSON.stringify(out);
    });
    const run = ok(await t.api('POST', `/conversations/${conv}/extract`, { create_lead: true }, o.tokens.priya), 201);
    assert.ok(calls.length > 1 && calls[0].includes('part 1 of'), 'read in parts');
    assert.ok(calls[0].includes('[0] CUSTOMER') && calls.at(-1).includes('[23] CUSTOMER'), 'from the first line to the last');
    assert.deepEqual([run.stats.parts, run.stats.truncated, run.stats.messages_read], [calls.length, false, 24]);
    assert.equal(byField(run, 'city').value, 'Jaipur', 'the latest word wins');
    assert.deepEqual(run.exceptions.filter((e) => e.code === 'conflict').map((e) => e.value), ['Pune']);
    const lead = ok(await t.api('GET', `/leads/${run.lead.id}`, undefined, o.tokens.priya));
    assert.deepEqual(lead.items.map((i) => i.product), ['Lehenga', 'Blouse'], 'each part\'s "item 1" is its own product');
    const item = (p) => lead.items.find((i) => i.product === p).id;
    assert.deepEqual([run.suggestions.find((s) => s.field === 'bust').item_id, run.suggestions.find((s) => s.field === 'waist').item_id], [item('Lehenga'), item('Blouse')]);
    const s = run.stats;
    assert.equal(s.found + s.already_filled + s.not_found.length + s.exception_fields, s.fields_offered);

    await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: 'WhatsApp Chat with +91 98111 30012.txt', text: [...lines, '[04/12/26, 11:30:00 AM] +91 98111 30012: hip 40'].join('\n') }, o.tokens.priya);
    calls.length = 0;
    ok(await t.api('POST', `/conversations/${conv}/extract`, { lead_id: run.lead.id }, o.tokens.priya), 201);
    assert.equal(calls.length, 1, 'a re-read reads only the part with the new line');
    assert.ok(calls[0].includes('NEW [24]'));
  } finally { if (before === undefined) delete process.env.EXTRACT_MAX_CHARS; else process.env.EXTRACT_MAX_CHARS = before; }
});

test('EXTRACT_MAX_PARTS=1 reads the first part once, not the whole chat', async () => {
  const before = [process.env.EXTRACT_MAX_CHARS, process.env.EXTRACT_MAX_PARTS];
  Object.assign(process.env, { EXTRACT_MAX_CHARS: '1500', EXTRACT_MAX_PARTS: '1' });
  try {
    const text = Array.from({ length: 24 }, (_, i) => `[04/12/26, 10:${String(i).padStart(2, '0')}:00 AM] +91 98111 30013: message ${i} and some more chat about the outfit, colours, delivery, fabrics and the wedding plans`).join('\n');
    const calls = [];
    setLlm(async ({ user }) => { calls.push(user); return JSON.stringify({ suggestions: [], new_items: [] }); });
    ok(await t.api('POST', '/leads/read-chat', { brand_id: o.na.id, text }, o.tokens.priya));
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('[0] CUSTOMER') && !calls[0].includes('[23] CUSTOMER'));
  } finally {
    for (const [k, v] of [['EXTRACT_MAX_CHARS', before[0]], ['EXTRACT_MAX_PARTS', before[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('the API audit script runs against the app and its pass criteria hold for what the fixes control', async () => {
  const r = await audit(async (path) => ok(await t.api('GET', path, undefined, o.admin)));
  assert.ok(r.chats >= 3);
  assert.equal(r.pass.derived_money, true, 'no worked-out money accepted or at 0.8+');
  assert.ok(r.derivedMoney.some((d) => d.field === 'quote_amount' && d.flagged && d.status === 'pending'));
  assert.equal(r.pass.bad_item, true);
  assert.equal(r.pass.invalid_value, true);
  assert.equal(r.pass.stale, true);
});

test('a staff-only reply does not trigger a read; the time of the last customer message is filled in for old chats', async () => {
  const conv = await upload('+91 98111 30013', ['[05/12/26, 10:00:00 AM] +91 98111 30013: Need a kurta set']);
  setLlm(async () => JSON.stringify({ new_items: [{ product: 'Kurta set', quantity: 1, message: 0 }], suggestions: [] }));
  ok(await t.api('POST', `/conversations/${conv}/extract`, { create_lead: true, confirm_new_purchase: true }, o.tokens.priya), 201);
  await Conversation.updateOne({ _id: conv }, { $set: { ai_read_at: new Date('2026-12-05T12:00:00Z') } });
  await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: 'WhatsApp Chat with +91 98111 30013.txt', text: ['[05/12/26, 10:00:00 AM] +91 98111 30013: Need a kurta set', '[06/12/26, 10:00:00 AM] Noor Atelier: Sure, sharing the catalogue'].join('\n') }, o.tokens.priya);
  const c = await Conversation.findById(conv).lean();
  assert.ok(c.last_msg_at > c.ai_read_at && c.last_customer_msg_at < c.ai_read_at, 'staff wrote after the read, the customer did not');
  const read = [];
  setLlm(async ({ user }) => { read.push(user); return '{"suggestions":[],"new_items":[]}'; });
  await sweepUnread({ gapMs: 0 });
  assert.ok(!read.some((u) => u.includes('Need a kurta set')), 'not read again for a staff reply');

  await Conversation.updateOne({ _id: conv }, { $set: { last_customer_msg_at: null } });
  assert.ok(await fillCustomerTimes() >= 1);
  assert.equal(+(await Conversation.findById(conv).lean()).last_customer_msg_at, +c.last_customer_msg_at);
});

test('the one-time re-read: chats read by an old model are read again whole, on open leads only, once', async () => {
  const lead = ok(await t.api('POST', '/leads', { brand_id: o.na.id, client: { phone: '+91 98111 30014' }, items: [{ product: 'Sharara' }], confirm_new_purchase: true }, o.tokens.priya), 201);
  const conv = await upload('+91 98111 30014', ['[05/12/26, 10:00:00 AM] +91 98111 30014: Bust 36 for the sharara', '[05/12/26, 10:01:00 AM] +91 98111 30014: waist 30']);
  setLlm(async () => '{"suggestions":[],"new_items":[]}');
  const old = ok(await t.api('POST', `/conversations/${conv}/extract`, { lead_id: lead.id }, o.tokens.priya), 201);
  await Extraction.updateOne({ _id: old.id }, { $set: { model: 'openai/gpt-oss-20b' } });
  await Conversation.updateMany({}, { $unset: { backfill_round: 1 } });                 // as chats read before this round
  // a chat whose only lead is lost: a full re-read must not start a new lead from old messages
  const lost = ok(await t.api('POST', '/leads', { brand_id: o.na.id, client: { phone: '+91 98111 30015' }, items: [{ product: 'Lehenga' }], confirm_new_purchase: true }, o.tokens.priya), 201);
  const conv2 = await upload('+91 98111 30015', ['[05/12/26, 10:00:00 AM] +91 98111 30015: Bust 34']);
  const old2 = ok(await t.api('POST', `/conversations/${conv2}/extract`, { lead_id: lost.id }, o.tokens.priya), 201);
  await Extraction.updateOne({ _id: old2.id }, { $set: { model: 'openai/gpt-oss-20b' } });
  await Lead.updateOne({ _id: lost.id }, { $set: { stage_type: 'lost', stage: 'Lost' } });
  await Conversation.updateMany({}, { $unset: { backfill_round: 1 } });

  process.env.OPENAI_API_KEY = 'test';                                  // so today's model is known (the mock still answers)
  try {
    const read = [];
    setLlm(async ({ user }) => { read.push(user); return { text: '{"suggestions":[],"new_items":[]}', model: 'gpt-5-mini' }; });
    const r = await backfillReads({ gapMs: 0 });
    assert.ok(r.reasons.old_model >= 1 && r.skipped >= 1, JSON.stringify(r));
    assert.deepEqual([backfillProgress.phase, backfillProgress.running, backfillProgress.checked >= 2], ['done', false, true], 'the page sees every stage');
    const mine = read.find((u) => u.includes('Bust 36 for the sharara'));
    assert.ok(mine && mine.includes('[0] CUSTOMER') && !mine.includes('NEW ['), 'the whole chat, not only new lines');
    assert.ok(!read.some((u) => u.includes('+91 98111 30015')), 'the lost lead\'s chat is not read');
    assert.equal(await Lead.countDocuments({ 'items.product': 'Lehenga', stage_type: 'open', client_id: (await Lead.findById(lost.id)).client_id }), 0);
    assert.equal((await backfillReads({ gapMs: 0 })).candidates, 0, 'once per round');
  } finally { delete process.env.OPENAI_API_KEY; }
});
