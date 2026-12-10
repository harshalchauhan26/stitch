// First run: one tenant, one admin, and the field catalogue + brand templates from the spec.
// Safe to run on every start: it only adds what is missing and never overwrites edits made in Settings.
import { FIELD_DEFS, NEW_LEAD_FIELDS, NEW_MEASUREMENTS, TEMPLATES } from '../catalogue.js';
import { hashPassword, initialsOf } from '../lib/auth.js';
import { Brand, BrandTemplate, Extraction, FieldDef, Lead, RequiredRule, Tenant, User } from '../models/index.js';

export async function seedCatalogue(tenantId) {
  const res = await FieldDef.bulkWrite(FIELD_DEFS.map((d) => ({
    updateOne: { filter: { tenant_id: tenantId, key: d.key }, update: { $setOnInsert: { ...d, tenant_id: tenantId } }, upsert: true },
  })));
  const added = Object.keys(res.upsertedIds ?? {}).map((i) => FIELD_DEFS[i].key);
  if (added.length) await addFieldsToBrands(tenantId, added);
  // the words-customers-use table, for fields created before it existed; once set it is the tenant's to edit
  const words = FIELD_DEFS.filter((d) => d.aliases || d.value_aliases || d.overflow_to);
  await FieldDef.bulkWrite(words.map((d) => ({
    updateOne: { filter: { tenant_id: tenantId, key: d.key, aliases: { $exists: false }, value_aliases: { $exists: false } }, update: { $set: { aliases: d.aliases ?? [], ...(d.value_aliases ? { value_aliases: d.value_aliases } : {}), ...(d.overflow_to ? { overflow_to: d.overflow_to } : {}) } } },
  })));
  // word fixes of 10 Dec 2026 for tenants seeded earlier: dress length is kurta/dress length, a gown is dress/gown length;
  // occasions gain Mehendi and Haldi. ponytail: re-adds a word an admin removed by hand, add a one-time marker if that ever
  // matters. Shared-field hints are not tenant-editable, so they follow the catalogue.
  const def = (k) => FIELD_DEFS.find((d) => d.key === k);
  await FieldDef.bulkWrite([
    { updateOne: { filter: { tenant_id: tenantId, key: 'occasion_type', brand_id: null, options: { $ne: 'Mehendi' } }, update: { $push: { options: { $each: ['Mehendi', 'Haldi'], $position: 3 } } } } },
    { updateOne: { filter: { tenant_id: tenantId, key: 'dress_length', brand_id: null }, update: { $pull: { aliases: 'dress length' } } } },
    { updateOne: { filter: { tenant_id: tenantId, key: 'dress_length', brand_id: null }, update: { $addToSet: { aliases: 'maxi length' }, $set: { hint: def('dress_length').hint } } } },
    { updateOne: { filter: { tenant_id: tenantId, key: 'kurta_length', brand_id: null }, update: { $addToSet: { aliases: { $each: ['kaftan length', 'dress length'] } }, $set: { hint: def('kurta_length').hint } } } },
  ]);
  await BrandTemplate.bulkWrite(TEMPLATES.map((t) => ({
    updateOne: { filter: { tenant_id: tenantId, key: t.key }, update: { $setOnInsert: { ...t, tenant_id: tenantId } }, upsert: true },
  })));
  await mergeChestIntoBust(tenantId);
}

/**
 * Chest and bust are one measurement: bust ("Bust / chest") with chest as its word. Once per tenant (when its chest field is
 * still on): the chest field is switched off; chest rules (brands and templates) become bust rules (dropped where a brand has
 * one); a chest value on a lead product moves to bust when bust is empty (dropped when the same); a pending chest suggestion
 * becomes a bust one. Two different values: bust is kept and the chest value waits in the lead's queue as a conflict (never
 * overwritten). Orders are left alone (their measurements are versioned records). -> { moved, conflicts }
 */
export async function mergeChestIntoBust(tenantId) {
  if (!(await FieldDef.updateMany({ tenant_id: tenantId, key: 'chest', active: true }, { $set: { active: false } })).modifiedCount) return { moved: 0, conflicts: 0 };
  await FieldDef.updateOne({ tenant_id: tenantId, key: 'bust', brand_id: null }, { $addToSet: { aliases: 'chest' } });
  await FieldDef.updateOne({ tenant_id: tenantId, key: 'bust', brand_id: null, label: 'Bust' }, { $set: { label: 'Bust / chest' } });
  await BrandTemplate.updateMany({ tenant_id: tenantId, 'rules.field': 'chest' }, { $set: { 'rules.$[r].field': 'bust' } }, { arrayFilters: [{ 'r.field': 'chest' }] });
  for (const r of await RequiredRule.find({ tenant_id: tenantId, field: 'chest' }).lean()) {
    const bust = await RequiredRule.exists({ tenant_id: tenantId, brand_id: r.brand_id, record_type: r.record_type, field: 'bust' });
    await (bust ? RequiredRule.deleteOne({ _id: r._id }) : RequiredRule.updateOne({ _id: r._id }, { $set: { field: 'bust' } }));
  }
  let moved = 0, conflicts = 0, kept = 0;
  const empty = (v) => v == null || String(v).trim() === '';
  for (const lead of await Lead.find({ tenant_id: tenantId, 'items.fields.chest': { $exists: true } }).select('items').lean()) {
    const run = await Extraction.findOne({ tenant_id: tenantId, lead_id: lead._id }).sort({ created_at: -1 }).select('_id').lean();   // the lead's queue lives on its reads
    const queue = [];
    for (const it of lead.items) {
      const f = it.fields ?? {};
      if (!('chest' in f)) continue;
      if (!empty(f.bust) && !empty(f.chest) && Number(f.bust) !== Number(f.chest)) {
        if (!run) { kept++; continue; }                                    // never read: no queue to put it in, both stay
        queue.push({ code: 'conflict', scope: 'item', field: 'bust', label: 'Bust / chest', type: 'number', item_id: it._id, value: f.chest, status: 'open',
          reason: `Chest and bust were two fields; this product had chest ${f.chest} and bust ${f.bust}. Bust is kept: apply ${f.chest} if that is right` });
        conflicts++;
      } else if (empty(f.bust) && !empty(f.chest)) { f.bust = f.chest; moved++; }
      delete f.chest;
    }
    if (queue.length) await Extraction.updateOne({ _id: run._id }, { $push: { exceptions: { $each: queue } } });
    await Lead.updateOne({ _id: lead._id }, { $set: { items: lead.items }, $inc: { version: 1 } });
  }
  await Extraction.updateMany({ tenant_id: tenantId, 'suggestions.field': 'chest' }, { $set: { 'suggestions.$[s].field': 'bust', 'suggestions.$[s].label': 'Bust / chest' } }, { arrayFilters: [{ 's.field': 'chest', 's.status': 'pending' }] });
  console.log(`chest -> bust: ${moved} values moved, ${conflicts} different values queued on their leads, ${kept} kept (lead never read)`);
  return { moved, conflicts };
}

/**
 * A field added to the catalogue after brands exist is offered to them as optional, once (when its definition is first
 * inserted), so an admin who later removes it is not overruled. Measurements go to the stage that holds the brand's bust /
 * waist rule (brands without measurements are skipped); order_number to the stage of the quote.
 */
async function addFieldsToBrands(tenantId, keys) {
  const brands = await Brand.find({ tenant_id: tenantId }).select('_id').lean();
  for (const b of brands) {
    const rules = await RequiredRule.find({ tenant_id: tenantId, brand_id: b._id, record_type: 'lead' }).select('field stage').lean();
    const stageOf = (...fields) => rules.find((r) => fields.includes(r.field))?.stage;
    const ops = keys.map((key) => {
      const stage = NEW_MEASUREMENTS.includes(key) ? stageOf('bust', 'waist') : NEW_LEAD_FIELDS[key] ? stageOf(NEW_LEAD_FIELDS[key], 'event_date') : key === 'order_number' ? stageOf('quote_amount') : null;
      return stage && !rules.some((r) => r.field === key)
        ? { updateOne: { filter: { tenant_id: tenantId, brand_id: b._id, record_type: 'lead', stage, field: key }, update: { $setOnInsert: { level: 'optional' } }, upsert: true } }
        : null;
    }).filter(Boolean);
    if (ops.length) await RequiredRule.bulkWrite(ops);
  }
}

/** Returns { tenant, admin, created } */
export async function bootstrap({ tenant: t, email, password }) {
  let tenant = await Tenant.findOne({ slug: t.slug });
  let admin = null, created = false;
  if (!tenant) {
    tenant = await Tenant.create(t);
    admin = await User.create({
      tenant_id: tenant._id, name: 'Admin', initials: initialsOf('Admin'), email, password_hash: hashPassword(password), role: 'admin',
    });
    created = true;
  }
  await seedCatalogue(tenant._id);
  return { tenant, admin, created };
}
