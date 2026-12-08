// A team phone reply that arrives before the customer's first message has no chat to join (two numbers are linked, so it would be a
// guess): it waits. As soon as the customer's message creates the chat, the waiting reply is placed - no sweep needed.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { setLlm } from '../src/services/llm.js';
import { drainInbound } from '../src/services/whatsappInbound.js';
import { WaInbound } from '../src/models/index.js';
import { seedOrg, startApp } from './helpers.js';

const SECRET = 'whsec_waiting_reply_secret';
const C = '+919876500077';
let t, org, n = 0;

const call = async (event, text, channelId) => {
  const wamid = `wr${++n}`, when = new Date();
  const data = event === 'message.received'
    ? { from: C, contactName: 'Cust', type: 'text', content: text, wamid, channelId }
    : { contactPhone: C, type: 'text', text, wamid, sentFrom: 'whatsapp_app', sentAt: when.toISOString() };
  const raw = JSON.stringify({ event, timestamp: when.toISOString(), data });
  const res = await fetch(`${t.url}/whatsapp/payperwa`, { method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'x-payperwa-signature': `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}` } });
  assert.equal(res.status, 200);
  await drainInbound();
};

before(async () => {
  process.env.PAYPERWA_WEBHOOK_SECRET = SECRET;
  process.env.AUTO_READ = 'off';
  setLlm(async () => '{}');
  t = await startApp();
  org = await seedOrg(t);
  for (const [brand, ch] of [[org.na, 'ch_wr_na'], [org.vm, 'ch_wr_vm']]) {
    const acc = (await t.api('GET', `/brands/${brand.id}/whatsapp-accounts`, undefined, org.admin)).body[0];
    await t.api('PUT', `/whatsapp-accounts/${acc.id}/payperwa-channel`, { channel_id: ch }, org.admin);
  }
});
after(async () => { setLlm(null); delete process.env.PAYPERWA_WEBHOOK_SECRET; delete process.env.AUTO_READ; await t.close(); });

test('a reply that came first waits, then is placed on the brand the customer writes to', async () => {
  await call('message.sent', 'Hi, following up');
  assert.equal(await WaInbound.countDocuments({ status: 'unmatched' }), 1, 'no chat yet, two numbers: it waits');

  await call('message.received', 'Need a kurta', 'ch_wr_vm');
  assert.equal(await WaInbound.countDocuments({ status: 'unmatched' }), 0, 'placed straight away');
  const chats = (await t.api('GET', `/conversations?brand=${org.vm.id}`, undefined, org.admin)).body;
  assert.equal(chats.length, 1);
  assert.equal(chats[0].message_count, 2, 'the customer message and the reply are in the same chat, on that brand');
  assert.equal((await t.api('GET', `/conversations?brand=${org.na.id}`, undefined, org.admin)).body.length, 0);
});
