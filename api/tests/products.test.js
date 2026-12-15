// The Products grid: how many chats asked about each product this month, the latest of those chats, and typed sizes.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Conversation, Extraction } from '../src/models/index.js';
import { seedOrg, startApp } from './helpers.js';

let t, o;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
before(async () => { t = await startApp(); o = await seedOrg(t); });
after(async () => { await t.close(); });

test('a product counts each chat that asked about it this month once, and lists those chats newest first', async () => {
  const p = ok(await t.api('POST', '/products', { brand_id: o.na.id, sku: 'NA-ANK-1', name: 'Ivory organza anarkali', category: 'Anarkali', sizes: ['S', 'M', 'M', ' '] }, o.admin), 201);
  assert.deepEqual(p.sizes, ['S', 'M']);
  const other = ok(await t.api('POST', '/products', { brand_id: o.na.id, sku: 'NA-LEH-1', name: 'Capella lehenga' }, o.admin), 201);
  const chat = async (phone, name) => {
    const c = ok(await t.api('POST', '/conversations', { file_name: `WhatsApp Chat with ${phone}.txt`, text: `[01/12/26, 10:02:00 AM] ${phone}: Hi, is the anarkali available?` }, o.tokens.priya), 201);
    const lead = ok(await t.api('POST', '/leads', { brand_id: o.na.id, client: { phone, name, whatsapp_consent: 'Yes' } }, o.tokens.priya), 201);
    return { conv: await Conversation.findById(c.id).lean(), lead };
  };
  const read = (x, productId, evidence, created_at = new Date()) => Extraction.create({
    tenant_id: x.conv.tenant_id, brand_id: x.conv.brand_id, lead_id: x.lead.id, conversation_id: x.conv._id, created_at,
    suggestions: [{ scope: 'new_item', field: 'product', value: { product: 'x', product_id: productId, quantity: 1 }, evidence }],
  });
  const a = await chat('+91 98100 20001', 'Riya Kapoor'), b = await chat('+91 98100 20002', 'Sana Mir');
  await read(a, p.id, 'the ivory anarkali', new Date(Date.now() - 60_000));
  await read(a, p.id, 'ivory one again');                                     // the same chat read twice: one chat
  await read(b, p.id, 'organza anarkali please');
  await read(b, other.id, 'and the lehenga');
  const lastMonth = new Date(); lastMonth.setMonth(lastMonth.getMonth() - 1, 1);
  await read(await chat('+91 98100 20003', 'Old Ask'), p.id, 'last month', lastMonth);

  const unasked = ok(await t.api('POST', '/products', { brand_id: o.na.id, sku: 'NA-SAR-1', name: 'Amber saree' }, o.admin), 201);
  const list = ok(await t.api('GET', `/products?brand=${o.na.id}`, undefined, o.tokens.priya));
  assert.deepEqual(list.map((x) => x.id).filter((x) => [p.id, other.id, unasked.id].includes(x)), [p.id, other.id, unasked.id], 'asked about first, most chats first; then A to Z');
  assert.equal(list.find((x) => x.id === p.id).asked, 2, 'two chats this month; last month does not count');
  assert.equal(list.find((x) => x.id === other.id).asked, 1);
  const chats = ok(await t.api('GET', `/products/${p.id}/chats`, undefined, o.tokens.priya));
  assert.deepEqual(chats.map((c) => c.client.name), ['Sana Mir', 'Riya Kapoor', 'Old Ask']);
  assert.equal(chats[1].evidence, 'ivory one again', 'the newest words from that chat');
  assert.equal((await t.api('GET', `/products/${p.id}/chats`, undefined, o.tokens.arjun)).status, 404, 'another team\'s brand');
});
