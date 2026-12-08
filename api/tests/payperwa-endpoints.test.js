// PayPerWA webhooks added in Settings: each has its own signing secret, any active one is accepted, admins only.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { seedOrg, startApp } from './helpers.js';

let t, o;
const A = 'whsec_aaaaaaaaaaaaaaaaaaaaaaaa1111', B = 'whsec_bbbbbbbbbbbbbbbbbbbbbbbb2222';
const call = (secret) => {
  const raw = JSON.stringify({ event: 'message.received', data: { from: '+919900000001', channelId: 'nobody', wamid: `w${Math.random()}`, type: 'text', content: 'Hi' } });
  return fetch(t.url + '/whatsapp/payperwa', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-payperwa-signature': `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}` } }).then((r) => r.status);
};
before(async () => { delete process.env.PAYPERWA_WEBHOOK_SECRET; t = await startApp(); o = await seedOrg(t); });
after(async () => { await t.close(); });

test('several webhooks at once; each secret works, an unknown one does not; pausing and removing stop one', async () => {
  assert.equal(await call(A), 503, 'nothing added yet');
  const a = (await t.api('POST', '/whatsapp/payperwa-endpoints', { name: 'Account one', secret: A }, o.admin)).body;
  const b = (await t.api('POST', '/whatsapp/payperwa-endpoints', { name: 'Account two', secret: B }, o.admin)).body;
  assert.equal(a.secret_hint, '…1111');
  assert.equal(JSON.stringify([a, b]).includes(A), false, 'the secret is never sent back');
  assert.deepEqual([await call(A), await call(B), await call('whsec_cccccccccccccccccccccccc3333')], [200, 200, 401]);
  await new Promise((ok) => setTimeout(ok, 200));
  const list = (await t.api('GET', '/whatsapp/payperwa-endpoints', undefined, o.admin)).body;
  assert.deepEqual(list.endpoints.map((e) => [e.name, e.calls]), [['Account one', 1], ['Account two', 1]]);
  assert.ok(list.endpoints[0].last_call_at);
  await t.api('PATCH', `/whatsapp/payperwa-endpoints/${a.id}`, { active: false }, o.admin);
  assert.deepEqual([await call(A), await call(B)], [401, 200], 'a paused webhook is refused');
  assert.equal((await t.api('DELETE', `/whatsapp/payperwa-endpoints/${b.id}`, undefined, o.admin)).status, 204);
  assert.equal(await call(B), 503, 'a removed one is gone, and with none left PayPerWA is not set up');
});

test('admins only, and a bad or repeated secret is refused', async () => {
  assert.equal((await t.api('GET', '/whatsapp/payperwa-endpoints', undefined, o.tokens.priya)).status, 403);
  assert.equal((await t.api('POST', '/whatsapp/payperwa-endpoints', { name: 'x', secret: A }, o.tokens.priya)).status, 403);
  assert.equal((await t.api('POST', '/whatsapp/payperwa-endpoints', { name: 'x', secret: 'not-a-secret' }, o.admin)).status, 400);
  assert.equal((await t.api('POST', '/whatsapp/payperwa-endpoints', { name: 'again', secret: A }, o.admin)).status, 409);
});
