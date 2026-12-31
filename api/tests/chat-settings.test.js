// Settings → Reading chats (per tenant switches the automatic reads obey) and uploads that find the brand number themselves.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, Conversation } from '../src/models/index.js';
import { complete, setLlm } from '../src/services/llm.js';
import { autoRead } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

let t, o;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
before(async () => { t = await startApp(); o = await seedOrg(t); });
after(async () => { setLlm(null); await t.close(); });

test('everyone sees the reading settings, only an admin changes them, and the wait is one of 1, 3, 6 or 24 hours', async () => {
  const d = ok(await t.api('GET', '/settings/chat-reading', undefined, o.tokens.priya));
  assert.deepEqual([d.auto_read, d.read_unlinked, d.auto_accept, d.accept_after_hours], [true, true, true, 0], 'AI values are saved right away by default');
  assert.equal((await t.api('PUT', '/settings/chat-reading', { auto_read: false }, o.tokens.priya)).status, 403);
  const s = ok(await t.api('PUT', '/settings/chat-reading', { auto_accept: false, accept_after_hours: 6 }, o.admin));
  assert.deepEqual([s.auto_read, s.auto_accept, s.accept_after_hours], [true, false, 6]);
  assert.equal((await t.api('PUT', '/settings/chat-reading', { accept_after_hours: 2 }, o.admin)).status, 400);
  ok(await t.api('PUT', '/settings/chat-reading', { auto_accept: true, accept_after_hours: 3 }, o.admin));
});

test('automatic reads follow the switches; the "read all now" button does not', async () => {
  let calls = 0;
  setLlm(async () => { calls++; return JSON.stringify({ new_items: [], suggestions: [] }); });
  const conv = ok(await t.api('POST', '/conversations', { file_name: 'WhatsApp Chat with +91 98111 70001.txt', text: '[12/10/26, 10:02:00 AM] +91 98111 70001: Hi, I need a lehenga' }, o.tokens.priya), 201).id;
  ok(await t.api('PUT', '/settings/chat-reading', { auto_read: false }, o.admin));
  assert.equal(await autoRead(conv), null);
  ok(await t.api('PUT', '/settings/chat-reading', { auto_read: true, read_unlinked: false }, o.admin));
  assert.equal(await autoRead(conv), null, 'no lead for this customer, and chats without a lead are not read');
  assert.equal(calls, 0);
  await autoRead(conv, { manual: true });
  assert.equal(calls, 1);
  ok(await t.api('PUT', '/settings/chat-reading', { read_unlinked: true }, o.admin));
});

test('an upload finds the brand number from the file, and asks only when it cannot tell', async () => {
  // Meera sees both brands: the brand's name as a sender settles it
  const vm = ok(await t.api('POST', '/conversations', { file_name: 'WhatsApp Chat with +91 98111 70002.txt',
    text: '[12/10/26, 10:02:00 AM] +91 98111 70002: Hi, do you have a sherwani?\n[12/10/26, 10:05:00 AM] Veda Menswear: Yes, in three colours' }, o.tokens.meera), 201);
  assert.equal(String((await Conversation.findById(vm.id).lean()).brand_id), o.vm.id);
  const r = await t.api('POST', '/conversations', { file_name: 'WhatsApp Chat with +91 98111 70003.txt', text: '[12/10/26, 10:02:00 AM] +91 98111 70003: Hello' }, o.tokens.meera);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'account_needed');
  assert.equal(r.body.accounts.length, 2);
  assert.deepEqual(r.body.accounts.map((a) => a.phone).sort(), ['+919811100001', '+919811100002'], 'the list shows each number');
  // the brand's own number as a sender settles it too
  const byNumber = ok(await t.api('POST', '/conversations', { file_name: 'chat.txt',
    text: '[12/10/26, 10:02:00 AM] +91 98111 00001: Hello from the shop\n[12/10/26, 10:03:00 AM] +91 98111 70005: Hi, a lehenga please' }, o.tokens.meera), 201);
  const conv = await Conversation.findById(byNumber.id).lean();
  assert.equal(String(conv.brand_id), o.na.id);
  assert.equal((await Client.findById(conv.client_id).lean()).phone_e164, '+919811170005', 'the customer is the other number, not the shop');
  // Priya sees one brand: its number is used
  const na = ok(await t.api('POST', '/conversations', { file_name: 'WhatsApp Chat with +91 98111 70004.txt', text: '[12/10/26, 10:02:00 AM] +91 98111 70004: Hello' }, o.tokens.priya), 201);
  assert.equal(String((await Conversation.findById(na.id).lean()).brand_id), o.na.id);
});

test('an admin types a model name in Settings and the next read uses it, without a restart; empty goes back to the default', async () => {
  const keep = process.env.OPENAI_API_KEY, realFetch = globalThis.fetch;
  process.env.OPENAI_API_KEY = 'o';
  setLlm(null);
  const sent = [];
  globalThis.fetch = async (u, init) => {
    if (!String(u).includes('openai.com')) return realFetch(u, init);
    sent.push(JSON.parse(init.body).model);
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] }), { status: 200 });
  };
  try {
    const d = ok(await t.api('GET', '/settings/chat-reading', undefined, o.tokens.priya));
    assert.deepEqual([d.models.openai, d.model_defaults.openai, d.model_keys.openai], [null, 'gpt-6.1-terra', true]);
    assert.equal((await t.api('PUT', '/settings/chat-reading', { models: { openai: 'gpt-x' } }, o.tokens.priya)).status, 403);
    assert.equal((await t.api('PUT', '/settings/chat-reading', { models: { openai: 'bad name; drop' } }, o.admin)).status, 400);
    const s = ok(await t.api('PUT', '/settings/chat-reading', { models: { openai: '  gpt-6-luna ' } }, o.admin));
    assert.equal(s.models.openai, 'gpt-6-luna');
    await complete({ system: 's', user: 'u' });
    const test = ok(await t.api('POST', '/settings/chat-reading/test', {}, o.admin));
    assert.deepEqual(test.map((r) => [r.name, r.model, r.ok]), [['OpenAI', 'gpt-6-luna', true]]);
    ok(await t.api('PUT', '/settings/chat-reading', { models: { openai: '' } }, o.admin));
    await complete({ system: 's', user: 'u' });
    assert.deepEqual(sent, ['gpt-6-luna', 'gpt-6-luna', 'gpt-6.1-terra']);
  } finally {
    globalThis.fetch = realFetch;
    if (keep === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep;
  }
});
