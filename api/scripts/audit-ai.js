// Audit of the AI layer, READ-ONLY (it never writes to the database).
//
//   AUDIT_MONGODB_URI="<read-only uri>" node scripts/audit-ai.js [--per-brand 10] [--brand CODE] [--out report.json]
//       checks what the AI layer already saved: for N customers (chats) per brand, every suggestion that was accepted is compared
//       with the message it quotes. No AI key needed, nothing is spent.
//   ... --rerun   also reads each of those chats again with the model (needs GEMINI_API_KEY or GROQ_API_KEY in the environment)
//       and checks the fresh answer the same way, without saving anything.
//
// A suggestion is VERIFIED when (1) the quote it gives really appears in the chat, and (2) for an amount, a number in that quote
// equals the amount. Everything else is listed as SUSPECT with the reason. Scores: verified rate = verified / checked;
// model confidence = the average confidence the model itself reported; products from links = chats whose first product link named the product.
import { writeFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { verify } from '../src/lib/auditVerify.js';
import { firstLink } from '../src/lib/productMatch.js';
import { norm } from '../src/lib/auditVerify.js';
import { Brand, Conversation, Extraction, Lead, Message, Product, Client } from '../src/models/index.js';
import { buildPrompt, fillable, liftProducts, parseJson, readNewItems, validateOutput } from '../src/services/extraction.js';
import { complete } from '../src/services/llm.js';
import { loadBrandRules } from '../src/services/rules.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };
const perBrand = Number(arg('per-brand', 10)), only = arg('brand', null), rerun = process.argv.includes('--rerun'), gapMs = Number(arg('gap-ms', 7000));
const uri = process.env.AUDIT_MONGODB_URI;
if (!uri) { console.error('Set AUDIT_MONGODB_URI to a READ-ONLY connection string.'); process.exit(1); }
await mongoose.connect(uri, { autoIndex: false, serverSelectionTimeoutMS: 8000 });

const report = { at: new Date().toISOString(), mode: rerun ? 'stored + rerun' : 'stored', brands: [] };
const brands = await Brand.find({ status: 'active', ...(only ? { code: only.toUpperCase() } : {}) }).lean();
for (const brand of brands) {
  const convs = await Conversation.find({ brand_id: brand._id, customer_message_count: { $gt: 0 } }).sort({ last_msg_at: -1 }).limit(perBrand).lean();
  const b = { code: brand.code, name: brand.name, chats: [], checked: 0, verified: 0, confSum: 0, confN: 0, withLink: 0, linkNamed: 0 };
  for (const conv of convs) {
    const msgs = await Message.find({ conversation_id: conv._id }).sort({ idx: 1 }).lean();
    const link = firstLink(msgs);
    const row = { customer: conv.client_id, messages: msgs.length, link: link?.name ?? null, accepted: [], suspect: [], fresh: null };
    // 1. what the AI layer already saved: the newest run per lead for this chat, accepted suggestions only
    const runs = await Extraction.find({ conversation_id: conv._id }).sort({ created_at: -1 }).limit(5).lean();
    const items = new Map();
    for (const r of runs) for (const s of r.suggestions ?? []) if (s.status === 'accepted' && s.scope !== 'new_item' && !items.has(`${s.field}|${s.item_id}`)) items.set(`${s.field}|${s.item_id}`, s);
    for (const s of items.values()) {
      const v = verify(s, msgs); b.checked++; if (s.confidence != null) { b.confSum += s.confidence; b.confN++; }
      const line = { field: s.field, value: s.value, confidence: s.confidence, quote: s.evidence };
      if (v.ok) { b.verified++; row.accepted.push(line); } else row.suspect.push({ ...line, why: v.why });
    }
    const lead = (await Lead.find({ client_id: conv.client_id, brand_id: brand._id }).sort({ updated_at: -1 }).limit(1).lean())[0];
    if (link) { b.withLink++; if ((lead?.items ?? []).some((i) => !i.removed_at && norm(i.product).includes(norm(link.name).split(' ')[0]))) b.linkNamed++; }
    // 2. optional: ask the model again and check the fresh answer (nothing is saved)
    if (rerun) {
      try {
        const rb = await loadBrandRules(conv.tenant_id, brand._id), fill = fillable(rb);
        const client = await Client.findById(conv.client_id).lean();
        const products = await Product.find({ tenant_id: conv.tenant_id, brand_id: brand._id, active: true }).select('sku name base_price handle').limit(3000).lean();
        const empty = { items: [], fields: {} };
        const prompt = buildPrompt({ rb, fill, client, lead: empty, products: products.slice(0, 30), messages: msgs, today: new Date().toISOString().slice(0, 10) });
        const out = liftProducts(parseJson((await complete(prompt)).text));
        const ni = readNewItems(out, { products: new Map(products.map((p) => [p.sku, p])), msg: new Map(msgs.map((m) => [m.idx, m._id])) });
        const virtual = { items: ni.items.map((i, n) => ({ _id: new mongoose.Types.ObjectId(), product: i.product, quantity: i.quantity, fields: {} })), fields: {}, stage: rb.pipeline.open[0] };
        const v = validateOutput(out, { rb, fill, client, lead: virtual, products: new Map(), msg: new Map(msgs.map((m) => [m.idx, m._id])), addItems: null });
        row.fresh = { products: ni.items.map((i) => i.product), kept: v.suggestions.length, refused: v.exceptions.map((e) => `${e.field}: ${e.code}`), checks: v.suggestions.map((s) => ({ field: s.field, confidence: s.confidence, ...verify(s, msgs) })) };
        for (const c of row.fresh.checks) { b.checked++; if (c.ok) b.verified++; if (c.confidence != null) { b.confSum += c.confidence; b.confN++; } }
      } catch (e) { row.fresh = { error: String(e.message).slice(0, 200) }; }
      await new Promise((ok) => setTimeout(ok, gapMs));
    }
    b.chats.push(row);
  }
  b.verified_rate = b.checked ? +(b.verified / b.checked).toFixed(3) : null;
  b.model_confidence = b.confN ? +(b.confSum / b.confN).toFixed(3) : null;
  report.brands.push(b);
  console.log(`\n${brand.code}  ${brand.name}: ${b.chats.length} chats, ${b.checked} values checked, verified ${b.verified_rate ?? '-'}, model confidence ${b.model_confidence ?? '-'}, product named from link ${b.linkNamed}/${b.withLink}`);
  for (const c of b.chats) for (const s of c.suspect) console.log(`   SUSPECT ${s.field} = ${JSON.stringify(s.value)} (conf ${s.confidence ?? '-'}): ${s.why}  | quote: ${String(s.quote).slice(0, 80)}`);
}
const all = report.brands.reduce((a, b) => ({ c: a.c + b.checked, v: a.v + b.verified }), { c: 0, v: 0 });
report.overall = { checked: all.c, verified: all.v, verified_rate: all.c ? +(all.v / all.c).toFixed(3) : null };
console.log(`\nOVERALL: ${all.v} of ${all.c} values verified against the chat (${report.overall.verified_rate ?? '-'})`);
if (arg('out')) { writeFileSync(arg('out'), JSON.stringify(report, null, 1)); console.log(`full report: ${arg('out')}`); }
await mongoose.disconnect();
