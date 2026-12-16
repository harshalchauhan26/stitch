// The daily AI quality audit (services/qa.js) through its admin API: stale chats, recall, wrongly accepted values, auto-saved money.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FIELD_DEFS } from '../src/catalogue.js';
import { Extraction, Lead, Message, User } from '../src/models/index.js';
import { openEntries } from '../src/services/attention.js';
import { dateIn, extractFromChat, holdsValue, routeMeasures, routeUnmapped } from '../src/services/extraction.js';
import { setLlm } from '../src/services/llm.js';
import { loadScope } from '../src/services/scope.js';
import { acceptPending, acceptThresholds, autoAcceptable } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

let t, o, account;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const adminScope = async (leadId) => loadScope(await User.findOne({ tenant_id: (await Lead.findById(leadId).lean()).tenant_id, role: 'admin' }));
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
  assert.deepEqual([qa.totals.auto_money_or_derived, qa.totals.auto_wrong_field], [1, 1], 'counted as measured');
  assert.deepEqual([qa.pass.no_auto_money_or_derived, qa.pass.no_auto_wrong_field, qa.totals.auto_wrong_field_left], [false, true, 0], 'judged after the fix');
  assert.deepEqual([qa.totals.deadline_chats, qa.totals.deadline_found], [1, 0], 'the wedding date was said and not read');
  assert.equal(qa.totals.measurement_mentions, 2);
  assert.ok(qa.by_brand.some((b) => b.brand === 'Noor Atelier' && b.chats === 2));
  assert.deepEqual(qa.by_model.map((m) => m.model).sort(), ['never read', run.model].sort());
  assert.deepEqual([qa.totals.read, qa.totals.read_no_lead, qa.totals.never_read, qa.totals.coverage], [1, 0, 1, 50]);
  assert.deepEqual([qa.totals.drops_unmeasured, qa.totals.wrong_field_auto, qa.totals.measurement_mentions_read], [0, 1, 2]);
  assert.deepEqual(qa.auto_fixed.map((f) => [f.field, f.to, f.moved]), [['armhole', 'arm_round', true]], 'moved after the audit');
  assert.ok(!qa.review.some((r) => r.field === 'armhole'), 'a moved row leaves the list');
  const fixed = (await Lead.findById(run.lead.id).lean()).items[0];
  assert.deepEqual([fixed.fields.arm_round, fixed.fields.armhole ?? null], [16, null]);
  const quote = qa.review.find((r) => r.field === 'quote_amount');
  assert.ok(quote.why.some((w) => /worked out/.test(w)) && quote.auto);
  assert.equal(quote.now.state, 'not_reread');

  assert.ok(ok(await t.api('GET', '/unread-chats', undefined, o.admin)).unread >= 1, 'the button says how many it will read');
  const page = ok(await t.api('GET', '/qa', undefined, o.admin));
  assert.equal(page.latest.totals.chats, 2);
  assert.equal(page.history.length, 1);
  assert.equal((await t.api('GET', '/qa', undefined, o.tokens.priya)).status, 403, 'admins only');

  // Move: a person's value, only on a click, only while the old field still holds the value and the new one is empty
  await Lead.updateOne({ _id: run.lead.id }, { $set: { 'items.0.fields.armhole': 16 }, $unset: { 'items.0.fields.arm_round': 1 } });
  await Extraction.updateOne({ _id: run.id }, { $set: { 'suggestions.$[a].auto': false } }, { arrayFilters: [{ 'a.field': 'armhole' }] });
  const arm = ok(await t.api('POST', '/qa/run', {}, o.admin), 201).review.find((r) => r.field === 'armhole');
  assert.match(arm.why.join(), /around arm/);
  assert.deepEqual([arm.move_to.key, arm.auto, arm.lead_no], ['arm_round', false, run.lead.lead_no]);
  const body = { lead_id: arm.lead_id, item_id: arm.item_id, from: 'armhole', to: 'arm_round', value: 16 };
  assert.equal((await t.api('POST', '/qa/move', body, o.tokens.priya)).status, 403);
  ok(await t.api('POST', '/qa/move', body, o.admin));
  const item = (await Lead.findById(run.lead.id).lean()).items[0];
  assert.deepEqual([item.fields.arm_round, item.fields.armhole ?? null], [16, null]);
  assert.equal((await t.api('POST', '/qa/move', body, o.admin)).status, 409, 'already moved');
  const again = ok(await t.api('POST', '/qa/run', {}, o.admin), 201);
  assert.ok(!again.review.some((r) => r.field === 'armhole'), 'a fixed value drops off the list');
  assert.equal(again.totals.auto_wrong_field, 0);

  // old vs new: a whole re-read proposes another quote; Keep leaves the accepted one and dismisses the new one
  setLlm(async () => JSON.stringify({ new_items: [], suggestions: [{ field: 'quote_amount', value: '36000', message: 3, confidence: 0.8, evidence: 'Advance Amount: Rs.10,620' }] }));
  await extractFromChat(await adminScope(run.lead.id), chat, { lead_id: run.lead.id }, { full: true });
  const row = ok(await t.api('POST', '/qa/run', {}, o.admin), 201).review.find((r) => r.field === 'quote_amount');
  assert.deepEqual([row.now.state, row.now.value], ['changed', 3600000]);
  ok(await t.api('POST', '/qa/keep', { run_id: row.run_id, suggestion_id: row.suggestion_id, new_run_id: row.now.run_id, new_suggestion_id: row.now.suggestion_id }, o.admin));
  assert.ok(!ok(await t.api('POST', '/qa/run', {}, o.admin), 201).review.some((r) => r.field === 'quote_amount'), 'kept: off the list');
  assert.equal((await Extraction.findById(row.now.run_id).lean()).suggestions.find((s) => s.field === 'quote_amount').status, 'dismissed');
  assert.equal((await t.api('POST', '/qa/keep', { run_id: 'nope', suggestion_id: row.suggestion_id }, o.admin)).status, 400);
  // Clear: off the lead, only while it still holds the value
  const clear = { lead_id: run.lead.id, from: 'quote_amount', value: 3540000 };
  ok(await t.api('POST', '/qa/move', clear, o.admin));
  assert.equal((await Lead.findById(run.lead.id).lean()).fields.quote_amount ?? null, null);
  assert.equal((await t.api('POST', '/qa/move', clear, o.admin)).status, 409);
});

test('loose words that have a field are sent to it by rules, for every chat', () => {
  const r = (text) => routeUnmapped(text, FIELD_DEFS, '2026-12-10');
  assert.deepEqual(r('mehendi function'), { field: 'occasion_type', value: 'Mehendi' });
  assert.deepEqual(r('arrive by 15th, before Christmas'), { field: 'delivery_deadline', value: '2026-12-15' });
  assert.deepEqual(r('6 pieces'), { field: 'quantity', value: '6' });
  assert.deepEqual(r('chest 38'), { field: 'chest', value: '38' }, 'chest is its own field');
  assert.deepEqual(r('bust 36'), { field: 'bust', value: '36' });
  assert.deepEqual(r('dupatta colour light pink'), { field: 'colour', value: 'dupatta colour light pink' });
  assert.deepEqual(r('budget 50k'), { field: 'budget_max', value: '50000' });
  assert.equal(r('I sent the photos'), null, 'never the brand\'s process fields (quote status)');
  assert.equal(r('lehenga 45k, saree 30k'), null, 'a price list stays for a person');
  // several measurements in one message: each one
  const m = (text) => routeMeasures(text, FIELD_DEFS);
  assert.deepEqual(m('Chest -40\nWaist 32/33'), [{ field: 'chest', value: '40' }, { field: 'waist', value: '32' }]);
  assert.deepEqual(m('chest 40 waist 34 hip 42').map((x) => x.field), ['chest', 'waist', 'hip']);
  assert.deepEqual(m('wedding on 14 Dec, need it by 10th'), [], 'no measurement words: nothing');
  assert.equal(dateIn('15/01', '2026-12-10'), '2027-01-15');
  assert.deepEqual(['ok 👍', 'IMG-20261201-WA0003.jpg', '<image omitted>', '😍😍', 'thank you so much ji', '3EB0C7A1F2D4E5B6A7C8', 'This message was deleted'].filter(holdsValue), []);
  assert.ok(holdsValue('need 2 by dec'));
  const chat = ['how much is this', 'Hi, please share the price', 'pls send more pics', 'I am interested', 'will let you know', 'Hello I will get back to you',
    'So pretty 😍', 'Beautiful design', 'Customer asked about the price', 'what is the delivery time'];
  assert.deepEqual(chat.filter(holdsValue), [], 'chit-chat');
  assert.deepEqual(['Please add pockets in the kurta', 'can you make it in red', 'what about 2 pieces', 'Customer wants pockets'].filter(holdsValue).length, 4, 'values and requests stay');
});

test('unmapped: a value with a field goes to it, chit-chat and the brand\'s lines are dropped; a whole re-read replaces older entries', async () => {
  const chat = await upload('+91 98333 50009', ['Anarkali set', 'It is for my mehendi function', 'S: Price list: Anarkali 18k, Lehenga 45k', 'Please add pockets', 'ok 👍']);
  setLlm(async () => JSON.stringify({ new_items: [{ product: 'Anarkali set', quantity: 1, message: 0, confidence: 0.95, evidence: 'Anarkali set' }], suggestions: [],
    unmapped: [{ text: 'mehendi function', message: 1 }, { text: 'Price list: Anarkali 18k, Lehenga 45k', message: 2 }, { text: 'Please add pockets', message: 3, item: 1 },
      { text: 'ok 👍', message: 4 }, { text: 'IMG-20261201-WA0003.jpg', message: 4 }] }));
  const run = ok(await t.api('POST', `/conversations/${chat}/extract`, { create_lead: true, confirm_new_purchase: true }, o.tokens.priya), 201);
  const ex = await Extraction.findById(run.id).lean();
  const occ = ex.suggestions.find((s) => s.field === 'occasion_type');
  assert.deepEqual([occ?.value, occ?.status, !!occ?.note], ['Mehendi', 'pending', true], 'routed with a note, so never saved automatically');
  assert.deepEqual(ex.exceptions.filter((e) => e.code === 'unmapped').map((e) => e.value), ['Please add pockets']);
  assert.deepEqual([ex.stats.unmapped_routed, ex.stats.unmapped_ignored, ex.stats.dropped], [1, 3, 0]);
  setLlm(async () => JSON.stringify({ new_items: [], suggestions: [], unmapped: [{ text: 'Please add pockets in the kurta', message: 3, item: 1 }] }));
  await extractFromChat(await adminScope(run.lead.id), chat, { lead_id: run.lead.id }, { full: true });
  assert.equal((await Extraction.findById(run.id).lean()).exceptions.find((e) => e.code === 'unmapped').status, 'reprocessed', 'replaced, not piled up');
  // chit-chat an old read kept counts for nothing in the queue and the audit
  await Extraction.updateOne({ _id: run.id }, { $push: { exceptions: { code: 'unmapped', value: 'thank you so much', reason: 'x', status: 'open' } } });
  assert.ok(!openEntries([await Extraction.findById(run.id).lean()]).some((e) => e.value === 'thank you so much'));
});

test('measurements the AI could not place reach their fields; with two products a person picks which', async () => {
  const chat = await upload('+91 98333 50010', ['Shirt and trousers please', 'Chest -40\nWaist 32/33']);
  setLlm(async () => JSON.stringify({ new_items: [{ product: 'Shirt', quantity: 1, message: 0 }, { product: 'Trousers', quantity: 1, message: 0 }], suggestions: [],
    unmapped: [{ text: 'Chest -40\nWaist 32/33', message: 1 }] }));
  const run = ok(await t.api('POST', `/conversations/${chat}/extract`, { create_lead: true, confirm_new_purchase: true }, o.tokens.priya), 201);
  const ex = await Extraction.findById(run.id).lean();
  assert.deepEqual(ex.exceptions.filter((e) => e.code === 'unassigned').map((e) => [e.field, e.value]).sort(), [['chest', 40], ['waist', 32]], 'which product: asked with the field and value');
  assert.equal(ex.exceptions.filter((e) => e.code === 'unmapped').length, 0);
});

test('the automatic pass\'s mistakes are fixed after the audit: a field the brand does not use is cleared and queued, the brand\'s own text is cleared', async () => {
  const chat = await upload('+91 98333 50011', ['Kurta set', 'thigh 22', 'S: All sets are with bottoms']);
  setLlm(async () => JSON.stringify({ new_items: [{ product: 'Kurta set', quantity: 1, message: 0, confidence: 0.95, evidence: 'Kurta set' }], suggestions: [] }));
  const run = ok(await t.api('POST', `/conversations/${chat}/extract`, { create_lead: true, confirm_new_purchase: true }, o.tokens.priya), 201);
  const lead = await Lead.findById(run.lead.id).lean();
  const [m1, staff] = [await Message.findOne({ conversation_id: chat, text: 'thigh 22' }).lean(), await Message.findOne({ conversation_id: chat, role: 'staff' }).lean()];
  // as old runs left them: "thigh 22" saved as knee (Noor Atelier does not measure thigh) and the brand's own line saved as notes
  await Extraction.updateOne({ _id: run.id }, { $push: { suggestions: { $each: [
    { scope: 'item', field: 'knee', label: 'Knee', type: 'number', item_id: lead.items[0]._id, value: 22, evidence: 'thigh 22', evidence_type: 'quote', confidence: 0.9, status: 'accepted', auto: true, source_message_id: m1._id },
    { scope: 'lead', field: 'notes', label: 'Notes', type: 'text', value: 'All sets are with bottoms', evidence: 'All sets are with bottoms', evidence_type: 'quote', confidence: 0.9, status: 'accepted', auto: true, source_message_id: staff._id },
  ] } } });
  await Lead.updateOne({ _id: lead._id }, { $set: { 'items.0.fields.knee': 22, 'fields.notes': 'All sets are with bottoms' } });

  const qa = ok(await t.api('POST', '/qa/run', {}, o.admin), 201);
  const mine = qa.auto_fixed.filter((f) => f.lead_no === lead.lead_no).map((f) => [f.field, f.action, f.moved]).sort();
  assert.deepEqual(mine, [['knee', 'cleared', true], ['notes', 'cleared', true]]);
  const after = await Lead.findById(lead._id).lean();
  assert.deepEqual([after.items[0].fields.knee ?? null, after.fields.notes ?? null], [null, null]);
  const queued = (await Extraction.findById(run.id).lean()).exceptions.find((e) => e.code === 'not_used');
  assert.deepEqual([queued?.field, queued?.value], ['thigh', 22], 'the number is kept for a person');
  assert.ok(!qa.review.some((r) => r.lead_no === lead.lead_no), 'fixed rows leave the list');

  // and the automatic pass never saves the brand's own text into a customer field, or a visit city, whatever read made it
  const min = acceptThresholds();
  const source = new Map([[String(staff._id), { role: 'staff', text: staff.text }], [String(m1._id), { role: 'customer', text: 'I am in Delhi today' }]]);
  const base = { evidence_type: 'quote', derived: false, previous: null, confidence: 0.99, type: 'text', scope: 'lead' };
  assert.equal(autoAcceptable({ ...base, field: 'notes', value: 'x', evidence: 'All sets are with bottoms', source_message_id: staff._id }, min, { source }), false);
  assert.equal(autoAcceptable({ ...base, scope: 'client', field: 'city', value: 'Delhi', evidence: 'I am in Delhi today', source_message_id: m1._id }, min, { source }), false);
  assert.equal(autoAcceptable({ ...base, field: 'notes', value: 'x', evidence: 'thigh 22', source_message_id: m1._id }, min, { source }), true);
});

test('auto-accept never saves a measurement on a field other than the one the chat names', async () => {
  const measures = FIELD_DEFS.filter((d) => d.unit === 'in' && d.aliases?.length);
  const min = acceptThresholds();
  const s = (field, value, evidence) => ({ scope: 'item', field, type: 'number', value, evidence, confidence: 0.95, evidence_type: 'quote', derived: false, previous: null, item_id: 'i1' });
  // the nine of 9 Dec, as patterns
  for (const [field, value, evidence] of [['hip', 38, 'bust 38'], ['waist', 32.5, 'Skirt waist 32.5'], ['arm_round', 14.5, 'armhole 14.5'],
    ['kurta_length', 58, 'jacket length 58'], ['dress_length', 44.5, 'anarkali length 44.5'], ['bust', 38, '38'], ['bust', 40, 'chest 40'], ['chest', 38, 'bust 38']]) {
    assert.equal(autoAcceptable(s(field, value, evidence), min, { measures }), false, `${evidence} is not ${field}`);
  }
  for (const [field, value, evidence] of [['bust', 38, 'bust 38'], ['chest', 40, 'chest 40'], ['bottom_waist', 32.5, 'Skirt waist 32.5'], ['armhole', 14.5, 'Armhole 14.5'],
    ['garment_length', 58, 'jacket length 58'], ['kurta_length', 44.5, 'anarkali length 44.5'], ['waist', 30, 'Bust 38 Waist 30']]) {
    assert.equal(autoAcceptable(s(field, value, evidence), min, { measures }), true, `${evidence} is ${field}`);
  }
  assert.equal(autoAcceptable(s('bust', 38, 'bust 38'), min, { measures, open: new Set(['item|bust|']) }), false, 'an open exception on the field waits');
  assert.equal(autoAcceptable({ ...s('item', null, 'Anarkali'), scope: 'new_item', type: null, value: { product: 'Anarkali', fields: { bust: 38 } } }, min, { measures }), false, 'measurements on a new product wait');

  // the automatic pass: an old run whose "bust 38" sits on hip is left for a person; the waist next to it is saved
  const chat = await upload('+91 98333 50003', ['Kurta set', 'Bust 38 Waist 30']);
  setLlm(async () => JSON.stringify({ new_items: [{ product: 'Kurta set', quantity: 1, message: 0, confidence: 0.95, evidence: 'Kurta set' }],
    suggestions: [{ field: 'bust', item: 1, value: 38, message: 1, confidence: 0.95, evidence: 'Bust 38' }, { field: 'waist', item: 1, value: 30, message: 1, confidence: 0.95, evidence: 'Waist 30' }] }));
  const run = ok(await t.api('POST', `/conversations/${chat}/extract`, { create_lead: true, confirm_new_purchase: true }, o.tokens.priya), 201);
  await Extraction.updateOne({ _id: run.id }, { $set: { 'suggestions.$[b].field': 'hip' } }, { arrayFilters: [{ 'b.field': 'bust' }] });
  await acceptPending({ olderThanHours: 0, minConfidence: min });
  const after = (await Extraction.findById(run.id).lean()).suggestions;
  assert.deepEqual([after.find((x) => x.field === 'hip').status, after.find((x) => x.field === 'waist').status], ['pending', 'accepted']);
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
