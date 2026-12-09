// Confidence scores through each layer of the chat-reading AI (services/extraction.js). No database, no model:
//   node --test tests/extraction-confidence.test.js
// Layers: the model's raw answer -> products lifted out of fields -> new product lines -> field suggestions.
// The prompt says: 0.9+ stated outright, 0.6 to 0.9 indirect or by staff, below 0.6 a weak inference.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FIELD_DEFS, TEMPLATES } from '../src/catalogue.js';
import { fillable, liftProducts, readNewItems, validateOutput } from '../src/services/extraction.js';
import { pipelineOf } from '../src/services/pipeline.js';

const rules = TEMPLATES.find((t) => t.key === 'womenswear').rules.filter((r) => r.record_type === 'lead');
const rb = {
  brand: { name: 'Noor Atelier' }, pipeline: pipelineOf(null), defs: new Map(FIELD_DEFS.map((d) => [d.key, d])),
  rules: { lead: rules, order: [] }, visible: { lead: new Set(rules.map((r) => r.field)), order: new Set() },
};
const msg = new Map([[1, 'm1'], [2, 'm2']]);
const ctx = { rb, fill: fillable(rb), client: { name: 'Riya', whatsapp_consent: 'Unknown' }, products: new Map(), msg,
  lead: { stage: 'New', fields: {}, items: [{ _id: 'i1', product: 'Bridal lehenga', quantity: 1, fields: {} }] } };
const suggest = (suggestions) => validateOutput({ suggestions }, ctx).suggestions;
const conf = (value) => suggest([{ field: 'country', value: 'India', confidence: value }])[0].confidence;
const newItemConf = (value) => readNewItems({ new_items: [{ product: 'Dupatta', confidence: value }] }, { products: new Map(), msg }).items[0].confidence;

describe('CONF layer 1: the raw score is cleaned', () => {
  test('[CONF-01] a score between 0 and 1 is kept as it is', () => {
    for (const c of [0, 0.35, 0.6, 0.9, 1]) assert.equal(conf(c), c);
  });
  test('[CONF-02] a score outside 0-1 is clamped', () => {
    assert.equal(conf(1.5), 1);
    assert.equal(conf(95), 1);
    assert.equal(conf(-0.2), 0);
  });
  test('[CONF-03] a number written as text is read; missing or junk becomes null, never a made-up score', () => {
    assert.equal(conf('0.7'), 0.7);
    for (const c of [undefined, null, '', 'high', NaN]) assert.equal(conf(c), null, String(c));
  });
});

describe('CONF layer 2: products the model listed as fields', () => {
  test('[CONF-04] the score of a "product" entry follows it into the new item', () => {
    const out = liftProducts({ suggestions: [{ field: 'product', value: 'Bridal lehenga', message: 1, confidence: 0.9 }] });
    assert.equal(out.new_items[0].confidence, 0.9);
    assert.equal(readNewItems(out, { products: new Map(), msg }).items[0].confidence, 0.9);
  });
});

describe('CONF layer 3: new product lines', () => {
  test('[CONF-05] a new item carries its own cleaned score', () => {
    assert.equal(newItemConf(0.8), 0.8);
    assert.equal(newItemConf(5), 1);
    assert.equal(newItemConf('abc'), null);
    assert.equal(newItemConf(undefined), null);
  });
  test('[CONF-06] a product proposed for an existing lead keeps its score on the suggestion', () => {
    const { items } = readNewItems({ new_items: [{ product: 'Dupatta', confidence: 0.55 }] }, { products: new Map(), msg });
    const s = validateOutput({ suggestions: [] }, { ...ctx, addItems: items }).suggestions[0];
    assert.deepEqual([s.scope, s.confidence], ['new_item', 0.55]);
  });
});

describe('CONF layer 4: field suggestions', () => {
  test('[CONF-07] when the model repeats a field, the more confident answer wins, in either order', () => {
    const low = { field: 'priority', value: 'Low', confidence: 0.4 }, high = { field: 'priority', value: 'High', confidence: 0.9 };
    assert.equal(suggest([low, high])[0].value, 'High');
    assert.equal(suggest([high, low])[0].value, 'High');
  });
  test('[CONF-08] a tie keeps the first answer; an answer with a score beats one without', () => {
    assert.equal(suggest([{ field: 'priority', value: 'High', confidence: 0.7 }, { field: 'priority', value: 'Low', confidence: 0.7 }])[0].value, 'High');
    assert.equal(suggest([{ field: 'priority', value: 'Low' }, { field: 'priority', value: 'High', confidence: 0.3 }])[0].value, 'High');
  });
  test('[CONF-09] the score is only information: a very weak guess is still proposed, with its score, for a person to judge', () => {
    const s = suggest([{ field: 'city', value: 'Pune', confidence: 0.05 }]);
    assert.deepEqual(s.map((x) => [x.field, x.confidence]), [['city', 0.05]]);
  });
  test('[CONF-10] a high score does not excuse a bad value: it is refused with a reason, not proposed', () => {
    const r = validateOutput({ suggestions: [{ field: 'email', value: 'not-an-email', confidence: 0.99 }] }, ctx);
    assert.deepEqual([r.suggestions.length, r.exceptions[0].code], [0, 'invalid_value']);
  });
  test('[CONF-11] each field keeps its own score when several arrive together', () => {
    const s = suggest([{ field: 'country', value: 'India', confidence: 0.95 }, { field: 'city', value: 'Pune', confidence: 0.6 }, { field: 'notes', value: 'rush order' }]);
    assert.deepEqual(Object.fromEntries(s.map((x) => [x.field, x.confidence])), { country: 0.95, city: 0.6, notes: null });
  });
});
