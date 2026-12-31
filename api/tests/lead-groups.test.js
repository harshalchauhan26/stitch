// Lead groups: paid chats are read by the AI, the rest follow from rules; a person's choice stays; the stage never moves.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setLlm } from '../src/services/llm.js';
import { groupLeads } from '../src/services/leadGroups.js';
import { Conversation, Lead, Message } from '../src/models/index.js';
import { seedOrg, startApp } from './helpers.js';

let t, org, answer = {}, calls = [];
const at = (min) => new Date(Date.now() - 86400_000 + min * 60_000);
let phone = 9876501000;

async function chat(brand, lines, { product = true } = {}) {
  const r = await t.api('POST', '/leads', { brand_id: brand.id, client: { phone: `+91${++phone}` }, items: product ? [{ product: 'Kurta', quantity: 1 }] : [] }, org.admin);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const lead = await Lead.findById(r.body.id).lean();
  const acc = (await t.api('GET', `/brands/${brand.id}/whatsapp-accounts`, undefined, org.admin)).body[0];
  const c = await Conversation.create({ tenant_id: lead.tenant_id, whatsapp_account_id: acc.id, brand_id: brand.id, client_id: lead.client_id, content_hash: `h${phone}`, lead_links: [{ lead_id: lead._id }], status: 'linked' });
  await say(c, lines);
  return { lead, c };
}
async function say(c, lines) {
  const n = await Message.countDocuments({ conversation_id: c._id });
  await Message.insertMany(lines.map(([role, text, media], i) => ({ tenant_id: c.tenant_id, conversation_id: c._id, idx: n + i, ts: at(n + i), sender: role, role, text, media: media ?? null, msg_hash: `${c._id}${n + i}` })));
  await Conversation.updateOne({ _id: c._id }, { $set: { message_count: n + lines.length, last_msg_at: at(n + lines.length) } });
}
const groupOf = async (l) => (await Lead.findById(l._id).lean()).group;

before(async () => {
  setLlm(async ({ user }) => { calls.push(user); return JSON.stringify(answer); });
  t = await startApp(); org = await seedOrg(t);
});
after(async () => { setLlm(null); await t.close(); });

test('paid is qualified with its message; the stage, version and last change stay', async () => {
  const { lead } = await chat(org.na, [['customer', 'I want this'], ['staff', 'Here is the payment link https://rzp.io/x'], ['customer', '', 'image'], ['staff', 'Thank you']]);
  answer = { status: 'paid', line: 3, reason: 'Staff thanked after the screenshot' };
  const r = await groupLeads();
  assert.equal(r.ai, 1);
  assert.match(calls[0], /\[2\] .*CUSTOMER: <image>/);
  const now = await Lead.findById(lead._id).lean();
  assert.equal(now.group.name, 'qualified');
  assert.equal(String(now.group.message_id), String((await Message.findOne({ conversation_id: { $exists: true }, idx: 3 }).lean())._id));
  assert.deepEqual([now.stage, now.stage_type, now.version, +now.updated_at], [lead.stage, 'open', lead.version, +lead.updated_at]);
});

test('no payment words: no AI call; four customer messages and a product is warm, less is cold', async () => {
  calls = [];
  const warm = await chat(org.na, [['customer', 'Hi'], ['customer', 'In red?'], ['customer', 'Size M'], ['customer', 'For a wedding']]);
  const cold = await chat(org.na, [['customer', 'Hi']]);
  await groupLeads();
  assert.equal(calls.length, 0);
  assert.equal((await groupOf(warm.lead)).name, 'warm');
  assert.equal((await groupOf(cold.lead)).name, 'cold');
  assert.equal((await groupLeads()).grouped, 0, 'nothing new: nothing is grouped again');
});

test('a new message sorts the lead again; a failed or odd answer changes nothing and is retried later', async () => {
  const { lead, c } = await chat(org.vm, [['staff', 'Please pay here https://rzp.io/y']]);
  answer = { status: 'asked', line: 0 };
  await groupLeads();
  assert.equal((await groupOf(lead)).name, 'hot');
  await say(c, [['customer', 'Paid'], ['staff', 'Received']]);
  answer = { status: 'banana' };
  assert.equal((await groupLeads()).failed, 1);
  assert.equal((await groupOf(lead)).name, 'hot');
  assert.equal((await groupLeads()).failed, 0, 'not again within the hour');
  await Conversation.updateOne({ _id: c._id }, { $set: { group_failed_at: at(0) } });
  answer = { status: 'paid', line: 2 };
  await groupLeads();
  assert.equal((await groupOf(lead)).name, 'qualified');
});

test('a person\'s choice stays until it is handed back', async () => {
  const { lead, c } = await chat(org.na, [['staff', 'Please pay here https://rzp.io/z']]);
  answer = { status: 'asked', line: 0 };
  await groupLeads();
  assert.equal((await t.api('POST', `/leads/${lead._id}/group`, { group: 'banana' }, org.admin)).status, 400);
  assert.equal((await t.api('POST', `/leads/${lead._id}/group`, { group: 'cold' }, org.tokens.arjun)).status, 404, 'another brand\'s team');
  const r = await t.api('POST', `/leads/${lead._id}/group`, { group: 'cold' }, org.tokens.priya);
  assert.equal(r.status, 200); assert.equal(r.body.group.by, 'person');
  await say(c, [['customer', 'Paid']]);
  await groupLeads();
  assert.equal((await groupOf(lead)).name, 'cold');
  await t.api('POST', `/leads/${lead._id}/group`, { group: null }, org.tokens.priya);
  await groupLeads();
  assert.equal((await groupOf(lead)).name, 'hot');
});

test('the views and their counts keep to the brands the user can see', async () => {
  const all = (await t.api('GET', '/leads/groups', undefined, org.admin)).body;
  assert.deepEqual(all, { qualified: 2, hot: 1, warm: 1, cold: 1, other: 0 });
  assert.deepEqual((await t.api('GET', '/leads/groups', undefined, org.tokens.arjun)).body, { qualified: 1, hot: 0, warm: 0, cold: 0, other: 0 });
  const list = (await t.api('GET', '/leads?group=qualified', undefined, org.tokens.arjun)).body;
  assert.equal(list.total, 1); assert.equal(list.leads[0].group.name, 'qualified');
});

test('with reading switched off, chats that need the AI wait and the others are still sorted', async () => {
  process.env.AUTO_READ = 'off';
  try {
    const a = await chat(org.na, [['staff', 'Please pay here https://rzp.io/q']]), b = await chat(org.na, [['customer', 'Hi']]);
    const r = await groupLeads();
    assert.equal(r.left, 1);
    assert.equal(await groupOf(a.lead), null);
    assert.equal((await groupOf(b.lead)).name, 'cold');
  } finally { delete process.env.AUTO_READ; }
});
