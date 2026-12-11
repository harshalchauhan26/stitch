// The Inbox list (GET /inbox) and Undo of chat suggestions (POST /extractions/:id/revert), with a mocked model.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setLlm } from '../src/services/llm.js';
import { seedOrg, startApp } from './helpers.js';

let t, o, conv;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const CHAT = [
  '[12/10/26, 10:02:00 AM] +91 98111 44444: Hi, I need a bridal lehenga for my wedding on 14 Dec',
  '[13/10/26, 9:15:00 AM] +91 98111 44444: I am in Pune',
].join('\n');

before(async () => {
  t = await startApp(); o = await seedOrg(t);
  delete process.env.GROQ_API_KEY;
  const account = (await t.api('GET', `/brands/${o.na.id}/whatsapp-accounts`, undefined, o.tokens.priya)).body[0];
  conv = ok(await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: 'WhatsApp Chat with +91 98111 44444.txt', text: CHAT }, o.tokens.priya), 201).id;
  setLlm(async () => JSON.stringify({
    new_items: [{ product: 'Bridal lehenga', quantity: 1, message: 0 }],
    suggestions: [
      { field: 'city', value: 'Pune', message: 1, confidence: 0.9, evidence: 'I am in Pune' },
      { field: 'event_date', value: '2026-12-14', message: 0, confidence: 0.9, evidence: 'my wedding on 14 Dec' },
    ],
  }));
});
after(async () => { setLlm(null); await t.close(); });

const lead = (id) => t.api('GET', `/leads/${id}`, undefined, o.tokens.priya).then((r) => ok(r));
const pick = (run, field) => run.suggestions.find((s) => s.field === field);

test('the inbox lists a chat with its last message, its lead and the details waiting', async () => {
  const before = ok(await t.api('GET', '/inbox', undefined, o.tokens.priya)).find((r) => r.id === conv);
  assert.equal(before.last.text, 'I am in Pune');
  assert.equal(before.client.phone, '+919811144444');
  assert.equal(before.lead, null);
  assert.equal(before.pending, 0);
  const run = ok(await t.api('POST', `/conversations/${conv}/extract`, { create_lead: true }, o.tokens.priya), 201);
  const row = ok(await t.api('GET', '/inbox', undefined, o.tokens.priya)).find((r) => r.id === conv);
  assert.equal(row.lead.lead_no, run.lead.lead_no);
  assert.equal(row.pending, run.suggestions.filter((s) => s.status === 'pending').length);
});

test('Undo puts accepted values back, reopens skipped ones, and removes an added product', async () => {
  // read the chat again into the lead it started: a second product now comes as a suggestion
  const first = ok(await t.api('GET', `/conversations/${conv}/extractions`, undefined, o.tokens.priya))[0];
  setLlm(async () => JSON.stringify({ new_items: [{ product: 'Dupatta', quantity: 1, message: 0 }], suggestions: [
    { field: 'city', value: 'Pune', message: 1, confidence: 0.9, evidence: 'I am in Pune' },
    { field: 'event_date', value: '2026-12-14', message: 0, confidence: 0.9, evidence: 'my wedding on 14 Dec' },
  ] }));
  const run = ok(await t.api('POST', `/conversations/${conv}/extract`, { lead_id: first.lead_id }, o.tokens.priya), 201);
  const city = pick(run, 'city'), date = pick(run, 'event_date'), item = run.suggestions.find((s) => s.scope === 'new_item');
  const itemsBefore = (await lead(run.lead_id)).items.length;
  ok(await t.api('POST', `/extractions/${run.id}/accept`, { suggestion_ids: [city.id, item.id] }, o.tokens.priya));
  ok(await t.api('POST', `/extractions/${run.id}/dismiss`, { suggestion_ids: [date.id] }, o.tokens.priya));
  const mid = await lead(run.lead_id);
  assert.equal(mid.client.city, 'Pune');
  assert.equal(mid.items.length, itemsBefore + 1);

  const r = ok(await t.api('POST', `/extractions/${run.id}/revert`, { suggestion_ids: [city.id, item.id, date.id] }, o.tokens.priya));
  assert.deepEqual([r.reverted, r.failed], [3, 0]);
  assert.deepEqual(r.suggestions.filter((s) => [city.id, item.id, date.id].includes(s.id)).map((s) => s.status), ['pending', 'pending', 'pending']);
  const back = await lead(run.lead_id);
  assert.equal(back.client.city ?? null, null);
  assert.equal(back.items.length, itemsBefore);
});

test('Undo leaves a value alone once someone has changed it since, and only undoes your own accepts', async () => {
  const run = ok(await t.api('GET', `/conversations/${conv}/extractions`, undefined, o.tokens.priya))[0];
  const city = pick(run, 'city');
  ok(await t.api('POST', `/extractions/${run.id}/accept`, { suggestion_ids: [city.id] }, o.tokens.priya));
  assert.equal(ok(await t.api('POST', `/extractions/${run.id}/revert`, { suggestion_ids: [city.id] }, o.admin)).failed, 1, 'not the admin\'s accept');
  const l = await lead(run.lead_id);
  ok(await t.api('PATCH', `/leads/${l.id}`, { version: l.version, client: { city: 'Mumbai' } }, o.tokens.priya));
  const r = ok(await t.api('POST', `/extractions/${run.id}/revert`, { suggestion_ids: [city.id] }, o.tokens.priya));
  assert.deepEqual([r.reverted, r.failed], [0, 1]);
  assert.equal((await lead(run.lead_id)).client.city, 'Mumbai');
  assert.equal((await t.api('POST', `/extractions/${run.id}/revert`, {}, o.tokens.priya)).status, 400, 'ids are required');
});

test('Home counts the waiting chats and details, and lists what is due this week (an event in a day, still before payment: at risk)', async () => {
  const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
  ok(await t.api('POST', '/leads', { brand_id: o.na.id, client: { phone: '+91 98111 55555', name: 'Due Soon' }, items: [{ product: 'Lehenga' }],
    fields: { event_date: day(1) }, confirm_new_purchase: true }, o.tokens.priya), 201);
  const h = ok(await t.api('GET', '/home', undefined, o.tokens.priya));
  assert.deepEqual(Object.keys(h.counts), ['reply', 'details', 'due', 'ready']);
  const inbox = ok(await t.api('GET', '/inbox', undefined, o.tokens.priya));
  assert.equal(h.counts.reply, inbox.filter((r) => r.needs_reply).length);
  assert.equal(h.counts.details, inbox.reduce((n, r) => n + r.pending, 0));
  assert.ok(h.needs.length <= 6);
  const mine = h.due.filter((d) => d.client?.name === 'Due Soon');
  assert.deepEqual(mine.map((d) => [d.what, d.state]), [['Lehenga', 'at_risk']], 'titled by the product, never just "Event"');
  assert.deepEqual(ok(await t.api('GET', `/home?brand=${o.na.id}`, undefined, o.tokens.priya)).counts.due, h.counts.due, 'all of it is Noor Atelier');
});

test('the Leads list gives each open lead one next step, its value, needed-by date and product', async () => {
  const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
  const bare = ok(await t.api('POST', '/leads', { brand_id: o.na.id, client: { phone: '+91 98111 66666' }, items: [{ product: 'Customer sent images of a lehenga' }, { product: 'Anarkali', unit_price: 4250000 }],
    confirm_new_purchase: true }, o.tokens.priya), 201);
  const rows = ok(await t.api('GET', '/leads?stage_type=open&limit=200', undefined, o.tokens.priya)).leads;
  const row = rows.find((l) => l.id === bare.id);
  assert.equal(row.next_step, 'ask', 'no needed-by date, no city');
  assert.deepEqual(row.looking_for, ['Anarkali'], 'placeholder product left out');
  assert.equal(row.value, 4250000);
  assert.equal(row.needed_by, null);
  const chatLead = rows.find((l) => l.client.phone === '+919811144444');
  assert.equal(chatLead.next_step, 'reply', 'the customer wrote last');
  const soon = rows.find((l) => l.client.name === 'Due Soon');
  assert.equal(soon.needed_by, day(1));
  assert.equal(ok(await t.api('GET', '/leads?stage_type=closed', undefined, o.tokens.priya)).leads.every((l) => l.stage_type !== 'open'), true);
});
