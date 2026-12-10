// The daily AI quality audit (services/qa.js) through its admin API: stale chats, recall, wrongly accepted values, auto-saved money.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FIELD_DEFS } from '../src/catalogue.js';
import { Extraction, Lead } from '../src/models/index.js';
import { setLlm } from '../src/services/llm.js';
import { acceptPending, acceptThresholds, autoAcceptable } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

let t, o, account;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const upload = async (phone, lines) => ok(await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: `WhatsApp Chat with ${phone}.txt`, text: lines.map((l, i) => `[01/12/26, 10:0${i}:00 AM] ${l.startsWith('S: ') ? `Noor Atelier: ${l.slice(3)}` : `${phone}: ${l}`}`).join('\n') }, o.tokens.priya), 201).id;

before(async () => {
  t = await startApp(); o = await seedOrg(t);
  for (const k of ['GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];
  account = (await t.api('GET', `/brands/${o.na.id}/whatsapp-accounts`, undefined, o.admin)).body[0];
});
after(async () => { setLlm(null); await t.close(); });

test('the audit covers every chat by brand and model, and lists accepted values that look wrong without changing them', async () => {
  const chat = await upload('+91 98333 50001', ['Anarkali set', 'Around arm 16 bust 36', 'Wedding on 15th Jan', 'S: Advance Amount: Rs.10,620']);
  setLlm(async () => JSON.stringify({
    new_items: [{ product: 'Anarkali set', quantity: 1, message: 0, confidence: 0.95, evidence: 'Anarkali set' }],
    suggestions: [
      { field: 'arm_round', item: 1, value: 16, message: 1, confidence: 0.9, evidence: 'Around arm 16' },
      { field: 'bust', item: 1, value: 36, message: 1, confidence: 0.9, evidence: 'bust 36' },
      { field: 'quote_amount', value: '35400', message: 3, confidence: 0.8, evidence: 'Advance Amount: Rs.10,620' },
    ],
  }));
  const run = ok(await t.api('POST', `/conversations/${chat}/extract`, { create_lead: true, confirm_new_purchase: true }, o.tokens.priya), 201);
  // as an old run would hold them: the arm round saved as the armhole and the worked-out quote, both by the automatic pass
  await Extraction.updateOne({ _id: run.id }, { $set: { 'suggestions.$[a].field': 'armhole', 'suggestions.$[a].status': 'accepted', 'suggestions.$[a].auto': true, 'suggestions.$[q].status': 'accepted', 'suggestions.$[q].auto': true } },
    { arrayFilters: [{ 'a.field': 'arm_round' }, { 'q.field': 'quote_amount' }] });
  await Lead.updateOne({ _id: run.lead.id }, { $set: { 'items.0.fields.armhole': 16, 'fields.quote_amount': 3540000 } });
  await upload('+91 98333 50002', ['Do you have this in red?']);                                    // never read: stale

  const qa = ok(await t.api('POST', '/qa/run', {}, o.admin), 201);
  assert.equal(qa.totals.chats, 2, 'every chat with a customer message, linked or not');
  assert.equal(qa.totals.stale, 1);
  assert.deepEqual([qa.totals.read, qa.totals.silent_drops, qa.totals.flags_missing], [1, 0, 0]);
  assert.deepEqual([qa.totals.auto_money_or_derived, qa.totals.auto_wrong_field], [1, 1]);
  assert.deepEqual([qa.pass.no_auto_money_or_derived, qa.pass.no_auto_wrong_field], [false, false]);
  assert.deepEqual([qa.totals.deadline_chats, qa.totals.deadline_found], [1, 0], 'the wedding date was said and not read');
  assert.equal(qa.totals.measurement_mentions, 2);
  assert.ok(qa.by_brand.some((b) => b.brand === 'Noor Atelier' && b.chats === 2));
  assert.deepEqual(qa.by_model.map((m) => m.model).sort(), ['never read', run.model].sort());
  assert.deepEqual([qa.totals.read, qa.totals.read_no_lead, qa.totals.never_read, qa.totals.coverage], [1, 0, 1, 50]);
  assert.deepEqual([qa.totals.drops_unmeasured, qa.totals.wrong_field_auto, qa.totals.review_by_kind.wrong_field, qa.totals.measurement_mentions_read], [0, 1, 1, 2]);
  const arm = qa.review.find((r) => r.field === 'armhole');
  assert.match(arm.why.join(), /around arm/);
  assert.deepEqual([arm.move_to.key, arm.auto, arm.lead_no], ['arm_round', true, run.lead.lead_no]);
  assert.ok(qa.review.find((r) => r.field === 'quote_amount').why.some((w) => /worked out/.test(w)) && qa.review.find((r) => r.field === 'quote_amount').auto);

  assert.ok(ok(await t.api('GET', '/unread-chats', undefined, o.admin)).unread >= 1, 'the button says how many it will read');
  const page = ok(await t.api('GET', '/qa', undefined, o.admin));
  assert.equal(page.latest.totals.chats, 2);
  assert.equal(page.history.length, 1);
  assert.equal((await t.api('GET', '/qa', undefined, o.tokens.priya)).status, 403, 'admins only');

  // Move: only on a click, only while the old field still holds the value and the new one is empty
  const body = { lead_id: arm.lead_id, item_id: arm.item_id, from: 'armhole', to: 'arm_round', value: 16 };
  assert.equal((await t.api('POST', '/qa/move', body, o.tokens.priya)).status, 403);
  ok(await t.api('POST', '/qa/move', body, o.admin));
  const item = (await Lead.findById(run.lead.id).lean()).items[0];
  assert.deepEqual([item.fields.arm_round, item.fields.armhole ?? null], [16, null]);
  assert.equal((await t.api('POST', '/qa/move', body, o.admin)).status, 409, 'already moved');
  const again = ok(await t.api('POST', '/qa/run', {}, o.admin), 201);
  assert.ok(!again.review.some((r) => r.field === 'armhole'), 'a fixed value drops off the list');
  assert.equal(again.totals.auto_wrong_field, 0);
});

test('auto-accept never saves a measurement on a field other than the one the chat names', async () => {
  const measures = FIELD_DEFS.filter((d) => d.unit === 'in' && d.aliases?.length);
  const min = acceptThresholds();
  const s = (field, value, evidence) => ({ scope: 'item', field, type: 'number', value, evidence, confidence: 0.95, evidence_type: 'quote', derived: false, previous: null, item_id: 'i1' });
  // the nine of 9 Dec, as patterns
  for (const [field, value, evidence] of [['chest', 38, 'bust 38'], ['waist', 32.5, 'Skirt waist 32.5'], ['arm_round', 14.5, 'armhole 14.5'],
    ['kurta_length', 58, 'jacket length 58'], ['dress_length', 44.5, 'anarkali length 44.5'], ['bust', 38, '38']]) {
    assert.equal(autoAcceptable(s(field, value, evidence), min, { measures }), false, `${evidence} is not ${field}`);
  }
  for (const [field, value, evidence] of [['bust', 38, 'bust 38'], ['chest', 40, 'chest 40'], ['bottom_waist', 32.5, 'Skirt waist 32.5'], ['armhole', 14.5, 'Armhole 14.5'],
    ['garment_length', 58, 'jacket length 58'], ['kurta_length', 44.5, 'anarkali length 44.5'], ['waist', 30, 'Bust 38 Waist 30']]) {
    assert.equal(autoAcceptable(s(field, value, evidence), min, { measures }), true, `${evidence} is ${field}`);
  }
  assert.equal(autoAcceptable(s('bust', 38, 'bust 38'), min, { measures, open: new Set(['item|bust|']) }), false, 'an open exception on the field waits');
  assert.equal(autoAcceptable({ ...s('item', null, 'Anarkali'), scope: 'new_item', type: null, value: { product: 'Anarkali', fields: { bust: 38 } } }, min, { measures }), false, 'measurements on a new product wait');

  // the automatic pass: an old run whose "bust 38" sits on chest is left for a person; the waist next to it is saved
  const chat = await upload('+91 98333 50003', ['Kurta set', 'Bust 38 Waist 30']);
  setLlm(async () => JSON.stringify({ new_items: [{ product: 'Kurta set', quantity: 1, message: 0, confidence: 0.95, evidence: 'Kurta set' }],
    suggestions: [{ field: 'bust', item: 1, value: 38, message: 1, confidence: 0.95, evidence: 'Bust 38' }, { field: 'waist', item: 1, value: 30, message: 1, confidence: 0.95, evidence: 'Waist 30' }] }));
  const run = ok(await t.api('POST', `/conversations/${chat}/extract`, { create_lead: true, confirm_new_purchase: true }, o.tokens.priya), 201);
  await Extraction.updateOne({ _id: run.id }, { $set: { 'suggestions.$[b].field': 'chest' } }, { arrayFilters: [{ 'b.field': 'bust' }] });
  await acceptPending({ olderThanHours: 0, minConfidence: min });
  const after = (await Extraction.findById(run.id).lean()).suggestions;
  assert.deepEqual([after.find((x) => x.field === 'chest').status, after.find((x) => x.field === 'waist').status], ['pending', 'accepted']);
});

test('words people teach by hand are offered once and become a rule for every chat with one click', async () => {
  const chat = await upload('+91 98333 50004', ['Blouse', 'lower back 9']);
  setLlm(async () => JSON.stringify({ new_items: [{ product: 'Blouse', quantity: 1, message: 0, confidence: 0.95, evidence: 'Blouse' }], suggestions: [],
    unmapped: [{ text: 'lower back 9', message: 1, item: 1 }] }));
  const run = ok(await t.api('POST', `/conversations/${chat}/extract`, { create_lead: true, confirm_new_purchase: true }, o.tokens.priya), 201);
  const lead = ok(await t.api('GET', `/leads/${run.lead.id}`, undefined, o.tokens.priya));
  const entry = ok(await t.api('GET', `/leads/${run.lead.id}/attention`, undefined, o.tokens.priya)).find((e) => e.code === 'unmapped');
  // a person puts it in a field (here waist, a field this brand uses): the audit learns "lower back" for that field
  ok(await t.api('POST', `/leads/${run.lead.id}/attention/${entry.id}`, { action: 'apply', field: 'waist', item_id: lead.items[0].id, value: 30 }, o.tokens.priya));
  const qa = ok(await t.api('POST', '/qa/run', {}, o.admin), 201);
  const w = qa.learned_words.find((x) => x.word === 'lower back');
  assert.deepEqual([w.field, w.n], ['waist', 1]);
  assert.equal((await t.api('POST', '/qa/add-word', { field: 'waist', word: 'lower back' }, o.tokens.priya)).status, 403);
  ok(await t.api('POST', '/qa/add-word', { field: 'waist', word: 'Lower back' }, o.admin));
  const after = ok(await t.api('POST', '/qa/run', {}, o.admin), 201);
  assert.ok(!after.learned_words.some((x) => x.word === 'lower back'), 'once it is a word, it is no longer offered');
  assert.equal((await t.api('POST', '/qa/add-word', { field: 'nope', word: 'x' }, o.admin)).status, 400);
});
