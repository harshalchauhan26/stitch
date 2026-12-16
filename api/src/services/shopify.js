// The only place that calls Shopify. Tests swap it with setShopify(). Each brand has its own store, read from env by code:
//   SHOPIFY_<CODE>_DOMAIN (your-store.myshopify.com), SHOPIFY_<CODE>_TOKEN (Admin API token, read_products scope only),
//   SHOPIFY_API_VERSION (default 2025-01)
// Or from Loop's product feed: LOOP_API_KEY (one key), and the brand's Loop brandId picked on the Products page (or LOOP_<CODE>).
import { HttpError } from '../lib/errors.js';

let override = null;
export const setShopify = (fn) => { override = fn; };

// prices come back in the store's currencyCode
const QUERY = `query ($cursor: String) {
  shop { currencyCode }
  products(first: 100, after: $cursor, query: "status:active") {
    pageInfo { hasNextPage endCursor }
    nodes { id title handle onlineStoreUrl productType featuredImage { url } images(first: 6) { nodes { url } } variants(first: 50) { nodes { sku price selectedOptions { name value } } } }
  }
}`;
// ---------------------------------------------------------------- Loop's product feed
const LOOP = 'https://loop.growify.in/api/v1/stitch';
const SIZE = /^(x{0,3}s|m|x{0,4}l|\d?x{1,3}l|\d{1,2}|free ?size)$/i;     // variant titles are "M" or "M / Red": keep the size part

async function loop(path) {
  let res;
  try { res = await fetch(LOOP + path, { headers: { 'x-api-key': process.env.LOOP_API_KEY.trim() }, signal: AbortSignal.timeout(60_000) }); }
  catch (e) { throw new HttpError(502, `Could not reach Loop: ${e.message}`, { code: 'shopify_error' }); }
  if (res.status === 401) throw new HttpError(502, 'Loop refused the key: check LOOP_API_KEY', { code: 'shopify_error' });
  if (!res.ok) throw new HttpError(502, `Loop answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`, { code: 'shopify_error' });
  return res.json();
}

export const codeOf = (brand) => String(brand.code).toUpperCase().replace(/[^A-Z0-9]/g, '_');
/** brand -> its Loop brandId, or null when this brand does not use Loop */
export const loopBrand = (brand) => (process.env.LOOP_API_KEY?.trim() && (brand.loop_brand || process.env[`LOOP_${codeOf(brand)}`]?.trim())) || null;
/** Loop's brands, for the picker: [{ id, name }]; null without LOOP_API_KEY */
export const loopBrands = async () => (process.env.LOOP_API_KEY?.trim() ? ((await loop('/brands')).brands ?? []).map((b) => ({ id: b.brandId, name: b.name })) : null);

// Loop sends no handle (the end of a product link, which is how a chat's link finds its product). The store's public
// product list has it by product id, so it is read from there. Best effort: without it, links fall back to the name.
async function publicHandles(shop) {
  const out = new Map();
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(shop ?? '')) return out;     // only Shopify's own address, from Loop
  try {
    for (let page = 1; page <= 200; page++) {
      const r = await fetch(`https://${shop}/products.json?limit=250&page=${page}`, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) break;
      const ps = (await r.json()).products ?? [];
      for (const p of ps) if (p.handle) out.set(String(p.id), String(p.handle));
      if (ps.length < 250) break;
    }
  } catch { /* store closed or slow: keep what came back */ }
  return out;
}

async function fromLoop(loopId) {
  const out = [];
  let shop = null;
  for (let page = 1; page <= 200; page++) {                               // 500 a page: up to 100,000 products
    const j = await loop(`/products?brandId=${encodeURIComponent(loopId)}&limit=500&page=${page}`);
    shop = j.shop ?? shop;
    for (const p of j.products ?? []) {
      out.push({ id: `gid://shopify/Product/${p.productId}`, title: p.title, handle: p.handle ?? null, url: p.url ?? null, category: p.productType || null,
        image: p.imageUrl ?? null, images: p.imageUrl ? [p.imageUrl] : [], currency: j.currency || null,
        sizes: [...new Set((p.variants ?? []).flatMap((v) => String(v.title ?? '').split(' / ').map((x) => x.trim()).filter((x) => SIZE.test(x))))],
        variants: (p.variants ?? []).map((v) => ({ sku: v.sku, price: v.price })) });
    }
    if (!j.hasMore) break;
  }
  const handles = out.some((p) => !p.handle) ? await publicHandles(shop) : new Map();
  for (const p of out) {
    p.handle ??= handles.get(p.id.split('/').pop()) ?? null;
    if (p.handle && !p.url && shop) p.url = `https://${shop}/products/${p.handle}`;          // Shopify sends it on to the store's own address
  }
  return out;
}

const MAX_PAGES = 50;                    // 100 products a page, so up to 5,000 products per brand

/**
 * brand -> [{ id, title, handle, url, category, image, images, sizes, currency, variants: [{ sku, price }] }]
 * Throws 503 shopify_not_connected without domain/token, 502 when Shopify fails.
 */
export async function listActiveProducts(brand) {
  if (override) return override(brand);
  const code = codeOf(brand);
  const domain = (process.env[`SHOPIFY_${code}_DOMAIN`] || '').trim();
  const token = (process.env[`SHOPIFY_${code}_TOKEN`] || '').trim();
  if ((!domain || !token) && loopBrand(brand)) return fromLoop(loopBrand(brand));
  if (!domain || !token) throw new HttpError(503, `Shopify is not connected for ${brand.name} yet: pick its Loop brand on the Products page`, { code: 'shopify_not_connected' });
  // only a real store address is accepted, so a typo in .env can never send the token somewhere else
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(domain)) throw new HttpError(503, `SHOPIFY_${code}_DOMAIN must look like your-store.myshopify.com`, { code: 'shopify_not_connected' });
  const url = `https://${domain}/admin/api/${process.env.SHOPIFY_API_VERSION || '2025-01'}/graphql.json`;

  const out = [];
  let cursor = null, currency = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST', signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/json', 'x-shopify-access-token': token },
        body: JSON.stringify({ query: QUERY, variables: { cursor } }),
      });
    } catch (e) { throw new HttpError(502, `Could not reach Shopify: ${e.message}`, { code: 'shopify_error' }); }
    if (!res.ok) throw new HttpError(502, `Shopify answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`, { code: 'shopify_error' });
    const j = await res.json();
    if (j.errors?.length) throw new HttpError(502, `Shopify refused the request: ${JSON.stringify(j.errors).slice(0, 300)}`, { code: 'shopify_error' });
    currency = j.data?.shop?.currencyCode ?? currency;
    for (const n of j.data?.products?.nodes ?? []) {
      out.push({ id: n.id, title: n.title, handle: n.handle, url: n.onlineStoreUrl ?? null, category: n.productType || null, image: n.featuredImage?.url ?? null, images: (n.images?.nodes ?? []).map((i) => i.url).filter(Boolean),
        sizes: [...new Set((n.variants?.nodes ?? []).flatMap((v) => (v.selectedOptions ?? []).filter((o) => /size/i.test(o.name)).map((o) => o.value)))], currency, variants: (n.variants?.nodes ?? []).map((v) => ({ sku: v.sku, price: v.price })) });
    }
    if (!j.data?.products?.pageInfo?.hasNextPage) break;
    cursor = j.data.products.pageInfo.endCursor;
  }
  return out;
}
