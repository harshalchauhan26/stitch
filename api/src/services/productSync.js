// Copies a brand's active Shopify products into the product catalogue. Idempotent. One product per Shopify product:
// SKU = first variant SKU (else handle), price = lowest variant price. Products gone from Shopify are deactivated, never
// deleted (old leads point to them). A hand-typed product with the same SKU is adopted instead of duplicated.
import { notFound } from '../lib/errors.js';
import { nameFromHandle } from '../lib/productMatch.js';
import { AuditLog, Brand, Lead, Product, User } from '../models/index.js';
import { alertAdmins, resolveAlerts } from './alerts.js';
import { actorFor, loadScope, requireBrand } from './scope.js';
import { listActiveProducts, loopBrand } from './shopify.js';

// "1800.00" -> 180000 paise; anything else -> null
const toPaise = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};

/** -> { created, updated, unchanged, deactivated, exceptions: [{ code, shopify_id, title, sku, reason }] } */
export async function syncProducts(scope, brandId) {
  requireBrand(scope, brandId);
  const brand = await Brand.findOne({ _id: brandId, tenant_id: scope.tenantId }).lean();
  if (!brand) throw notFound('Brand');

  const fetched = await listActiveProducts(brand);
  const mine = await Product.find({ tenant_id: scope.tenantId, brand_id: brand._id });
  const byShopifyId = new Map(mine.filter((p) => p.shopify_product_id).map((p) => [p.shopify_product_id, p]));
  const bySku = new Map(mine.map((p) => [p.sku, p]));
  const seen = new Set();                    // every Shopify id returned, even unusable ones: they still exist in Shopify
  const usedSkus = new Set();                // two Shopify products must not claim the same SKU
  const r = { created: 0, updated: 0, unchanged: 0, deactivated: 0, linked: 0, exceptions: [] };
  const skip = (p, code, reason, sku = null) => r.exceptions.push({ code, shopify_id: p.id, title: p.title ?? null, sku, reason });

  // oldest first, so when two products share a SKU the original keeps it, run after run
  for (const p of [...fetched].sort((a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true }))) {
    seen.add(String(p.id));
    const title = String(p.title ?? '').trim();
    if (!title) { skip(p, 'no_title', 'The product has no title'); continue; }
    const variants = Array.isArray(p.variants) ? p.variants : [];
    let sku = String(variants.find((v) => String(v.sku ?? '').trim())?.sku ?? p.handle ?? '').trim().toUpperCase();
    if (!sku) { skip(p, 'no_sku', 'No variant has a SKU and the product has no handle to use instead'); continue; }
    const prices = variants.map((v) => toPaise(v.price)).filter((x) => x !== null);
    if (!prices.length) { skip(p, 'bad_price', 'No variant has a readable price', sku); continue; }
    if (usedSkus.has(sku) && p.handle) sku = String(p.handle).trim().toUpperCase();   // a second product with that SKU (e.g. a ready-to-ship copy): its handle is unique in the store
    if (usedSkus.has(sku)) { skip(p, 'duplicate_sku', `SKU ${sku} is already used by another Shopify product in this sync`, sku); continue; }

    let doc = byShopifyId.get(String(p.id)) ?? null;
    const holder = bySku.get(sku);
    if (holder && holder !== doc) {
      if (!doc && !holder.shopify_product_id) doc = holder;                      // adopt the hand-typed product
      else { skip(p, 'duplicate_sku', `SKU ${sku} already belongs to another product (${holder.name})`, sku); continue; }
    }
    usedSkus.add(sku);

    const fields = {
      sku, name: title, category: p.category ?? null, base_price: Math.min(...prices), currency: p.currency || brand.defaults?.currency || 'INR',
      images: p.images?.length ? p.images : p.image ? [p.image] : [], sizes: p.sizes ?? [], handle: p.handle ? String(p.handle).toLowerCase() : null, url: p.url ?? null, shopify_product_id: String(p.id), active: true,
    };
    if (!doc) {
      await Product.create({ tenant_id: scope.tenantId, brand_id: brand._id, lead_time_days: brand.defaults?.production_days ?? null, ...fields });
      r.created++;
      continue;
    }
    const changed = Object.keys(fields).filter((k) => JSON.stringify(doc[k] ?? null) !== JSON.stringify(fields[k] ?? null));
    if (!changed.length) { r.unchanged++; continue; }
    doc.set(fields);
    await doc.save();
    r.updated++;
  }

  // hand-typed products have no Shopify id and are left alone
  for (const doc of mine) {
    if (doc.shopify_product_id && doc.active && !seen.has(doc.shopify_product_id)) { doc.active = false; await doc.save(); r.deactivated++; }
  }

  // A lead's product named from a chat's product link before the catalogue had it ("Womens Ivory Anarkali Rbd1014wck 60"):
  // point it at that product now. Only an empty product link is filled; the name, price and the rest of the lead stay as they are.
  const LINKED = /\s*\((?:from\s+)?link\)\s*$/i;
  const byLinkName = new Map((await Product.find({ tenant_id: scope.tenantId, brand_id: brand._id, active: true, handle: { $ne: null } }).select('handle').lean())
    .map((p) => [nameFromHandle(p.handle).toLowerCase(), p._id]));
  if (byLinkName.size) {
    for (const l of await Lead.find({ tenant_id: scope.tenantId, brand_id: brand._id, items: { $elemMatch: { product_id: null, removed_at: null } } }).select('items').lean()) {
      for (const it of l.items) {
        const pid = !it.product_id && !it.removed_at && byLinkName.get(String(it.product).replace(LINKED, '').trim().toLowerCase());
        if (pid) r.linked += (await Lead.updateOne({ _id: l._id, items: { $elemMatch: { _id: it._id, product_id: null } } }, { $set: { 'items.$.product_id': pid } })).modifiedCount;
      }
    }
  }

  await AuditLog.create({
    tenant_id: scope.tenantId, actor: actorFor(scope, brand._id), action: 'products.synced', target_type: 'brand', target_id: brand._id,
    data: { created: r.created, updated: r.updated, unchanged: r.unchanged, deactivated: r.deactivated, linked: r.linked, exceptions: r.exceptions.length },
  });
  return r;
}

const everyMs = () => (Number(process.env.SHOPIFY_SYNC_EVERY_HOURS) || 24) * 3_600_000;

/**
 * Syncs every brand with its own store keys (SHOPIFY_<CODE>_DOMAIN and _TOKEN) or a Loop brand (Products page, or LOOP_<CODE>),
 * as the tenant's first admin. A brand synced in the last SHOPIFY_SYNC_EVERY_HOURS (default 24) is skipped, so a restart
 * does not fetch again. A failure alerts the admins and moves on to the next brand.
 */
export async function syncAllBrands() {
  const out = { brands: 0, created: 0, updated: 0, failed: 0 };
  for (const brand of await Brand.find({ status: 'active' }).select('_id code name tenant_id loop_brand').lean()) {
    const code = String(brand.code).toUpperCase().replace(/[^A-Z0-9]/g, '_');
    if ((!process.env[`SHOPIFY_${code}_DOMAIN`] || !process.env[`SHOPIFY_${code}_TOKEN`]) && !loopBrand(brand)) continue;
    if (await AuditLog.exists({ action: 'products.synced', target_id: brand._id, at: { $gte: new Date(Date.now() - everyMs()) } })) continue;
    try {
      const admin = await User.findOne({ tenant_id: brand.tenant_id, role: 'admin', active: true }).sort({ created_at: 1 });
      if (!admin) continue;
      const r = await syncProducts(await loadScope(admin), brand._id);
      out.brands++; out.created += r.created; out.updated += r.updated;
      await resolveAlerts('shopify', brand.tenant_id);
    } catch (e) {
      out.failed++;
      await alertAdmins({ kind: 'shopify', tenantId: brand.tenant_id, title: `Shopify products could not be fetched for ${brand.name}`, detail: String(e?.message ?? e).slice(0, 250), link: '/products' });
    }
  }
  return out;
}

/** Checks a minute after start-up, then every hour, and syncs the brands that are due. SHOPIFY_SYNC=off stops it. */
export function startAutoProductSync() {
  if (process.env.SHOPIFY_SYNC === 'off') return;
  const run = () => syncAllBrands().then((r) => { if (r.brands || r.failed) console.log('auto product sync:', JSON.stringify(r)); }).catch((e) => console.error('auto product sync:', e?.message ?? e));
  setTimeout(run, 60_000).unref();
  setInterval(run, 3_600_000).unref();
}
