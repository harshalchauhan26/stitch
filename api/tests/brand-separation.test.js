// Two brands, one customer writing to both numbers: the data must stay apart.
// Each brand has its own chat, its own messages and its own lead; a team member of one brand cannot see the other's chat.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { Client, Conversation, Message } from '../src/models/index.js';
import { drainInbound } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

const SECRET = 'whsec_brand_separation_secret';
const CUSTOMER = '+919317275266';
let t, org, n = 0, accNa, accVm;
const hi = async (channel, text) => {
  const raw = JSON.stringify({ event: 'message.received', timestamp: new Date().toISOString(), data: { from: CUSTOMER, channelId: channel, wamid: `bs${++n}`, type: 'text', content: text } });
  const res = await fetch(`${t.url}/whatsapp/payperwa`, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-payperwa-signature': `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}` } });
  assert.equal(res.status, 200);
  await drainInbound();
};

before(async () => {
  process.env.PAYPERWA_WEBHOOK_SECRET = SECRET; process.env.AUTO_READ = 'off';
  t = await startApp(); org = await seedOrg(t);
  accNa = (await t.api('GET', `/brands/${org.na.id}/whatsapp-accounts`, undefined, org.admin)).body[0];
  accVm = (await t.api('GET', `/brands/${org.vm.id}/whatsapp-accounts`, undefined, org.admin)).body[0];
  await t.api('PUT', `/whatsapp-accounts/${accNa.id}/payperwa-channel`, { channel_id: 'ch_one' }, org.admin);
  await t.api('PUT', `/whatsapp-accounts/${accVm.id}/payperwa-channel`, { channel_id: 'ch_two' }, org.admin);
});
after(async () => { for (const k of ['PAYPERWA_WEBHOOK_SECRET', 'AUTO_READ']) delete process.env[k]; await t.close(); });

test('the same customer writing to both numbers gets one chat per brand, with only that brand\'s messages', async () => {
  await hi('ch_one', 'Hello brand one'); await hi('ch_two', 'Hello brand two'); await hi('ch_one', 'More for brand one');
  const convs = await Conversation.find({}).lean();
  assert.equal(convs.length, 2, 'one chat per brand');
  const [a, b] = [convs.find((c) => String(c.brand_id) === org.na.id), convs.find((c) => String(c.brand_id) === org.vm.id)];
  assert.notEqual(String(a._id), String(b._id));
  assert.deepEqual((await Message.find({ conversation_id: a._id }).sort({ idx: 1 }).lean()).map((m) => m.text), ['Hello brand one', 'More for brand one']);
  assert.deepEqual((await Message.find({ conversation_id: b._id }).lean()).map((m) => m.text), ['Hello brand two']);
  assert.equal(await Client.countDocuments({ phone_e164: CUSTOMER }), 1, 'one person, shared by both brands, never duplicated');
});

test('a team member of one brand cannot see the other brand\'s chat', async () => {
  const mine = (await t.api('GET', '/conversations', undefined, org.tokens.priya)).body;       // Priya is on Team Alpha: brand NA only
  assert.equal(mine.length, 1);
  assert.equal(mine[0].brand_id, org.na.id);
  const other = (await Conversation.findOne({ brand_id: org.vm.id }).lean())._id;
  assert.equal((await t.api('GET', `/conversations/${other}`, undefined, org.tokens.priya)).status, 404);
});
