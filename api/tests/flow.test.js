// The whole app in one story, step by step: landing form -> admin sees it -> sales signs in -> chat becomes a lead
// -> lead moves to Won -> an order exists. Model and mail are mocked. Needs the local MongoDB (npm run mongo:dev), then npm test.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setLlm } from '../src/services/llm.js';
import { setMailTransport } from '../src/services/mail.js';
import { seedOrg, startApp } from './helpers.js';

let t, o;
const say = (m) => console.log(`  STEP  ${m}`);
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const CHAT = [
  '[12/10/26, 10:02:00 AM] +91 98111 33333: Hi, I need a bridal lehenga for my wedding on 14 Dec',
  '[13/10/26, 9:15:00 AM] +91 98111 33333: It is in Pune',
].join('\n');
const MODEL = JSON.stringify({
  new_items: [{ product: 'Bridal lehenga', quantity: 1, message: 1, confidence: 0.9, evidence: 'I need a bridal lehenga' }],
  suggestions: [{ field: 'event_date', value: '2026-12-14', message: 1, confidence: 0.95, evidence: 'wedding on 14 Dec' }],
});

before(async () => { t = await startApp(); o = await seedOrg(t); setMailTransport(() => {}); setLlm(async () => MODEL); });
after(async () => { setMailTransport(null); setLlm(null); await t.close(); });

test('[FLOW] enquiry -> sign in -> chat -> lead -> Won -> order', async () => {
  // 1. a visitor fills the landing form; the admin can read it
  ok(await t.api('POST', '/enquiries', { name: 'Aanya', brand: 'Kesar House', phone: '98111 15326', email: 'aanya@kesar.com', purpose: 'Track orders' }), 201);
  assert.equal(ok(await t.api('GET', '/enquiries', undefined, o.admin))[0].brand, 'Kesar House');

  say('1  Landing form saved; admin can read the enquiry (Kesar House)');
  // 2. a salesperson signs in
  const { token } = ok(await t.api('POST', '/auth/login', { email: 'priya@stitch.test', password: 'stitch123' }));

  say('2  Salesperson signed in');
  // 3. a WhatsApp chat is uploaded and read into a new lead; accepting fills it in
  const account = (await t.api('GET', `/brands/${o.na.id}/whatsapp-accounts`, undefined, token)).body[0];
  const conv = ok(await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: 'WhatsApp Chat with +91 98111 33333.txt', text: CHAT }, token), 201);
  const run = ok(await t.api('POST', `/conversations/${conv.id}/extract`, { create_lead: true }, token), 201);
  ok(await t.api('POST', `/extractions/${run.id}/accept`, {}, token));

  say('3  WhatsApp chat read into a new lead; event date filled from the chat');
  // 4. the lead goes through the stages; the advance link unlocks Won
  let lead = ok(await t.api('GET', `/leads/${run.lead.id}`, undefined, token));
  assert.equal(lead.fields.event_date, '2026-12-14');
  ok(await t.api('PATCH', `/leads/${lead.id}`, { version: lead.version, fields: { country: 'India', quote_amount: 15000000, promised_ship_date: '2026-10-01', delivery_address: '4 Park St, Kolkata' } }, token));
  for (const to of ['Qualifying', 'Customising', 'Quoted', 'Awaiting payment']) {
    lead = ok(await t.api('GET', `/leads/${lead.id}`, undefined, token));
    ok(await t.api('POST', `/leads/${lead.id}/stage`, { version: lead.version, to }, token));
  }
  ok(await t.api('POST', `/leads/${lead.id}/payments`, { kind: 'advance', amount: 5000000, status: 'link_sent', link_url: 'https://pay.test/abc' }, token), 201);
  lead = ok(await t.api('GET', `/leads/${lead.id}`, undefined, token));
  const won = ok(await t.api('POST', `/leads/${lead.id}/stage`, { version: lead.version, to: 'Won' }, token));

  say('4  Lead moved New -> Qualifying -> Customising -> Quoted -> Awaiting payment -> Won');
  // 5. an order now exists for it
  assert.equal(ok(await t.api('GET', `/orders/${won.order_id}`, undefined, token)).stage, 'Created');
  say('5  Order created from the won lead');
});
