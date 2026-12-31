// The Overview page: reply times in working hours, reply quality, qualified leads per day, and which lead to follow up first.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setLlm } from '../src/services/llm.js';
import { rateChats } from '../src/services/chatQuality.js';
import { priority, replyVerdict } from '../src/services/overview.js';
import { needsAnswer, waits, workMinutes } from '../src/services/replies.js';
import { Conversation, Lead, Message } from '../src/models/index.js';
import { seedOrg, startApp } from './helpers.js';

const ist = (s) => new Date(`${s}:00+05:30`);
let t, org, phone = 9876502000;
before(async () => { t = await startApp(); org = await seedOrg(t); });
after(async () => { setLlm(null); await t.close(); });

async function chat(brand, lines, { group, price } = {}) {              // lines: [role, text, hours ago]
  const r = await t.api('POST', '/leads', { brand_id: brand.id, client: { phone: `+91${++phone}` }, items: [{ product: 'Kurta', quantity: 1, ...(price ? { unit_price: price } : {}) }] }, org.admin);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const lead = await Lead.findById(r.body.id).lean(), acc = (await t.api('GET', `/brands/${brand.id}/whatsapp-accounts`, undefined, org.admin)).body[0];
  const at = (h) => new Date(Date.now() - h * 3600_000), last = lines.at(-1), cust = lines.filter((l) => l[0] === 'customer').at(-1);
  if (group) await Lead.updateOne({ _id: lead._id }, { $set: { group: { name: group, by: 'ai', at: new Date(), since: new Date() } } });
  const c = await Conversation.create({ tenant_id: lead.tenant_id, whatsapp_account_id: acc.id, brand_id: brand.id, client_id: lead.client_id, content_hash: `o${phone}`, lead_links: [{ lead_id: lead._id }], status: 'linked',
    message_count: lines.length, customer_message_count: lines.filter((l) => l[0] === 'customer').length, last_msg_at: at(last[2]), last_customer_msg_at: cust ? at(cust[2]) : null, last_message: { text: last[1], role: last[0], media: null } });
  await Message.insertMany(lines.map(([role, text, h], i) => ({ tenant_id: lead.tenant_id, conversation_id: c._id, idx: i, ts: at(h), role, text, msg_hash: `${c._id}${i}` })));
  return { lead, c };
}

test('the clock runs from 9 am to 9 pm only', () => {
  assert.equal(workMinutes(ist('2026-12-10T10:00'), ist('2026-12-10T11:30')), 90);
  assert.equal(workMinutes(ist('2026-12-10T23:50'), ist('2026-12-11T09:20')), 20);
  assert.equal(workMinutes(ist('2026-12-10T20:30'), ist('2026-12-11T09:30')), 60);
  assert.equal(workMinutes(ist('2026-12-10T22:00'), ist('2026-12-10T23:00')), 0);
  assert.equal(workMinutes(ist('2026-12-10T09:00'), ist('2026-12-12T09:00')), 1440);
});

test('a closing "ok thanks", an emoji or a reaction is not waiting; a question, a photo or "??" is', () => {
  for (const text of ['Ok', 'okay thank you so much!', 'Sure, thanks', '👍🏻', '❤️', 'Thank you ma\'am', 'This message is unavailable.']) assert.equal(needsAnswer({ text }), false, text);
  for (const text of ['Any update?', '??', 'ok when will it ship', 'Need it by 14', 'XL']) assert.equal(needsAnswer({ text }), true, text);
  assert.equal(needsAnswer({ text: '', media: 'image' }), true);
  assert.equal(needsAnswer({ text: '👍', media: 'reaction' }), false);
});

test('a burst is one wait from its first message; the last one can be open', () => {
  const m = (role, text, s) => ({ role, text, ts: ist(s) });
  const w = waits([m('customer', 'Hi, price?', '2026-12-10T10:00'), m('customer', 'Hello?', '2026-12-10T10:20'), m('staff', 'Rs 100', '2026-12-10T10:30'), m('customer', 'ok', '2026-12-10T10:31'), m('customer', 'And size M?', '2026-12-10T11:00')], ist('2026-12-10T13:00'));
  assert.deepEqual(w.map((x) => [x.minutes, x.answered]), [[30, true], [120, false]]);
});

test('now and then slow is good, often slow is poor, too few says nothing', () => {
  assert.deepEqual([replyVerdict(10, 50), replyVerdict(25, 50), replyVerdict(26, 50), replyVerdict(100, 3)], ['good', 'okay', 'poor', null]);
});

test('priority: longer left, higher value and hotter all rank higher; an unanswered customer beats a silent one', () => {
  const base = { hours: 48, waiting: false, value: 2_000_000, currency: 'INR', group: 'warm' }, s = (x) => priority({ ...base, ...x }).score;
  assert.ok(s({ hours: 200 }) > s({})); assert.ok(s({ value: 8_000_000 }) > s({})); assert.ok(s({ group: 'hot' }) > s({})); assert.ok(s({ waiting: true }) > s({}));
  assert.equal(s({ hours: 9999, waiting: true, value: 9e9, group: 'hot' }), 100);
  assert.ok(s({ value: 50_000, currency: 'USD' }) > s({ value: 50_000 }), 'dollars are worth more than rupees');
});

test('follow-ups: ordered, only leads that need it, only the caller\'s brands', async () => {
  const big = await chat(org.na, [['staff', 'Hi', 80], ['customer', 'Can I pay today?', 72]], { group: 'hot', price: 9_000_000 });
  const small = await chat(org.na, [['staff', 'Hi', 80], ['customer', 'Is it available?', 72]], { group: 'hot', price: 500_000 });
  await chat(org.na, [['customer', 'Price?', 50], ['staff', 'Rs 100', 49], ['customer', 'Ok thanks', 48]], { group: 'qualified' });          // closed: nothing to do
  await chat(org.na, [['customer', 'Price?', 3], ['staff', 'Rs 100', 2]], { group: 'warm' });                                                // answered 2 h ago: too soon
  const other = await chat(org.vm, [['customer', 'Hello, more info?', 5]], { group: 'cold' });
  const r = (await t.api('GET', '/overview/follow-ups', undefined, org.tokens.priya)).body;
  assert.deepEqual(r.leads.map((x) => x.lead_no), [big.lead.lead_no, small.lead.lead_no]);
  assert.equal(r.leads[0].level, 'high');
  assert.deepEqual((await t.api('GET', '/overview/follow-ups', undefined, org.tokens.arjun)).body.leads.map((x) => x.lead_no), [other.lead.lead_no]);
  assert.equal((await t.api('GET', '/overview/follow-ups', undefined, org.admin)).body.total, 3);
});

test('reply quality is rated once per new message, and an odd answer keeps the last rating', async () => {
  let n = 0, answer = { answered: 'yes', clear: 'partly', next_step: 'no', tip: 'Ask which size they need.' };
  setLlm(async () => { n++; return JSON.stringify(answer); });
  await rateChats({ quietMs: 0 });
  assert.equal(n, 4, 'the chat with no staff reply is not sent to the AI');
  const c = await Conversation.findOne({ 'quality.score': 50 }).lean();
  assert.equal(c.quality.next_step, 0);
  await rateChats({ quietMs: 0 });
  assert.equal(n, 4);
  await Conversation.updateOne({ _id: c._id }, { $set: { 'quality.at': new Date(0) }, $inc: { message_count: 1 } });
  answer = { answered: 'maybe' };
  assert.equal((await rateChats({ quietMs: 0 })).failed, 1);
  assert.equal((await Conversation.findById(c._id).lean()).quality.score, 50);
});

test('analytics: admins only; per brand replies, quality and qualified leads', async () => {
  assert.equal((await t.api('GET', '/overview/analytics', undefined, org.tokens.priya)).status, 403);
  assert.equal((await t.api('GET', '/overview/analytics?days=5', undefined, org.admin)).status, 400);
  const r = (await t.api('GET', '/overview/analytics?days=7', undefined, org.admin)).body;
  const na = r.brands.find((b) => b.code === 'NA');
  assert.equal(r.dates.length, 7);
  assert.equal(na.replies.answered, 2);
  assert.equal(na.replies.slow, 2, 'two customers waiting for days');
  assert.equal(na.replies.rate, 50);
  assert.equal(na.replies.verdict, null, 'too few to judge');
  assert.equal(na.quality.rated, 4); assert.equal(na.new_leads, 4);
  assert.equal(na.qualified, 1); assert.equal(na.qualified_by_day.at(-1), 1);
});
