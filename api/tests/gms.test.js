// The GMS lead feed: Stitch's own key, brand / date / page options, and no customer names, phones or emails.
// Needs the local replica set (npm run mongo:dev), like the other API tests.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Conversation, Lead, LeadEvent, Message } from '../src/models/index.js';
import { seedOrg, startApp } from './helpers.js';

let t, o;
const KEY = 'gms-test-key-123';
const feed = async (qs = '', key = KEY) => {
  const r = await fetch(`${t.url}/v1/gms/leads${qs}`, { headers: key ? { 'x-api-key': key } : {} });
  return { status: r.status, body: await r.json() };
};
const ok = (r, status = 201) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

before(async () => { t = await startApp(); o = await seedOrg(t); });
after(async () => { delete process.env.GMS_API_KEY; await t.close(); });

test('the GMS feed: key, brands, dates, pages, and no customer contact details', async () => {
  assert.equal((await feed()).status, 503, 'no GMS_API_KEY: the feed is off');
  process.env.GMS_API_KEY = KEY;
  assert.equal((await feed('', null)).status, 401, 'no key');
  assert.equal((await feed('', 'wrong')).status, 401, 'wrong key');

  const mk = (brand, phone, name, fields = {}) => t.api('POST', '/leads', { brand_id: brand, client: { phone, name, email: `${name.split(' ')[0].toLowerCase()}@mail.test` }, fields }, o.admin);
  const a = ok(await mk(o.na.id, '+91 98100 50001', 'Asha Verma', { country: 'India', lead_source: 'Instagram', notes: 'Call her on +91 98100 50001 or asha@mail.test', next_followup_date: '2026-12-20' }));
  const b = ok(await mk(o.na.id, '+91 98100 50002', 'Bina Rao'));
  const c = ok(await mk(o.vm.id, '+1 415 555 0103', 'Chetan Shah'));
  // the team sent b a Razorpay link in the chat
  const lb = await Lead.findById(b.id).lean();
  const conv = await Conversation.create({ tenant_id: lb.tenant_id, whatsapp_account_id: lb._id, brand_id: lb.brand_id, client_id: lb.client_id, content_hash: 'h1', lead_links: [{ lead_id: lb._id }] });
  await Message.create({ tenant_id: lb.tenant_id, conversation_id: conv._id, idx: 1, ts: new Date(), role: 'staff', text: 'Here is your link https://rzp.io/rzp/AbC123 to pay the advance', msg_hash: 'm1' });
  await Lead.updateOne({ _id: a.id }, { $set: { stage_type: 'won', stage: 'Won', 'fields.payment_link_sent': 'Yes' } });
  await LeadEvent.create({ tenant_id: (await Lead.findById(a.id)).tenant_id, lead_id: a.id, type: 'lead.won', actor: { name: 'Meera Pod' } });

  const all = ok(await feed(), 200);
  assert.equal(all.total, 3);
  const row = all.leads.find((l) => l.lead_id === a.lead_no);
  assert.deepEqual({ ...row, last_updated: undefined }, {
    lead_id: a.lead_no, brand: { code: 'NA', name: 'Noor Atelier' }, lead_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()),
    country: 'India', lead_source: 'Instagram', stage: 'Won', stage_type: 'won', payment_link_sent: true, follow_up_date: '2026-12-20',
    owner: row.owner, converted_by: 'Meera Pod', lost_reason: null, notes: 'Call her on [hidden] or [hidden]', customer_type: null, last_updated: undefined, guessed: [],
  });
  const rb = all.leads.find((l) => l.lead_id === b.lead_no), rc = all.leads.find((l) => l.lead_id === c.lead_no);
  assert.deepEqual([rb.country, rb.lead_source, rb.payment_link_sent, rb.guessed], ['India', 'Website', true, ['country', 'lead_source']], 'not set on the lead: country from the phone, lead source Website, payment link from the chat');
  assert.deepEqual([rc.country, rc.payment_link_sent], ['United States', false]);
  assert.ok(row.owner && row.last_updated);
  const text = JSON.stringify(all);
  for (const secret of ['Asha', 'Bina', 'Chetan', '98100', '415 555', '4155550103', '@mail.test', 'rzp.io']) assert.ok(!text.includes(secret), `${secret} must not be sent`);

  assert.deepEqual(ok(await feed('?brand=vm'), 200).leads.map((l) => l.lead_id), [c.lead_no], 'one brand, code in any case');
  assert.equal(ok(await feed('?brand=NA,VM'), 200).total, 3, 'several brands');
  assert.equal((await feed('?brand=XX')).status, 400, 'unknown brand code');

  const today = row.lead_date;
  assert.equal(ok(await feed(`?from=${today}&to=${today}`), 200).total, 3);
  assert.equal(ok(await feed('?to=2020-01-01'), 200).total, 0, 'lead date range');
  assert.equal((await feed('?from=12-01-2026')).status, 400);

  const p1 = ok(await feed('?limit=2'), 200), p2 = ok(await feed('?limit=2&page=2'), 200);
  assert.deepEqual([p1.leads.length, p1.hasMore, p2.leads.length, p2.hasMore], [2, true, 1, false]);
  assert.deepEqual([...p1.leads, ...p2.leads].map((l) => l.lead_id), [a.lead_no, b.lead_no, c.lead_no], 'oldest first, nothing repeated across pages');
});
