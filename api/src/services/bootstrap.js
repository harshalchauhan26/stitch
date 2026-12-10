// First run: one tenant, one admin, and the field catalogue + brand templates from the spec.
// Safe to run on every start: it only adds what is missing and never overwrites edits made in Settings.
import { FIELD_DEFS, NEW_LEAD_FIELDS, NEW_MEASUREMENTS, TEMPLATES } from '../catalogue.js';
import { hashPassword, initialsOf } from '../lib/auth.js';
import { Brand, BrandTemplate, FieldDef, RequiredRule, Tenant, User } from '../models/index.js';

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
  // word fixes of 10 Dec 2026 for tenants seeded earlier: "chest" is the chest field's word only; dress length is kurta/dress
  // length, a gown is dress/gown length. Pulls are always right; ponytail: re-adds a word an admin removed by hand, add a
  // one-time marker if that ever matters. Shared-field hints are not tenant-editable, so they follow the catalogue.
  const def = (k) => FIELD_DEFS.find((d) => d.key === k);
  await FieldDef.bulkWrite([
    { updateOne: { filter: { tenant_id: tenantId, key: 'bust', brand_id: null }, update: { $pull: { aliases: 'chest' } } } },
    { updateOne: { filter: { tenant_id: tenantId, key: 'dress_length', brand_id: null }, update: { $pull: { aliases: 'dress length' } } } },
    { updateOne: { filter: { tenant_id: tenantId, key: 'dress_length', brand_id: null }, update: { $addToSet: { aliases: 'maxi length' }, $set: { hint: def('dress_length').hint } } } },
    { updateOne: { filter: { tenant_id: tenantId, key: 'kurta_length', brand_id: null }, update: { $addToSet: { aliases: { $each: ['kaftan length', 'dress length'] } }, $set: { hint: def('kurta_length').hint } } } },
  ]);
  await BrandTemplate.bulkWrite(TEMPLATES.map((t) => ({
    updateOne: { filter: { tenant_id: tenantId, key: t.key }, update: { $setOnInsert: { ...t, tenant_id: tenantId } }, upsert: true },
  })));
}

/**
 * A field added to the catalogue after brands exist is offered to them as optional, once (when its definition is first
 * inserted), so an admin who later removes it is not overruled. Measurements go to the stage that holds the brand's bust /
 * waist / chest rule (brands without measurements are skipped); order_number to the stage of the quote.
 */
async function addFieldsToBrands(tenantId, keys) {
  const brands = await Brand.find({ tenant_id: tenantId }).select('_id').lean();
  for (const b of brands) {
    const rules = await RequiredRule.find({ tenant_id: tenantId, brand_id: b._id, record_type: 'lead' }).select('field stage').lean();
    const stageOf = (...fields) => rules.find((r) => fields.includes(r.field))?.stage;
    const ops = keys.map((key) => {
      const stage = NEW_MEASUREMENTS.includes(key) ? stageOf('bust', 'waist', 'chest') : NEW_LEAD_FIELDS[key] ? stageOf(NEW_LEAD_FIELDS[key], 'event_date') : key === 'order_number' ? stageOf('quote_amount') : null;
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
