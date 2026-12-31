// The whole live pipeline: a PayPerWA webhook call -> stored message -> the chat is read automatically -> a lead with
// suggestions -> accepted by a person. The model is mocked (setLlm), so no key or network is needed.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { setLlm } from '../src/services/llm.js';
import { checkPayPerWA, drainInbound, drainReads } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

const SECRET = 'whsec_pipeline_test_secret';
const CUSTOMER = '+919876500001';
let t, org, n = 0, answer = {}, calls = 0;

const post = async (content, extra = {}) => {
  const raw = JSON.stringify({ event: 'message.received', timestamp: new Date().toISOString(),
    data: { from: CUSTOMER, contactName: 'Kavya Iyer', type: 'text', content, wamid: `wl${++n}`, channelId: 'ch_live', ...extra } });
  const res = await fetch(`${t.url}/whatsapp/payperwa`, { method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'x-payperwa-signature': `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}` } });
  assert.equal(res.status, 200);
  await drainInbound();
  await drainReads();
};
const leads = async () => (await t.api('GET', `/leads?brand=${org.na.id}`, undefined, org.admin)).body;
const list = (b) => (Array.isArray(b) ? b : b.items ?? b.leads ?? []);

before(async () => {
  process.env.PAYPERWA_WEBHOOK_SECRET = `whsec_other_account,${SECRET}`;     // two PayPerWA accounts: either secret is accepted
  process.env.AUTO_READ_DELAY_MS = '0';
  setLlm(async () => { calls++; return JSON.stringify(answer); });
  t = await startApp();
  org = await seedOrg(t);
  const acc = (await t.api('GET', `/brands/${org.na.id}/whatsapp-accounts`, undefined, org.admin)).body[0];
  assert.equal((await t.api('PUT', `/whatsapp-accounts/${acc.id}/payperwa-channel`, { channel_id: 'ch_live' }, org.admin)).status, 200);
});
after(async () => {
  setLlm(null);
  delete process.env.PAYPERWA_WEBHOOK_SECRET; delete process.env.AUTO_READ_DELAY_MS;
  await t.close();
});

test('a list of secrets: any one of them signs a call', () => {
  const raw = Buffer.from('{}');
  const sig = (s) => `sha256=${crypto.createHmac('sha256', s).update(raw).digest('hex')}`;
  const env = { PAYPERWA_WEBHOOK_SECRET: 'whsec_a, whsec_b' };
  assert.equal(checkPayPerWA({ rawBody: raw, signature: sig('whsec_a') }, env), null);
  assert.equal(checkPayPerWA({ rawBody: raw, signature: sig('whsec_b') }, env), null);
  assert.equal(checkPayPerWA({ rawBody: raw, signature: sig('whsec_c') }, env), 'bad_signature');
});

test('"hi" alone is read but starts no lead', async () => {
  answer = { suggestions: [], new_items: [] };
  await post('hi');
  assert.equal(calls, 1);
  assert.equal(list(await leads()).length, 0);
});

test('a real enquiry starts a lead with its product, and with a wait set the values wait as suggestions', async () => {
  assert.equal((await t.api('PUT', '/settings/chat-reading', { accept_after_hours: 3 }, org.admin)).status, 200);
  answer = { new_items: [{ product: 'Bridal lehenga', quantity: 1, message: 1, confidence: 0.9 }],
    suggestions: [{ field: 'event_date', value: '2026-12-14', message: 1, confidence: 0.9, evidence: 'wedding on 14 Dec' }] };
  await post('Need a bridal lehenga for my wedding on 14 Dec');
  const [lead] = list(await leads());
  assert.ok(lead, 'a lead was created');
  const full = (await t.api('GET', `/leads/${lead.id}`, undefined, org.tokens.priya)).body;     // the brand's sales team sees it
  assert.equal(full.items.length, 1);
  assert.equal(full.fields.event_date, undefined, 'nothing is saved before a person accepts');
  const [run] = (await t.api('GET', `/leads/${lead.id}/extractions`, undefined, org.tokens.priya)).body;
  assert.deepEqual(run.suggestions.map((s) => [s.field, s.status]), [['event_date', 'pending'], ['country', 'pending'], ['lead_source', 'pending']]);
  assert.equal((await t.api('GET', `/leads/${lead.id}`, undefined, org.tokens.arjun)).status, 404, 'another brand\'s team cannot see it');

  // the next message fills the SAME lead instead of starting another
  answer = { suggestions: [{ field: 'budget_max', value: 200000, message: 2, confidence: 0.8 }], new_items: [] };
  await post('Budget is around 2 lakh');
  assert.equal(list(await leads()).length, 1);
  const [latest] = (await t.api('GET', `/leads/${lead.id}/extractions`, undefined, org.tokens.priya)).body;
  assert.deepEqual(latest.suggestions.map((s) => s.field), ['budget_max', 'country', 'lead_source']);

  const r = (await t.api('POST', `/extractions/${latest.id}/accept`, {}, org.tokens.priya)).body;
  assert.equal(r.applied, 3);
  assert.equal((await t.api('GET', `/leads/${lead.id}`, undefined, org.tokens.priya)).body.fields.budget_max, 20000000);
  assert.equal((await t.api('PUT', '/settings/chat-reading', { accept_after_hours: 0 }, org.admin)).status, 200);
});

test('Right away (the default): a value the customer wrote is saved as soon as the chat is read; guesses still wait', async () => {
  const first = list(await leads())[0]?.lead_no;
  answer = { new_items: [], suggestions: [{ field: 'event_date', value: '2027-01-20', message: 0, confidence: 0.9, evidence: 'reception on 20 Jan' }] };
  await post('Also need an outfit for the reception on 20 Jan', { from: '+919845011223', contactName: 'Ritu Menon' });
  const lead = list(await leads()).find((l) => l.lead_no !== first);
  const full = (await t.api('GET', `/leads/${lead.id}`, undefined, org.tokens.priya)).body;
  assert.equal(full.fields.event_date, '2027-01-20', 'saved without waiting');
  const [run] = (await t.api('GET', `/leads/${lead.id}/extractions`, undefined, org.tokens.priya)).body;
  const st = Object.fromEntries(run.suggestions.map((s) => [s.field, s.status]));
  assert.equal(st.event_date, 'accepted');
  assert.equal(st.lead_source, 'pending', 'a guess Stitch made is never saved by itself');
});

test('with AUTO_READ=off nothing is read', async () => {
  process.env.AUTO_READ = 'off';
  const before = calls;
  await post('One more thing');
  delete process.env.AUTO_READ;
  assert.equal(calls, before);
});

test('an unreadable message (type unknown) is stored but does not cost an AI read', async () => {
  const before = calls;
  await post('Message type unknown', { type: 'unsupported' });
  assert.equal(calls, before);
});

test('the internal only-if-found switch cannot be sent by a client: the extract route still answers with a run', async () => {
  answer = { suggestions: [], new_items: [] };
  const [lead] = list(await leads());
  const convs = (await t.api('GET', `/leads/${lead.id}/conversations`, undefined, org.admin)).body;
  const r = await t.api('POST', `/conversations/${convs[0].id}/extract`, { lead_id: lead.id, only_if_found: true }, org.admin);
  assert.equal(r.status, 201);
  assert.ok(r.body?.id, 'a normal run, not null');
});
