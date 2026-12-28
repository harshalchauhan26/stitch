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

test('an admin can place a waiting reply on a brand number by hand, or remove it; sales cannot', async () => {
  const D = '+919876500088';
  const send = async (customer, text) => {
    const wamid = `wr${++n}`, when = new Date();
    const raw = JSON.stringify({ event: 'message.sent', timestamp: when.toISOString(), data: { contactPhone: customer, type: 'text', text, wamid, sentFrom: 'whatsapp_app', sentAt: when.toISOString() } });
    await fetch(`${t.url}/whatsapp/payperwa`, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-payperwa-signature': `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}` } });
    await drainInbound();
  };
  await send(D, 'Your order is ready');
  await send('+919876500099', 'Wrong number, ignore');
  const waiting = await WaInbound.find({ status: 'unmatched' }).sort({ created_at: 1 }).lean();
  assert.equal(waiting.length, 2);
  const accNa = (await t.api('GET', `/brands/${org.na.id}/whatsapp-accounts`, undefined, org.admin)).body[0];

  assert.equal((await t.api('POST', `/whatsapp/inbound/${waiting[0]._id}/place`, { account_id: accNa.id }, org.tokens.priya)).status, 403);
  assert.equal((await t.api('DELETE', `/whatsapp/inbound/${waiting[1]._id}`, undefined, org.tokens.priya)).status, 403);

  assert.equal((await t.api('POST', `/whatsapp/inbound/${waiting[0]._id}/place`, { account_id: accNa.id }, org.admin)).status, 200);
  await drainInbound();
  const chats = (await t.api('GET', `/conversations?brand=${org.na.id}`, undefined, org.admin)).body;
  assert.equal(chats.length, 1, 'the reply opened a chat on the number the admin picked');
  assert.equal(chats[0].message_count, 1);

  assert.equal((await t.api('DELETE', `/whatsapp/inbound/${waiting[1]._id}`, undefined, org.admin)).status, 204);
  assert.equal(await WaInbound.countDocuments({ status: 'unmatched' }), 0);
  assert.equal((await t.api('DELETE', `/whatsapp/inbound/${waiting[0]._id}`, undefined, org.admin)).status, 404, 'a placed (processed) call cannot be removed');
});

test('a customer message retries only the replies sent to that customer, not every waiting reply', async () => {
  const E = '+919876500111', F = '+919876500222';
  const post = async (event, data) => {
    const when = new Date().toISOString();
    const raw = JSON.stringify({ event, timestamp: when, data: { type: 'text', wamid: `wr${++n}`, ...data } });
    const res = await fetch(`${t.url}/whatsapp/payperwa`, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-payperwa-signature': `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}` } });
    assert.equal(res.status, 200);
    await drainInbound();
  };
  await post('message.sent', { contactPhone: E, text: 'Hello E', sentFrom: 'whatsapp_app' });
  await post('message.sent', { contactPhone: F, text: 'Hello F', sentFrom: 'whatsapp_app' });
  const before = await WaInbound.findOne({ 'payload.data.contactPhone': F }).lean();

  await post('message.received', { from: E.slice(1), text: 'Hi', content: 'Hi', channelId: 'ch_wr_vm' });   // no "+": numbers are compared normalised
  assert.equal((await WaInbound.findOne({ 'payload.data.contactPhone': E }).lean()).status, 'processed', "E's reply is placed");
  const after = await WaInbound.findOne({ 'payload.data.contactPhone': F }).lean();
  assert.equal(after.status, 'unmatched');
  assert.equal(after.updated_at.getTime(), before.updated_at.getTime(), "F's reply was not touched");
});
