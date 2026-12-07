// "Accept all AI changes" and the 3-hour auto-accept (services/whatsappInbound.js acceptPending), with a mocked model.
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { Extraction } from '../src/models/index.js';
import { setLlm } from '../src/services/llm.js';
import { acceptPending } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

let t, o, conv;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const CHAT = [
  '[12/10/26, 10:02:00 AM] +91 98111 22222: Hi, I need a bridal lehenga for my wedding on 14 Dec',
  '[13/10/26, 9:15:00 AM] +91 98111 22222: I am in Pune',
].join('\n');

before(async () => {
  t = await startApp(); o = await seedOrg(t);
  delete process.env.GROQ_API_KEY;
  const account = (await t.api('GET', `/brands/${o.na.id}/whatsapp-accounts`, undefined, o.tokens.priya)).body[0];
  conv = ok(await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: 'WhatsApp Chat with +91 98111 22222.txt', text: CHAT }, o.tokens.priya), 201).id;
  setLlm(async () => JSON.stringify({ new_items: [{ product: 'Bridal lehenga', quantity: 1, message: 1 }], suggestions: [{ field: 'city', value: 'Pune', message: 2 }] }));
});
after(async () => { setLlm(null); await t.close(); });

test('a recent run waits; the timed pass only takes runs older than 3 hours; the button takes everything', async () => {
  const run = ok(await t.api('POST', `/conversations/${conv}/extract`, { create_lead: true }, o.tokens.priya), 201);
  assert.equal((await acceptPending({ olderThanHours: 3 })).runs, 0, 'too new');
  await Extraction.collection.updateOne({ _id: new mongoose.Types.ObjectId(run.id) }, { $set: { created_at: new Date(Date.now() - 4 * 3_600_000) } });
  const r = await acceptPending({ olderThanHours: 3 });
  assert.deepEqual([r.runs, r.applied, r.failed], [1, 1, 0]);
  assert.equal(ok(await t.api('GET', `/leads/${run.lead.id}`, undefined, o.tokens.priya)).client.city, 'Pune');
});

test('the endpoint is admin only and answers with what it saved', async () => {
  assert.equal((await t.api('POST', '/extractions/accept-all', {}, o.tokens.priya)).status, 403, 'priya is not an admin');
  assert.deepEqual(Object.keys(ok(await t.api('POST', '/extractions/accept-all', {}, o.admin))), ['runs', 'applied', 'failed']);
});
