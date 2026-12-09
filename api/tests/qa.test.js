// The daily AI quality audit (services/qa.js) through its admin API: stale chats, recall, wrongly accepted values, auto-saved money.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Extraction } from '../src/models/index.js';
import { setLlm } from '../src/services/llm.js';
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
  // as an old run would hold them: the arm round accepted as the armhole, the worked-out quote saved by the automatic pass
  await Extraction.updateOne({ _id: run.id }, { $set: { 'suggestions.$[a].field': 'armhole', 'suggestions.$[a].status': 'accepted', 'suggestions.$[q].status': 'accepted', 'suggestions.$[q].auto': true } },
    { arrayFilters: [{ 'a.field': 'arm_round' }, { 'q.field': 'quote_amount' }] });
  await upload('+91 98333 50002', ['Do you have this in red?']);                                    // never read: stale

  const qa = ok(await t.api('POST', '/qa/run', {}, o.admin), 201);
  assert.equal(qa.totals.chats, 2, 'every chat with a customer message, linked or not');
  assert.equal(qa.totals.stale, 1);
  assert.deepEqual([qa.totals.read, qa.totals.silent_drops, qa.totals.flags_missing], [1, 0, 0]);
  assert.equal(qa.totals.auto_money_or_derived, 1);
  assert.equal(qa.pass.no_auto_money_or_derived, false);
  assert.deepEqual([qa.totals.deadline_chats, qa.totals.deadline_found], [1, 0], 'the wedding date was said and not read');
  assert.equal(qa.totals.measurement_mentions, 2);
  assert.ok(qa.by_brand.some((b) => b.brand === 'Noor Atelier' && b.chats === 2));
  assert.deepEqual(qa.by_model.map((m) => m.model).sort(), ['not read', run.model ?? 'not read'].sort());
  const arm = qa.review.find((r) => r.field === 'armhole');
  assert.match(arm.why.join(), /around arm/);
  assert.ok(qa.review.find((r) => r.field === 'quote_amount').why.some((w) => /worked out/.test(w)) && qa.review.find((r) => r.field === 'quote_amount').auto);

  const page = ok(await t.api('GET', '/qa', undefined, o.admin));
  assert.equal(page.latest.totals.chats, 2);
  assert.equal(page.history.length, 1);
  assert.equal((await t.api('GET', '/qa', undefined, o.tokens.priya)).status, 403, 'admins only');
});
