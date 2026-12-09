// The fixes from the Dec 2026 AI audit, end to end with a mocked model: worked-out values, field routing, synonyms, auto-accept
// rules, measurements for a product not on the lead yet, the sweep retrying failed reads, new fields for existing brands, and
// the API audit script (scripts/audit-api.js) itself.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { audit } from '../scripts/audit-api.js';
import { FieldDef, RequiredRule, Tenant } from '../src/models/index.js';
import { seedCatalogue } from '../src/services/bootstrap.js';
import { setLlm } from '../src/services/llm.js';
import { acceptPending, sweepUnread } from '../src/services/whatsappInbound.js';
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
  assert.ok(!byField(runA, 'blouse_length'));
  assert.equal(byField(runA, 'arm_round').value, 16);
  assert.equal(byField(runA, 'blouse_size').value, 'S');
  assert.equal(byField(runA, 'lead_source').value, 'Website');
  assert.equal(byField(runA, 'bust').evidence_type, 'quote');
  assert.equal(byField(runA, 'city').evidence_type, 'paraphrase');
  const s = runA.stats;
  assert.equal(s.found + s.already_filled + s.not_found.length, s.fields_offered, 'the counts add up');
});

test('the automatic pass saves only confident, written, non-money values', async () => {
  await acceptPending({ olderThanHours: 0, minConfidence: 0.8 });
  const run = (await t.api('GET', `/conversations/${chatA}/extractions`, undefined, o.admin)).body[0];
  const status = Object.fromEntries(run.suggestions.map((x) => [x.field, x.status]));
  assert.equal(status.bust, 'accepted');
  assert.equal(status.kurta_length, 'accepted');
  assert.equal(status.quote_amount, 'pending', 'worked out, and money');
  assert.equal(status.shipping_cost, 'pending', 'money always needs a person');
  assert.equal(status.city, 'pending', 'below 0.8 and not a real quote');
});

test('measurements for a product that is not on the lead ride on its "Add product" suggestion and are saved with it', async () => {
  const conv = await upload('+91 98111 30002', [
    '[02/12/26, 11:00:00 AM] +91 98111 30002: I want a custom anarkali',
    '[02/12/26, 11:05:00 AM] +91 98111 30002: Bust 36 Waist 30',
  ]);
  const m = await idxOf(conv, 'Bust 36');
  setLlm(async () => JSON.stringify({ new_items: [], suggestions: [
    { field: 'bust', item: 1, value: 36, message: m, confidence: 0.95, evidence: 'Bust 36' },
    { field: 'waist', item: 1, value: 30, message: m, confidence: 0.95, evidence: 'Waist 30' },
  ] }));
  const run = ok(await t.api('POST', `/conversations/${conv}/extract`, { create_lead: true }, o.tokens.priya), 201);
  assert.ok(!run.exceptions.some((e) => e.code === 'bad_item'), 'no bad_item: nothing is dropped');
  const add = run.suggestions.find((x) => x.scope === 'new_item');
  assert.deepEqual(add.value.fields, { bust: 36, waist: 30 });
  ok(await t.api('POST', `/extractions/${run.id}/accept`, { suggestion_ids: [add.id] }, o.tokens.priya));
  const lead = ok(await t.api('GET', `/leads/${run.lead.id}`, undefined, o.tokens.priya));
  assert.deepEqual([lead.items.length, lead.items[0].fields.bust, lead.items[0].fields.waist], [1, 36, 30]);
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

test('the API audit script runs against the app and its pass criteria hold for what the fixes control', async () => {
  const r = await audit(async (path) => ok(await t.api('GET', path, undefined, o.admin)));
  assert.ok(r.chats >= 3);
  assert.equal(r.pass.derived_money, true, 'no worked-out money accepted or at 0.8+');
  assert.ok(r.derivedMoney.some((d) => d.field === 'quote_amount' && d.flagged && d.status === 'pending'));
  assert.equal(r.pass.bad_item, true);
  assert.equal(r.pass.invalid_value, true);
  assert.equal(r.pass.stale, true);
});
