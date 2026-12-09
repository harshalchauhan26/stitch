// The 4-hourly catch-up sweep (services/whatsappInbound.js sweepUnread): reads every chat the AI has not read yet, places waiting
// phone replies, and never reads a chat twice. The model is mocked (setLlm). The 2-minute per-message read is pushed out to an
// hour so only the sweep does the reading here.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { setLlm } from '../src/services/llm.js';
import { drainInbound, sweepUnread } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

const SECRET = 'whsec_sweep_test_secret';
const A = '+919876500001', B = '+919876500002';
let t, org, n = 0, calls = 0;
const ANSWER = { new_items: [{ product: 'Bridal lehenga', quantity: 1, message: 0, confidence: 0.9 }], suggestions: [{ field: 'event_date', value: '2026-12-14', message: 0, confidence: 0.9, evidence: 'for 14 Dec' }] };

// one webhook call, as PayPerWA sends it (a phone reply has no channelId)
const call = async (event, customer, text, when = new Date()) => {
  const wamid = `sw${++n}`;
  const data = event === 'message.received'
    ? { from: customer, contactName: customer, type: 'text', content: text, wamid, channelId: 'ch_sweep' }
    : { contactPhone: customer, type: 'text', text, wamid, sentFrom: 'whatsapp_app', sentAt: when.toISOString() };
  const raw = JSON.stringify({ event, timestamp: when.toISOString(), data });
  const res = await fetch(`${t.url}/whatsapp/payperwa`, { method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'x-payperwa-signature': `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}` } });
  assert.equal(res.status, 200);
  await drainInbound();
};
const leads = async () => (await t.api('GET', `/leads?brand=${org.na.id}`, undefined, org.admin)).body;
const rows = (b) => (Array.isArray(b) ? b : b.items ?? b.leads ?? []);
const chats = async () => (await t.api('GET', `/conversations?brand=${org.na.id}`, undefined, org.admin)).body;

before(async () => {
  process.env.PAYPERWA_WEBHOOK_SECRET = SECRET;
  process.env.AUTO_READ_DELAY_MS = '3600000';
  setLlm(async () => { calls++; return JSON.stringify(ANSWER); });
  t = await startApp();
  org = await seedOrg(t);
  const acc = (await t.api('GET', `/brands/${org.na.id}/whatsapp-accounts`, undefined, org.admin)).body[0];
  await t.api('PUT', `/whatsapp-accounts/${acc.id}/payperwa-channel`, { channel_id: 'ch_sweep' }, org.admin);
});
after(async () => {
  setLlm(null);
  for (const k of ['PAYPERWA_WEBHOOK_SECRET', 'AUTO_READ_DELAY_MS', 'AUTO_READ']) delete process.env[k];
  await t.close();
});

test('the sweep reads every unread chat once, including a chat the team started with a phone reply', async () => {
  await call('message.received', A, 'Need a bridal lehenga for 14 Dec');
  await call('message.sent', B, 'Hi! Following up on your enquiry');           // the team wrote first: one number is linked, so the reply is placed and B's chat is created
  assert.equal((await chats()).length, 2);
  await call('message.received', B, 'Yes, I want a lehenga for 14 Dec');
  assert.equal(calls, 0, 'nothing has been read yet');

  const r = await sweepUnread({ gapMs: 0 });
  assert.equal(r.replayed, 0, 'nothing was waiting');
  assert.equal(r.read, 2);
  assert.equal(calls, 2, 'one model call per unread chat');
  assert.equal(rows(await leads()).length, 2, 'a lead for each customer');
  const bChat = (await chats()).find((c) => c.message_count === 2);
  assert.ok(bChat, "B's chat now holds the customer's message and the team's reply");
});

test('a second sweep reads nothing: no chat has anything new', async () => {
  const before = calls;
  const r = await sweepUnread({ gapMs: 0 });
  assert.deepEqual([r.read, r.failed, calls - before], [0, 0, 0]);
});

test('something new arrives: only that chat is read again', async () => {
  await new Promise((ok) => setTimeout(ok, 15));                                // the new message must be later than the last read
  await call('message.received', A, 'Also budget around 2.5 lakh');
  const before = calls;
  const r = await sweepUnread({ gapMs: 0 });
  assert.deepEqual([r.read, calls - before], [1, 1]);
  assert.equal(rows(await leads()).length, 2, 'it filled the open lead, no new lead');
});

test('with the AI switched off the sweep still places waiting replies but reads nothing', async () => {
  await new Promise((ok) => setTimeout(ok, 15));
  await call('message.received', A, 'One more thing');
  const before = calls;
  process.env.AUTO_READ = 'off';
  const off = await sweepUnread({ gapMs: 0 });
  delete process.env.AUTO_READ;
  assert.deepEqual([off.read, calls - before], [0, 0]);
  assert.match(off.skipped, /off or has no key/);
  const back = await sweepUnread({ gapMs: 0 });                                  // switched on again: the chat is read now
  assert.deepEqual([back.read, calls - before], [1, 1]);
});

test('a read that fails is counted and tried again at the next sweep', async () => {
  await new Promise((ok) => setTimeout(ok, 15));
  await call('message.received', B, 'Any update?');
  let fail = true;
  setLlm(async () => { calls++; if (fail) throw new Error('Groq is down'); return JSON.stringify(ANSWER); });
  const bad = await sweepUnread({ gapMs: 0 });
  assert.deepEqual([bad.read, bad.failed], [0, 1]);
  fail = false;
  const good = await sweepUnread({ gapMs: 0 });
  assert.deepEqual([good.read, good.failed], [1, 0]);
});

test('the "Read all unread chats" button: admins only, answers at once, then reads in the background', async () => {
  process.env.AUTO_READ_GAP_MS = '0';
  await new Promise((ok) => setTimeout(ok, 15));
  await call('message.received', A, 'Please confirm the delivery date');
  assert.equal((await t.api('POST', '/conversations/read-unread', {}, org.tokens.priya)).status, 403, 'sales cannot');
  const before = calls;
  const r = await t.api('POST', '/conversations/read-unread', {}, org.admin);
  assert.equal(r.status, 202);
  assert.deepEqual([r.body.started, r.body.unread], [true, 1]);
  for (let i = 0; i < 60 && calls === before; i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(calls, before + 1, 'the chat was read in the background');
  await new Promise((ok) => setTimeout(ok, 50));
  const again = await t.api('POST', '/conversations/read-unread', {}, org.admin);
  assert.deepEqual([again.body.started, again.body.unread], [false, 0], 'nothing left to read');
  assert.match(again.body.reason, /already/);
});

test('the button works even with AUTO_READ=off (that only stops the automatic reads), but not without a key', async () => {
  await new Promise((ok) => setTimeout(ok, 15));
  await call('message.received', B, 'Is the lehenga ready?');
  process.env.AUTO_READ = 'off';
  const before = calls;
  assert.equal((await t.api('POST', '/conversations/read-unread', {}, org.admin)).body.started, true);
  for (let i = 0; i < 60 && calls === before; i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(calls, before + 1);
  delete process.env.AUTO_READ;

  setLlm(null);                                             // no key
  const saved = process.env.GROQ_API_KEY; delete process.env.GROQ_API_KEY;
  const none = await t.api('POST', '/conversations/read-unread', {}, org.admin);
  assert.equal(none.body.started, false);
  assert.match(none.body.reason, /OPENAI_API_KEY, GEMINI_API_KEY or GROQ_API_KEY must be set/);
  if (saved) process.env.GROQ_API_KEY = saved;
});
