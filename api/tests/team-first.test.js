// A phone reply names no channel, only the customer. When the team writes to a customer FIRST (order updates), that customer has no chat:
// with exactly one linked PayPerWA number the reply is placed on it (customer and chat are created); with two it is a guess, so it waits.
// Also the real totals the Live feed's pipeline strip shows. The model is not involved.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { drainInbound } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

const SECRET = 'whsec_team_first_secret';
let t, org, n = 0, accNa, accVm;
const reply = async (customer, text) => {
  const when = new Date();
  const raw = JSON.stringify({ event: 'message.sent', timestamp: when.toISOString(), data: { contactPhone: customer, type: 'text', text, wamid: `tf${++n}`, sentFrom: 'whatsapp_app', sentAt: when.toISOString() } });
  const res = await fetch(`${t.url}/whatsapp/payperwa`, { method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'x-payperwa-signature': `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}` } });
  assert.equal(res.status, 200);
  await drainInbound();
};
const inbound = async () => (await t.api('GET', '/whatsapp/inbound', undefined, org.admin)).body;
const chats = async (brand) => (await t.api('GET', `/conversations?brand=${brand}`, undefined, org.admin)).body;

before(async () => {
  process.env.PAYPERWA_WEBHOOK_SECRET = SECRET;
  process.env.AUTO_READ = 'off';
  t = await startApp();
  org = await seedOrg(t);
  accNa = (await t.api('GET', `/brands/${org.na.id}/whatsapp-accounts`, undefined, org.admin)).body[0];
  accVm = (await t.api('GET', `/brands/${org.vm.id}/whatsapp-accounts`, undefined, org.admin)).body[0];
});
after(async () => { for (const k of ['PAYPERWA_WEBHOOK_SECRET', 'AUTO_READ']) delete process.env[k]; await t.close(); });

test('no number is linked yet: a reply to a customer with no chat waits', async () => {
  await reply('+919800000001', 'Your order is out for delivery');
  assert.equal((await inbound())[0].status, 'unmatched');
  assert.equal((await chats(org.na.id)).length, 0);
});

test('exactly one number linked: the team-first reply is placed on it, and the customer and chat are created', async () => {
  assert.equal((await t.api('PUT', `/whatsapp-accounts/${accNa.id}/payperwa-channel`, { channel_id: 'ch_na' }, org.admin)).status, 200);
  await reply('+919800000002', 'Greetings! Your measurements are awaited');
  const [row] = await inbound();
  assert.equal(row.status, 'processed');
  const list = await chats(org.na.id);
  assert.equal(list.length, 1);
  const c = (await t.api('GET', `/conversations/${list[0].id}`, undefined, org.admin)).body;
  assert.deepEqual(c.messages.map((m) => [m.role, m.text]), [['staff', 'Greetings! Your measurements are awaited']]);
  assert.ok(JSON.stringify((await t.api('GET', '/clients?q=9800000002', undefined, org.admin)).body).includes('+919800000002'));
  assert.equal(c.customer_message_count, 0, 'a team-only chat is not read by the AI: the customer has said nothing');
});

test('a second linked number makes it a guess: a reply to an unknown customer waits again, but a known customer still goes to their own chat', async () => {
  assert.equal((await t.api('PUT', `/whatsapp-accounts/${accVm.id}/payperwa-channel`, { channel_id: 'ch_vm' }, org.admin)).status, 200);
  await reply('+919800000003', 'Hello from the team');
  assert.equal((await inbound())[0].status, 'unmatched');
  assert.equal((await chats(org.vm.id)).length, 0);
  await reply('+919800000002', 'Another update');                              // this customer already has a chat on the first number
  assert.equal((await inbound())[0].status, 'processed');
  assert.equal((await chats(org.na.id)).length, 1);
});

test('the Live feed totals count every stored call, admins only', async () => {
  const s = await t.api('GET', '/whatsapp/inbound-stats', undefined, org.admin);
  assert.equal(s.status, 200);
  assert.deepEqual([s.body.total, s.body.processed, s.body.unmatched, s.body.stored_messages], [4, 2, 2, 2]);   // 4 calls: two placed, two waiting
  assert.equal((await t.api('GET', '/whatsapp/inbound-stats', undefined, org.tokens.priya)).status, 403);
});
