// A product link pasted in a chat picks the exact catalogue product, and the lead shows its picture and page.
// Shopify and the model are both replaced (setShopify / setLlm), so no store, token or key is needed.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { handlesIn, pickCatalogue } from '../src/lib/productMatch.js';
import { setLlm } from '../src/services/llm.js';
import { setShopify } from '../src/services/shopify.js';
import { seedOrg, startApp } from './helpers.js';

const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

describe('reading links and ranking products', () => {
  test('handles come out of links, with query strings and capitals dealt with', () => {
    assert.deepEqual([...handlesIn(['look: https://shop.com/products/Khizaan-Foils?_pos=8&_sid=a#x and /products/red-kurta, thanks', 'no link here'])].sort(), ['khizaan-foils', 'red-kurta']);
  });
  test('a linked product is first, then the ones sharing words with the chat', () => {
    const ps = [{ sku: 'A', name: 'Blue saree', handle: 'blue-saree' }, { sku: 'B', name: 'Green lehenga', handle: 'green-lehenga' }, { sku: 'C', name: 'Pink dupatta', handle: 'pink-dupatta' }];
    const { shown, linked } = pickCatalogue(ps, ['I want the pink one', 'https://x.com/products/green-lehenga'], 2);
    assert.deepEqual(shown.map((p) => p.sku), ['B', 'C']);
    assert.deepEqual(linked.map((p) => p.sku), ['B']);
  });
});

describe('end to end', () => {
  let t, o, conv, lead;
  before(async () => {
    t = await startApp(); o = await seedOrg(t);
    delete process.env.GROQ_API_KEY;
    setShopify(async () => [
      { id: 'gid://shopify/Product/1', title: 'Khizaan Foils Sphire Blue Straight Kurta Set', handle: 'khizaan-foils-sphire-blue-stright-kurta-set', url: 'https://shop.example/products/khizaan-foils-sphire-blue-stright-kurta-set', category: 'kurta', image: 'https://cdn.example/1.jpg', currency: 'INR', variants: [{ sku: 'kz-1', price: '4500' }] },
      { id: 'gid://shopify/Product/2', title: 'Other thing', handle: 'other-thing', url: null, category: null, image: null, currency: 'INR', variants: [{ sku: 'ot-1', price: '900' }] },
    ]);
    ok(await t.api('POST', `/brands/${o.na.id}/products/sync`, {}, o.admin));
    const account = (await t.api('GET', `/brands/${o.na.id}/whatsapp-accounts`, undefined, o.tokens.priya)).body[0];
    const text = '[12/10/26, 10:02:00 AM] +91 98111 22222: top & bottom of https://shop.example/products/khizaan-foils-sphire-blue-stright-kurta-set?_pos=8&_sid=a9e deliver by 10th Dec';
    conv = ok(await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: 'WhatsApp Chat with +91 98111 22222.txt', text }, o.tokens.priya), 201).id;
  });
  after(async () => { setLlm(null); setShopify(null); await t.close(); });

  test('the sync keeps the handle and page; the model sees the link marked; the item gets the right product, picture and page', async () => {
    const rows = ok(await t.api('GET', `/products?brand=${o.na.id}&active=all`, undefined, o.tokens.meera));
    assert.equal(rows.find((p) => p.sku === 'KZ-1').handle, 'khizaan-foils-sphire-blue-stright-kurta-set');
    let seen;
    setLlm(async (prompt) => { seen = prompt; return JSON.stringify({ new_items: [{ product: 'kurta set', quantity: 1, message: 1 }], suggestions: [] }); });   // the model gives no SKU
    const run = ok(await t.api('POST', `/conversations/${conv}/extract`, { create_lead: true }, o.tokens.priya), 201);
    assert.match(seen.system, /KZ-1 \| .* \| LINK SENT BY CUSTOMER/);
    lead = ok(await t.api('GET', `/leads/${run.lead.id}`, undefined, o.tokens.priya));
    assert.equal(lead.items[0].image, 'https://cdn.example/1.jpg');
    assert.equal(lead.items[0].url, 'https://shop.example/products/khizaan-foils-sphire-blue-stright-kurta-set');
    assert.equal(lead.items[0].unit_price, 450000, 'the catalogue price came with the match');
  });
});

describe('the first product link names the product even when the model and the catalogue do not', () => {
  let t, o;
  before(async () => { t = await startApp(); o = await seedOrg(t); delete process.env.GROQ_API_KEY; });
  after(async () => { setLlm(null); await t.close(); });
  const chat = async (brand, link) => {
    const account = (await t.api('GET', `/brands/${brand}/whatsapp-accounts`, undefined, o.tokens.meera)).body[0];
    return ok(await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: `WhatsApp Chat with +91 98${Math.floor(Math.random() * 1e8)}.txt`, text: `[12/10/26, 10:02:00 AM] +91 98111 2${String(Math.floor(Math.random() * 1e4)).padStart(4, '0')}: ${link} hi` }, o.tokens.meera), 201).id;
  };
  test('no catalogue, no product from the model: the item is named from the link; both brands behave the same', async () => {
    setLlm(async () => JSON.stringify({ suggestions: [], new_items: [] }));
    for (const brand of [o.na.id, o.vm.id]) {
      const run = ok(await t.api('POST', `/conversations/${await chat(brand, 'https://shop.example/products/zar-velvet-shawl-black?variant=1')}/extract`, { create_lead: true }, o.tokens.meera), 201);
      const lead = ok(await t.api('GET', `/leads/${run.lead.id}`, undefined, o.tokens.meera));
      assert.deepEqual(lead.items.map((i) => i.product), ['Zar Velvet Shawl Black']);
    }
  });
});
