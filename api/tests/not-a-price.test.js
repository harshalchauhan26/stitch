// A tracking / order number must never become a price (a real case: "49968 ship global tracking number SG3261..." became quote_amount 49,968).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setLlm } from '../src/services/llm.js';
import { seedOrg, startApp } from './helpers.js';

let t, o, conv;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const CHAT = [
  '[12/10/26, 10:02:00 AM] +91 98111 22222: Hi, I want a lehenga',
  '[13/10/26, 9:15:00 AM] Noor Atelier: 49968 ship global tracking number SG326120280 67823',
  '[13/10/26, 9:20:00 AM] Noor Atelier: The lehenga is Rs 85000 all inclusive',
].join('\n');

before(async () => {
  t = await startApp(); o = await seedOrg(t); delete process.env.GROQ_API_KEY;
  const account = (await t.api('GET', `/brands/${o.na.id}/whatsapp-accounts`, undefined, o.tokens.priya)).body[0];
  conv = ok(await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: 'WhatsApp Chat with +91 98111 22222.txt', text: CHAT }, o.tokens.priya), 201).id;
});
after(async () => { setLlm(null); await t.close(); });

test('an amount whose evidence is a tracking line is refused; a real price in the same chat is kept', async () => {
  setLlm(async () => JSON.stringify({
    new_items: [{ product: 'Lehenga', quantity: 1, message: 1 }],
    suggestions: [
      { field: 'quote_amount', value: 49968, message: 2, confidence: 0.9, evidence: '49968 ship global tracking number SG326120280' },
      { field: 'shipping_cost', value: '₹85000', message: 3, confidence: 0.9, evidence: 'The lehenga is Rs 85000 all inclusive, tracking later' },
    ],
  }));
  const run = ok(await t.api('POST', `/conversations/${conv}/extract`, { create_lead: true }, o.tokens.priya), 201);
  assert.deepEqual(run.suggestions.map((s) => s.field), ['shipping_cost', 'currency', 'country', 'lead_source'], 'the one with a currency stays even though it mentions tracking (the lead currency is added with it)');
  assert.deepEqual(run.exceptions.map((e) => [e.field, e.code]), [['quote_amount', 'not_a_price']]);
});
