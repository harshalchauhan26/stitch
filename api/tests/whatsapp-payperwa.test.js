// Live WhatsApp messages through PayPerWA (POST /api/whatsapp/payperwa). It shares the queue, matching and retry of the Meta path
// (services/whatsappInbound.js), so these tests only cover what is PayPerWA's own: the signature, its format and its channel ids.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { checkPayPerWA, drainInbound, flattenPayPerWA } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

const SECRET = `whsec_${'ab12'.repeat(12)}`;
const CHANNEL = 'ch_noor';
const CUSTOMER = '+919876543210';
const at = (iso) => new Date(iso).toISOString();
const sigOf = (raw, secret = SECRET) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;

const received = (wamid, content, when, extra = {}) => ({
  event: 'message.received', timestamp: at(when),
  data: { from: CUSTOMER, contactName: 'Riya Menon', type: 'text', content, wamid, messageId: `m_${wamid}`, conversationId: 'cv1', channelId: CHANNEL, ...extra },
});
const sent = (wamid, when, extra = {}) => ({
  event: 'message.sent', timestamp: at(when),
  data: { messageId: `m_${wamid}`, wamid, contactPhone: CUSTOMER, contactName: 'Riya Menon', status: 'sent', sentFrom: 'whatsapp_app', channelId: CHANNEL, sentAt: at(when), ...extra },
});

describe('reading PayPerWA payloads (no database)', () => {
  test('a customer message and a reply typed on the phone become messages; status events and the rest are ignored', () => {
    const r = flattenPayPerWA(received('w1', 'Hi, need a lehenga for 14 Dec', '2026-11-20T10:00:00Z'));
    assert.deepEqual(r.messages.map((m) => [m.role, m.customer, m.customerName, m.text, m.media, m.channelId, m.wamid, m.ts.toISOString()]),
      [['customer', CUSTOMER, 'Riya Menon', 'Hi, need a lehenga for 14 Dec', null, CHANNEL, 'w1', '2026-11-20T10:00:00.000Z']]);

    const img = flattenPayPerWA(received('w2', 'Photo (1 image)', '2026-11-20T10:01:00Z', { type: 'image' }));
    assert.deepEqual(img.messages.map((m) => [m.text, m.media]), [['Photo (1 image)', 'image']]);
    assert.deepEqual(flattenPayPerWA(received('w3', { text: 'object form' }, '2026-11-20T10:01:00Z')).messages.map((m) => m.text), ['object form']);

    const reply = flattenPayPerWA(sent('a1', '2026-11-20T10:05:00Z', { text: 'Sure, sharing the collection' }));
    assert.deepEqual(reply.messages.map((m) => [m.role, m.customer, m.text, m.ts.toISOString()]), [['staff', CUSTOMER, 'Sure, sharing the collection', '2026-11-20T10:05:00.000Z']]);
    assert.match(flattenPayPerWA(sent('a2', '2026-11-20T10:06:00Z')).messages[0].text, /text not available/);

    // the envelope's time is used when the data has none
    const noTime = flattenPayPerWA({ event: 'message.received', timestamp: '2026-11-21T08:00:00Z', data: { from: CUSTOMER, type: 'text', content: 'x', wamid: 'w9', channelId: CHANNEL } });
    assert.equal(noTime.messages[0].ts.toISOString(), '2026-11-21T08:00:00.000Z');

    for (const e of ['message.delivered', 'message.read', 'message.failed', 'campaign.completed']) {
      const x = flattenPayPerWA({ event: e, timestamp: at('2026-11-20T10:00:00Z'), data: { wamid: 'w1', contactPhone: CUSTOMER, channelId: CHANNEL } });
      assert.deepEqual([x.messages.length, x.ignored], [0, { [`event:${e}`]: 1 }]);
    }
    assert.deepEqual(flattenPayPerWA(sent('a3', '2026-11-20T10:00:00Z', { sentFrom: 'campaign' })).ignored, { 'event:message.sent': 1 });
  });

  test('the signature is the HMAC of the raw body keyed with the whole secret; with no secret set everything is refused', () => {
    const raw = Buffer.from('{"a":1}');
    assert.equal(checkPayPerWA({ rawBody: raw, signature: sigOf(raw) }, { PAYPERWA_WEBHOOK_SECRET: SECRET }), null);
    assert.equal(checkPayPerWA({ rawBody: Buffer.from('{"a":2}'), signature: sigOf(raw) }, { PAYPERWA_WEBHOOK_SECRET: SECRET }), 'bad_signature');
    assert.equal(checkPayPerWA({ rawBody: raw, signature: sigOf(raw, SECRET.replace('whsec_', '')) }, { PAYPERWA_WEBHOOK_SECRET: SECRET }), 'bad_signature');   // prefix stripped
    assert.equal(checkPayPerWA({ rawBody: raw, signature: undefined }, { PAYPERWA_WEBHOOK_SECRET: SECRET }), 'bad_signature');
    assert.equal(checkPayPerWA({ rawBody: raw, signature: sigOf(raw) }, {}), 'not_configured');
  });
});

describe('the PayPerWA webhook', () => {
  let t, org, accountId;
  const post = async (payload, { sign = true, secret = SECRET } = {}) => {
    const raw = JSON.stringify(payload);
    const res = await fetch(`${t.url}/whatsapp/payperwa`, {
      method: 'POST', body: raw,
      headers: { 'content-type': 'application/json', ...(sign ? { 'x-payperwa-signature': sigOf(raw, secret) } : {}) },
    });
    await drainInbound();
    return res.status;
  };
  const inbound = async (q = '') => (await t.api('GET', `/whatsapp/inbound${q}`, undefined, org.admin)).body;
  const chat = async () => {
    const list = (await t.api('GET', `/conversations?brand=${org.na.id}`, undefined, org.admin)).body;
    assert.equal(list.length, 1);
    return (await t.api('GET', `/conversations/${list[0].id}`, undefined, org.admin)).body;
  };

  before(async () => {
    process.env.PAYPERWA_WEBHOOK_SECRET = SECRET;
    t = await startApp();
    org = await seedOrg(t);
    accountId = (await t.api('GET', `/brands/${org.na.id}/whatsapp-accounts`, undefined, org.admin)).body[0].id;
  });
  after(async () => { delete process.env.PAYPERWA_WEBHOOK_SECRET; await t.close(); });

  test('an unsigned or wrongly signed call gets 401 and nothing is stored; with no secret set the route answers 503', async () => {
    assert.equal(await post(received('bad1', 'hello', '2026-11-20T09:00:00Z'), { sign: false }), 401);
    assert.equal(await post(received('bad2', 'hello', '2026-11-20T09:00:00Z'), { secret: 'whsec_wrong' }), 401);
    assert.equal((await inbound()).length, 0);
    delete process.env.PAYPERWA_WEBHOOK_SECRET;
    assert.equal(await post(received('bad3', 'hello', '2026-11-20T09:00:00Z')), 503);
    process.env.PAYPERWA_WEBHOOK_SECRET = SECRET;
    assert.equal((await inbound()).length, 0);
  });

  test('a message from a channel no number has stays unmatched, with the raw call kept and the channel named', async () => {
    assert.equal(await post(received('w1', 'Hi, need a lehenga for 14 Dec, budget 2L', '2026-11-20T10:00:00Z')), 200);
    const rows = await inbound('?status=unmatched');
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].provider, rows[0].summary.unmatched_channels, rows[0].payload.data.wamid], ['payperwa', [CHANNEL], 'w1']);
    assert.equal((await t.api('GET', `/conversations?brand=${org.na.id}`, undefined, org.admin)).body.length, 0);
  });

  test('only an admin maps a channel, a channel belongs to one number, and after mapping + retry the message is stored', async () => {
    const url = `/whatsapp-accounts/${accountId}/payperwa-channel`;
    assert.equal((await t.api('PUT', url, { channel_id: CHANNEL }, org.tokens.priya)).status, 403);
    assert.equal((await t.api('PUT', url, { channel_id: CHANNEL }, org.tokens.arjun)).status, 403);
    const r = await t.api('PUT', url, { channel_id: CHANNEL }, org.admin);
    assert.deepEqual([r.status, r.body.payperwa_channel_id], [200, CHANNEL]);
    const vmAccount = (await t.api('GET', `/brands/${org.vm.id}/whatsapp-accounts`, undefined, org.admin)).body[0].id;
    assert.equal((await t.api('PUT', `/whatsapp-accounts/${vmAccount}/payperwa-channel`, { channel_id: CHANNEL }, org.admin)).status, 409);

    const [row] = await inbound('?status=unmatched');
    assert.equal((await t.api('POST', `/whatsapp/inbound/${row.id}/retry`, undefined, org.admin)).status, 200);
    await drainInbound();
    assert.equal((await inbound('?status=unmatched')).length, 0);
    const c = await chat();
    assert.deepEqual(c.messages.map((m) => [m.role, m.sender, m.text]), [['customer', 'Riya Menon', 'Hi, need a lehenga for 14 Dec, budget 2L']]);
    assert.ok(JSON.stringify((await t.api('GET', '/clients?q=Riya', undefined, org.admin)).body).includes(CUSTOMER));
  });

  test('the same wamid sent again is stored once', async () => {
    assert.equal(await post(received('w1', 'Hi, need a lehenga for 14 Dec, budget 2L', '2026-11-20T10:00:00Z')), 200);
    assert.equal((await chat()).messages.length, 1);
    assert.equal((await inbound())[0].summary.repeats, 1);
  });

  test("the team's reply typed on the phone is stored as staff, in time order", async () => {
    assert.equal(await post(sent('a1', '2026-11-20T10:05:00Z', { text: 'Hi Riya! Sharing our bridal collection', channelId: undefined })), 200);   // real phone replies carry no channelId
    assert.equal(await post(received('w2', 'Lovely, the red one please', '2026-11-20T10:09:00Z')), 200);
    const c = await chat();
    assert.deepEqual(c.messages.map((m) => [m.idx, m.role, m.text.slice(0, 12)]), [[0, 'customer', 'Hi, need a l'], [1, 'staff', 'Hi Riya! Sha'], [2, 'customer', 'Lovely, the ']]);
    assert.equal((await t.api('GET', `/conversations/${c.id}`, undefined, org.tokens.arjun)).status, 404);     // another brand's team
  });

  test('status events are accepted and ignored: nothing is added to the chat', async () => {
    for (const e of ['message.delivered', 'message.read', 'message.failed']) {
      assert.equal(await post({ event: e, timestamp: at('2026-11-20T10:10:00Z'), data: { messageId: 'm_a1', wamid: 'a1', contactPhone: CUSTOMER, status: e.split('.')[1], sentFrom: 'whatsapp_app', channelId: CHANNEL } }), 200);
    }
    const rows = await inbound();
    assert.deepEqual(rows.slice(0, 3).map((r) => [r.status, Object.keys(r.summary.ignored)[0]]),
      [['processed', 'event:message.failed'], ['processed', 'event:message.read'], ['processed', 'event:message.delivered']]);
    assert.equal((await chat()).messages.length, 3);
  });
});
