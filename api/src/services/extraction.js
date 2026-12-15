// Chat -> suggestions (docs/EXTRACTION_FLOW.md). The LLM never writes to a lead: every proposed value goes through the same
// checks as a manual edit and becomes a pending suggestion; rejected values are kept as exceptions with the reason.
// Only a NEW lead (with its product lines) is written without a click, so the suggestions have a lead to attach to.
import fs from 'node:fs';
import { CLIENT_PATHS } from '../catalogue.js';
import { badRequest, conflict, HttpError, notFound } from '../lib/errors.js';
import { detectCurrency, toMinorUnits } from '../lib/amounts.js';
import { conditionHolds, isFilled, parseFieldValue, valueOf } from '../lib/fields.js';
import { firstLink, pickCatalogue } from '../lib/productMatch.js';
import { id, ids, int, localToDate, str, todayIso } from '../lib/validate.js';
import { parsePhone, phoneFromLabel } from '../lib/normalise.js';
import { looksLikePhone, parseWhatsApp } from '../lib/whatsappParser.js';
import { Brand, Client, Conversation, Extraction, Lead, Message, Product, WhatsappAccount } from '../models/index.js';
import { clientInput } from './clients.js';
import { getConversation, linkLead } from './conversations.js';
import { markChatPaymentLink, PAY_LINK } from './payments.js';
import { complete } from './llm.js';
import { createLead, getLead, updateLead, writableDef } from './leads.js';
import { recountLeads } from './recount.js';
import { loadBrandRules } from './rules.js';

// An amount whose evidence mentions a tracking / order / invoice number and shows no currency is a reference number, not a price.
export const REFERENCE_WORDS = /track|awb|consignment|waybill|airway|courier|ship global|\border\s*(no|number|id|#)|invoice|\bref(erence)?\b/i;
// fields only the customer's own messages fill: a staff line there is a template (store address, bank details, greeting)
export const CUSTOMER_ONLY = ['notes', 'city', 'delivery_address', 'client_name', 'email', 'country'];
// "I am in Delhi today", "visiting Mumbai this week": where the customer is now, not where they live
const VISITING = /\b(?:i am|i'm|im|we are|we're)\s+(?:in|at)\s+[a-z][\w .]{1,30}?\s+(?:today|tonight|tomorrow|now|right now|currently|this week|this weekend|for (?:a|\d+) days?)\b|\b(?:visiting|travell?ing to|coming to)\s+[a-z]/i;
export const isVisit = (...texts) => texts.some((t) => VISITING.test(String(t ?? '')));
// the re-read round (whatsappInbound.backfillReads); a read of the whole chat by today's code carries it, so it is not read again
export const readRound = () => process.env.READ_BACKFILL_ROUND || '2026-12-10c';
/** The key of one value on a lead: "scope|field|item id" */
export const fieldKey = (scope, field, itemId = null) => `${scope ?? ''}|${field}|${itemId ?? ''}`;
// unmapped words that hold no value: questions, greetings and chit-chat, emoji, media markers and file / image ids, a deleted
// message, a bare phone number
const GREET = "(?:(?:hi+|hello|hey|dear|sir|ma'?am|ji)\\b[\\s,!.]*)*";
const NO_VALUE = [/\?\s*$/, /^\s*(?:hi|hello|hey|hii+|thanks?|thank you|thnx|ty|ok(?:ay)?|okk+|k|sure|great|cool|nice|lovely|beautiful|wow|noted|yes|yeah|yep|no|nope|done|fine|perfect|alright|welcome|bye|haan|ha|ji|theek hai|thik hai|accha|acha|good (?:morning|afternoon|evening|night))\b(?:\s+(?:so|much|a|lot|very|noted|dear|ji|sir|maam|ma'am|madam|you|again|all|hai|thanks?|thank you))*[\s!.,🙏👍❤️😊]*$/iu,
  /^[\p{Extended_Pictographic}\p{P}\s\u200d\ufe0f]+$/u,
  /^\s*<?(?:image|audio|video|sticker|document|media|voice|gif|photo)[^>]*>?\s*(?:omitted)?\s*$/i, /\b(?:omitted|attached|this message was deleted|deleted this message|missed (?:voice|video) call)\b/i,
  /\.(?:jpe?g|png|webp|heic|gif|opus|ogg|mp3|m4a|mp4|mov|pdf|docx?)\b/i, /^\s*(?:IMG|VID|AUD|PTT|STK|DOC|PHOTO|VIDEO|AUDIO|WA)[-_]/i,
  /^\s*[0-9a-f-]{16,}\s*$/i, /^\s*[\w-]{24,}\s*$/, /^\s*\+?[\d\s()-]{8,}\s*$/,
  // with no number in them: a question even without "?"; asking the brand to share or call; interest, acknowledgement,
  // sign-off; a compliment; the AI describing the chat instead of quoting it
  new RegExp(`^\\s*${GREET}(?:what|when|where|which|why|how|who)\\b\\D*$`, 'i'),
  new RegExp(`^\\s*${GREET}(?:(?:pl(?:ea)?se?|pls|plz|kindly|can you|could you|will you|can u)\\s+)?(?:(?:share|send|tell|show)\\s+(?:me\\s+|us\\s+)?(?:the\\s+|your\\s+|more\\s+|some\\s+|all\\s+)?(?:details?|price|prices|pricing|rates?|cost|pics?|pictures?|photos?|images?|videos?|catalog(?:ue)?|designs?|options?|collection|size chart|link|number|address|location|quote|bill|invoice)|call|let me know|update|revert|reply|guide|help)\\b\\D*$`, 'i'),
  new RegExp(`^\\s*${GREET}(?:i am |i'm |im |we are |i |we )?(?:interested|intrested|noted|received|got it|understood|will do|will (?:check|confirm|let you know|share|send|get back|revert|update|pay|inform)|let me (?:check|know|see|think|confirm|discuss)|i'?ll (?:check|confirm|let you know|get back|revert|discuss)|no problem|no worries|take care|have a (?:good|nice|great) (?:day|evening|night)|see you)\\b\\D*$`, 'i'),
  /^\s*(?:so |very |too |really |looks? )?(?:pretty|lovely|beautiful|gorgeous|stunning|nice|awesome|amazing|super|cute|elegant)\b(?:\s+(?:design|designs|outfit|dress|collection|work|one|it is|ji|colou?r))*[\s!.,\p{Extended_Pictographic}\u200d\ufe0f]*$/iu,
  /^\s*(?:the\s+)?(?:customer|client|user|buyer)\s+(?:asked|asks|enquired|inquired|greeted|thanked|confirmed|agreed|acknowledged|said (?:ok|yes|thanks)|shared|sent|replied|responded|is interested|was interested|showed interest)\b\D*$/i];
export const holdsValue = (text) => !NO_VALUE.some((re) => re.test(String(text ?? '')));

// ---------------------------------------------------------------- unmapped words that do have a field
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = `(${MONTHS.join('|')})[a-z]*`;
const DAY_MONTH = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?${MON}`);
const MONTH_DAY = new RegExp(`\\b${MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`);
const HOLIDAY_MONTH = { christmas: 12, xmas: 12, 'new year': 1 };
const DEADLINE_WORDS = /\b(?:arriv\w*|deliver\w*|reach\w*|need (?:it|them|this|these|the \w+)|by|before|latest|deadline|ship\w*|dispatch\w*|in hand)\b/i;
const EVENT_WORDS = /\b(?:wedding|shaadi|function|event|ceremony|reception|sangeet|mehendi|mehndi|haldi|engagement|roka)\b/i;
// select fields about the brand's own process, not what the customer describes: never set from loose words
const PROCESS_SELECT = /status|priority|source|currency|payment|consent|visit|qc_|customer_type/;
const VAGUE_OPTIONS = new Set(['other', 'none', 'full', 'regular', 'standard', 'custom', 'band', 'plus', 'yes', 'no', 'unknown']);
const NOT_ROUTED = new Set(['notes', 'tags', 'phone', 'client_name', 'email', 'product', 'reference_images', 'quantity']);

/** "15th Dec", "Dec 15", "15/12", "15th, before Christmas" -> that day, the next one on or after today, as ISO; else null */
export function dateIn(text, today = todayIso()) {
  const t = String(text ?? '').toLowerCase();
  const a = t.match(DAY_MONTH), b = t.match(MONTH_DAY);
  const c = t.match(/\b(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?\b/);
  const e = t.match(/\b(\d{1,2})(?:st|nd|rd|th)\b/);
  let d, m, year = null;
  if (a) [d, m] = [Number(a[1]), MONTHS.indexOf(a[2]) + 1];
  else if (b) [d, m] = [Number(b[2]), MONTHS.indexOf(b[1]) + 1];
  else if (c) { [d, m] = [Number(c[1]), Number(c[2])]; if (c[3]) year = Number(c[3]) < 100 ? 2000 + Number(c[3]) : Number(c[3]); }   // day first
  else if (e) { const h = Object.keys(HOLIDAY_MONTH).find((k) => t.includes(k)); if (h) [d, m] = [Number(e[1]), HOLIDAY_MONTH[h]]; }
  if (!d || !m || m > 12) return null;
  const y0 = Number(today.slice(0, 4));
  for (const y of year ? [year] : [y0, y0 + 1]) {
    const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (new Date(`${iso}T00:00:00Z`).getUTCDate() === d && (year || iso >= today)) return iso;
  }
  return null;
}

/**
 * An unmapped line that has a field after all -> { field, value } for the suggestion path (its checks decide), else null:
 * "6 pieces" -> quantity; a measurement word and its number; a date with delivery words -> delivery_deadline, with event
 * words -> event_date; an option of a select field the customer describes ("mehendi function" -> occasion); a field's
 * label or word ("dupatta colour pink" -> colour, the whole line; "budget 50k" -> its one number, 50000). defs: the brand's fields.
 */
export function routeUnmapped(text, defs, today = todayIso()) {
  const t = String(text ?? ''), low = t.toLowerCase();
  const has = (w) => w.length >= 3 && new RegExp(`(^|[^a-z])${esc(w.toLowerCase())}([^a-z]|$)`).test(low);
  const usable = defs.filter((d) => ['lead', 'item'].includes(d.scope) && !d.computed && !NOT_ROUTED.has(d.key));
  const keyed = (k) => usable.some((d) => d.key === k);
  const pieces = low.match(/\b(\d{1,2})\s*(?:pieces?|pcs|sets?|nos|units|outfits)\b/) ?? low.match(/\b(?:qty|quantity)\s*[:=-]?\s*(\d{1,2})\b/);
  if (pieces) return { field: 'quantity', value: pieces[1] };
  const nums = numbersIn(t);
  const measure = nums.length ? fieldNamed(t, nums, usable.filter((d) => d.unit === 'in' && d.aliases?.length)) : null;
  if (measure) return { field: measure.def.key, value: String(nums[0]) };
  const day = dateIn(t, today);
  if (day && DEADLINE_WORDS.test(low) && keyed('delivery_deadline')) return { field: 'delivery_deadline', value: day };
  if (day && EVENT_WORDS.test(low) && keyed('event_date')) return { field: 'event_date', value: day };
  // a select option (or a word for one), longest first; only when one field matches
  const picks = usable.filter((d) => d.type === 'select' && !PROCESS_SELECT.test(d.key)).flatMap((d) => [
    ...(d.options ?? []).map((o) => [o, o]), ...Object.entries(d.value_aliases ?? {}).map(([w, o]) => [w, o]),
  ].filter(([w, o]) => d.options?.includes(o) && w.length >= 4 && !VAGUE_OPTIONS.has(w.toLowerCase()) && has(w)).map(([w, o]) => ({ d, w, o })));
  const top = picks.filter((p) => p.w.length === Math.max(0, ...picks.map((x) => x.w.length)));
  if (top.length && new Set(top.map((p) => p.d.key)).size === 1) return { field: top[0].d.key, value: top[0].o };
  // a field's label or one of its words, longest first
  const named = usable.filter((d) => ['text', 'number', 'currency', 'date'].includes(d.type) && !d.unit)
    .flatMap((d) => [d.label, ...(d.aliases ?? [])].filter((w) => w && w.length >= 4 && has(w)).map((w) => ({ d, n: w.length })))
    .sort((x, y) => y.n - x.n);
  const d = named[0]?.d;
  if (!d || named.filter((x) => x.n === named[0].n).some((x) => x.d.key !== d.key)) return null;
  if (d.type === 'text') return { field: d.key, value: t.trim().slice(0, 300) };
  if (d.type === 'date') return day ? { field: d.key, value: day } : null;
  return nums.length === 1 ? { field: d.key, value: String(nums[0]) } : null;                 // number or amount (k / lakh / crore applied)
}
/**
 * Several measurements in one line the AI could not place ("Chest -40\nWaist 32/33", "chest 40 waist 34") -> one
 * { field, value } per measurement; [] when none. Each part is cut at a line break, comma or the next measurement word;
 * "32/33" gives its first number (the quote shows the rest to the person who adds it).
 */
export function routeMeasures(text, defs) {
  const units = defs.filter((d) => ['lead', 'item'].includes(d.scope) && !d.computed && d.unit === 'in' && d.aliases?.length);
  const words = units.flatMap((d) => d.aliases).filter((a) => a.length >= 3).sort((a, b) => b.length - a.length).map(esc);
  if (!words.length) return [];
  const at = new RegExp(`(?=(?:^|\\b)(?:${words.join('|')})\\b)`, 'i');
  const out = [];
  for (const part of String(text ?? '').split(/[\n,;]+/).flatMap((p) => p.split(at))) {
    const n = numbersIn(part)[0];
    const m = n != null && fieldNamed(part, [n], units);
    if (m && !out.some((o) => o.field === m.def.key)) out.push({ field: m.def.key, value: String(Math.abs(n)) });
  }
  return out;
}
const CURRENCY_MARK = /[₹$£€]|\b(rs|inr|usd|gbp|aed|eur|rupees?|dollars?|lakh|lac|crore)\b|\d\s?k\b/i;
const GUIDE = fs.readFileSync(new URL('../prompts/extraction.md', import.meta.url), 'utf8');

// How much chat text one read sends (about 10k tokens). A longer chat keeps its opening lines and its newest lines.
const maxChars = () => Number(process.env.EXTRACT_MAX_CHARS) || 40_000;
const HEAD_LINES = 8;                       // the opening: product link, first ask
const OVERLAP = 4;                          // messages repeated at the start of the next part, so an answer keeps its question
const maxParts = () => Number(process.env.EXTRACT_MAX_PARTS) || 8;

// Values that are not literally in the chat (worked out from other numbers) can never be confident or auto-accepted.
const DERIVED_MAX_CONFIDENCE = 0.5;
// "15½", "28 1/2" -> "15.5", "28.5", so a quoted measurement matches its numeric value
const fractions = (t) => String(t ?? '').replace(/(\d+)\s*([½¼¾])/g, (_, n, f) => String(Number(n) + { '½': 0.5, '¼': 0.25, '¾': 0.75 }[f]))
  .replace(/(\d+)\s+(\d)\/(\d)\b/g, (_, n, a, b) => String(Number(n) + Number(a) / Number(b)))
  .replace(/(\d+)\s+and\s+a\s+half\b/gi, (_, n) => String(Number(n) + 0.5));
// every number in a text, with its multiplier applied ("2.5 lakh" -> 250000); "15 kurta" stays 15
const MULT = { lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, crore: 1e7, crores: 1e7, cr: 1e7, k: 1e3 };
export const numbersIn = (t) => [...fractions(t).toLowerCase().matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(lakhs?|lacs?|crores?|cr|k)?\b/g)]
  .flatMap((m) => { const n = Number(m[1].replace(/,/g, '')); return [m[2] ? n * MULT[m[2]] : n]; }).filter(Number.isFinite);
const near = (a, b) => Math.abs(a - b) <= Math.max(0.01, Math.abs(b) * 0.001);
const quoteNorm = (t) => String(t ?? '').toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, ' ').trim();
const RELATIVE_DAY = /\b(today|tonight|tomorrow|tmrw|tmr|kal|parso|day after|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b(next|this|coming)\s+(week|month)\b|\bin\s+(a|\d+)\s+(days?|weeks?|months?)\b/i;

/**
 * Decided by the server, never the model. evidence_type: 'quote' when the evidence is in the cited message, else
 * 'paraphrase'. derived: a number (rupees, measurement, quantity) the cited message does not contain, or a date whose day
 * is not in it (and no "tomorrow" / "next week"). raw = the model's own value, so "97 cm" still matches 38.2 inches.
 */
export function trustOf(def, value, evidence, source, raw = null) {
  const text = String(source ?? '');
  const evidence_type = evidence && quoteNorm(text).includes(quoteNorm(String(evidence).replace(/\s*…$/, ''))) ? 'quote' : 'paraphrase';
  let derived = false;
  if (def.type === 'currency' || def.type === 'number' || def.key === 'quantity') {
    const wanted = [def.type === 'currency' ? Number(value) / 100 : Number(value), ...numbersIn(raw)];
    derived = !numbersIn(text).some((n) => wanted.some((w) => near(n, w)));
  } else if (def.type === 'date' && value) {
    const day = Number(String(value).slice(8, 10));
    derived = ![...text.matchAll(/(?<!\d)(\d{1,2})(?:st|nd|rd|th)?\b/gi)].some((m) => Number(m[1]) === day) && !RELATIVE_DAY.test(text);
  }
  return { evidence_type, derived };
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * The field a quote names right before the number: "Tummy at fullest – 36" -> tummy, "Skirt waist 32.5" -> bottom_waist.
 * Looks only at the words between the previous number and this one; the longest alias wins. Every place the number appears
 * must name the same field; null when one names nothing or two fields tie. -> { def, alias }
 */
export function fieldNamed(evidence, values, defs) {
  const text = fractions(String(evidence ?? '')).toLowerCase();
  const want = values.flatMap((v) => [Number(v), ...numbersIn(String(v))]).filter(Number.isFinite);
  let from = 0;
  const segs = [];                                           // the words before each place the number appears
  for (const m of text.matchAll(/\d+(?:\.\d+)?/g)) {
    if (want.some((w) => near(Number(m[0]), w))) segs.push(text.slice(from, m.index));
    from = m.index + m[0].length;
  }
  const named = segs.map((seg) => {
    let best = [], len = 0;
    for (const d of defs) {
      for (const a of d.aliases ?? []) {
        if (a.length < len || !new RegExp(`(^|[^a-z])${esc(a)}([^a-z]|$)`).test(seg)) continue;
        if (a.length > len) { best = []; len = a.length; }
        best.push({ def: d, alias: a });
      }
    }
    return new Set(best.map((b) => b.def.key)).size === 1 ? best[0] : null;
  });
  if (!named.length || named.some((n) => !n) || new Set(named.map((n) => n.def.key)).size > 1) return null;
  return named[0];
}
/** fieldNamed(), only when it names a field other than current: the value belongs there */
export function namedField(evidence, values, defs, current) {
  const n = fieldNamed(evidence, values, defs);
  return n && n.def.key !== current?.key ? n : null;
}
/** The brand's measurement fields (inches, with the words customers use): what labels in a quote are checked against */
export const measuresOf = (rb) => [...rb.defs.values()].filter((d) => d.unit === 'in' && d.aliases?.length);
// Money fields always need a person, however confident the model is.
export const NEVER_AUTO_ACCEPT = new Set(['quote_amount', 'unit_price', 'discount', 'shipping_cost']);

// Text compares ignoring case and surrounding spaces, everything else by value; used to skip suggestions that change nothing.
const same = (a, b) => (typeof a === 'string' && typeof b === 'string' ? a.trim().toLowerCase() === b.trim().toLowerCase() : JSON.stringify(a ?? null) === JSON.stringify(b ?? null));

// The model talks in rupees ("2 lakh"), the database stores paise. A range or anything unclear is returned untouched so
// normal parsing refuses it instead of guessing.
const money = toMinorUnits;

// Item attributes live on the item itself, not in item.fields, and are not all in field_defs, so they get their own validators.
const ATTR = {
  quantity: (v) => int(v, 'Quantity', { min: 1, max: 50 }),
  wearer: (v) => str(v, 'Wearer', { max: 120 }),
  unit_price: (v) => int(money(v), 'Price per piece', { min: 0 }),
};
// Not catalogue fields, but chats often mention them, so they are offered to the model too.
const EXTRA_ITEM = [
  { key: 'wearer', label: 'Wearer (who the outfit is for)', scope: 'item', type: 'text' },
  { key: 'unit_price', label: 'Price per piece', scope: 'item', type: 'currency' },
];

// ---------------------------------------------------------------- what the model may fill

/**
 * Fields a chat could supply, keyed by field key: { def, stage, level }. Built from the brand's required_rules, so unused
 * fields are never offered. Excludes computed fields (from payments), phone (identifies the client) and product (an item).
 */
export function fillable(rb) {
  const out = new Map();
  for (const stage of rb.pipeline.open) {
    for (const r of rb.rules.lead) {
      const d = rb.defs.get(r.field);
      if (r.stage !== stage || !d || d.computed || out.has(d.key) || ['phone', 'product'].includes(d.key)) continue;
      out.set(d.key, { def: d, stage, level: r.level });
    }
  }
  return out;
}

// Drops empty values: every token counts against Groq's per-minute limit.
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== ''));
// field_defs.applies_when as readable text, e.g. "country is not India"
const cond = (c) => c && `${c.field} ${c.op === 'eq' ? 'is' : 'is not'} ${c.value}`;

export function schemaFor(fill) {
  const list = [...fill.values()].map(({ def, stage, level }) => compact({
    key: def.key, label: def.label, scope: def.scope, type: def.type, options: def.options, unit: def.unit, min: def.min, max: def.max,
    hint: def.hint, done_when: def.done_values, only_when: cond(def.applies_when), stage, level,
    said_as: def.aliases?.length ? def.aliases : null, words: def.value_aliases && Object.keys(def.value_aliases).length ? def.value_aliases : null,
  }));
  for (const e of EXTRA_ITEM) if (!fill.has(e.key)) list.push(compact({ ...e, level: 'optional' }));
  return list;
}

/**
 * schemaFor() as one line per field, about half the size of the JSON, so schema plus chat fit Groq's token limit.
 * e.g. `blouse_size | item | select | one of: XS / S / M / L / XL / XXL / Custom (small = S, ...)`,
 * `arm_round | item | number in in 6-25 | said as: around arm / bicep`
 */
export function schemaText(fill) {
  const line = (f) => [
    f.key, f.scope, f.unit ? `${f.type} in ${f.unit}${f.min != null ? ` ${f.min}-${f.max}` : ''}` : f.type,
    f.options && `one of: ${f.options.join(' / ')}${f.words ? ` (${Object.entries(f.words).map(([w, o]) => `${w} = ${o}`).join(', ')})` : ''}`,
    f.said_as && `said as: ${f.said_as.join(' / ')}`, f.done_when && `counts only as ${f.done_when.join(' / ')}`, f.only_when && `only when ${f.only_when}`, f.hint,
  ].filter(Boolean).join(' | ');
  return `key | scope | type | notes\n${schemaFor(fill).map(line).join('\n')}`;
}

const activeItems = (lead) => (lead.items || []).filter((i) => !i.removed_at);
const rupees = (p) => (p == null ? null : p / 100);

const lineOf = (m, readUpTo) => `${readUpTo != null && m.idx > readUpTo ? 'NEW ' : ''}[${m.idx}] ${m.role.toUpperCase()} (${m.sender ?? '?'}): ${m.text || ''}${m.media ? ` <${m.media}>` : ''}`;

/**
 * The chat in parts that each fit maxChars(), each starting OVERLAP messages before the previous one ended, so the whole chat
 * is read and nothing is cut from the start. A re-read (readUpTo set) reads only the parts with new lines: what the earlier
 * ones said is in "Already known". More than maxParts() parts: the first and the newest are read and the gap is counted.
 * -> { parts, skipped } (skipped = messages in no part)
 */
export function chatParts(messages, readUpTo = null) {
  const budget = maxChars();
  const parts = [];
  for (let start = 0; start < messages.length;) {
    let end = start, used = 0;
    while (end < messages.length && (end === start || used + lineOf(messages[end], readUpTo).length + 1 <= budget)) used += lineOf(messages[end++], readUpTo).length + 1;
    parts.push(messages.slice(start, end));
    if (end >= messages.length) break;
    start = Math.max(end - OVERLAP, start + 1);
  }
  let read = readUpTo == null ? parts : parts.filter((p) => p.some((m) => m.idx > readUpTo));
  if (!read.length) read = parts.slice(-1);
  if (read.length > maxParts()) read = [read[0], ...read.slice(-(maxParts() - 1))];
  const seen = new Set(read.flat().map((m) => m.idx));
  const skipped = readUpTo == null ? messages.filter((m) => !seen.has(m.idx)).length : 0;
  return { parts: read.length ? read : [[]], skipped };
}

/**
 * The answers of a chat read in parts, as one answer. Each part numbers the products it adds after the lead's own
 * (existing) items; those numbers are moved to the product's place in the merged list. Products and unmapped words once.
 */
export function mergeAnswers(outs, existing = 0) {
  if (outs.length === 1) return outs[0];
  const key = (n) => String(n?.product ?? n?.sku ?? '').trim().toLowerCase();
  const items = [], suggestions = [], seen = new Set();
  for (const o of outs) {
    const local = (Array.isArray(o?.new_items) ? o.new_items : []).map((n) => {
      let at = items.findIndex((x) => key(x) === key(n));
      if (at < 0) { items.push(n); at = items.length - 1; }
      return at;
    });
    for (const s of Array.isArray(o?.suggestions) ? o.suggestions : []) {
      const n = Number(s?.item);
      suggestions.push(n > existing && local[n - existing - 1] != null ? { ...s, item: existing + 1 + local[n - existing - 1] } : s);
    }
  }
  const unmapped = outs.flatMap((o) => (Array.isArray(o?.unmapped) ? o.unmapped : [])).filter((u) => { const k = String(u?.text ?? '').trim().toLowerCase(); return k && !seen.has(k) && seen.add(k); });
  return { suggestions, new_items: items, unmapped };
}

/**
 * system = guide + fillable fields + catalogue; user = what is already known + the numbered chat (or one part of it:
 * part = { n, of, from, to }). Chat lines look like `[12] CUSTOMER (+91 ...): text`; the number becomes source_message_id.
 * Lines after readUpTo (the last line an earlier read saw) are marked NEW. Over maxChars() (one huge message, as chatParts
 * splits the rest) it keeps the first HEAD_LINES and the newest lines and states the gap. -> { system, user, read, truncated, lastIdx }
 */
export function buildPrompt({ rb, fill, client, lead, products, linked = [], messages, today, readUpTo = null, part = null }) {
  const items = activeItems(lead);
  // the item numbers here (1, 2 ...) are the ones the model must use when it answers about an item
  const known = {
    today, brand: rb.brand.name, lead_stage: lead.stage ?? rb.pipeline.open[0],
    customer: compact({ name: client.name, email: client.email, city: client.city, whatsapp_consent: client.whatsapp_consent === 'Unknown' ? null : client.whatsapp_consent, customer_type: client.customer_type }),
    lead_fields: lead.fields ?? {},
    items: items.map((i, n) => ({ item: n + 1, product: i.product, quantity: i.quantity, wearer: i.wearer, unit_price_rupees: rupees(i.unit_price), fields: i.fields ?? {} })),
  };
  const fresh = (m) => readUpTo != null && m.idx > readUpTo;
  const lines = messages.map((m) => lineOf(m, readUpTo));
  const budget = maxChars();
  let shown;
  if (lines.join('\n').length <= budget) shown = lines;
  else {
    const head = lines.slice(0, Math.min(HEAD_LINES, lines.length - 1)).map((l) => l.slice(0, 600));
    let used = head.join('\n').length, from = lines.length;
    while (from > head.length && used + lines[from - 1].length < budget) used += lines[--from].length + 1;
    // the newest message alone is over the budget (a pasted brief): send its start rather than nothing new
    const tail = from === lines.length ? [`${lines[lines.length - 1].slice(0, budget - used)} …`] : lines.slice(from);
    const gap = (from === lines.length ? lines.length - 1 : from) - head.length;
    shown = [...head, ...(gap > 0 ? [`(… ${gap} messages in between are not shown: what they said is in "Already known" …)`] : []), ...tail];
  }
  const read = shown.filter((l) => /^(NEW )?\[\d+\]/.test(l)).length;
  const sent = new Set(linked.map((p) => p.sku));                    // products whose page link the customer pasted: certainly what they mean
  const catalogue = products.slice(0, 30).map((p) => `${p.sku} | ${p.name} | ${rupees(p.base_price) ?? '-'}${sent.has(p.sku) ? ' | LINK SENT BY CUSTOMER' : ''}`).join('\n');
  const system = `${GUIDE}\n\n## Fields you may fill\n${schemaText(fill)}\n\n## Product catalogue (sku | name | price in rupees). A product marked LINK SENT BY CUSTOMER is the exact one they linked: use its sku\n${catalogue || '(none)'}`;
  const note = (part ? `This is part ${part.n} of ${part.of} of a long chat (lines [${part.from}] to [${part.to}]); the other parts are read separately. Answer only from these lines.\n` : '')
    + (readUpTo != null && messages.some(fresh) ? 'Lines marked NEW arrived since the last read: look hardest at them. Earlier lines are context.\n' : '');
  return { system, user: `## Already known\n${JSON.stringify(known)}\n\n## Chat\n${note}${shown.join('\n')}`, read, truncated: read < lines.length, lastIdx: messages.at(-1)?.idx ?? null };
}

// The model may wrap its JSON in a ```json fence. Anything that is not a JSON object fails the run with a 502.
export function parseJson(text) {
  const s = String(text ?? '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { const j = JSON.parse(s); if (j && typeof j === 'object' && !Array.isArray(j)) return j; } catch { /* below */ }
  throw new HttpError(502, 'The model did not return valid JSON, so nothing was read from this chat', { code: 'llm_bad_output', raw: String(text ?? '').slice(0, 500) });
}

// ---------------------------------------------------------------- checking what came back (pure, no database)

/**
 * Models sometimes put the product under suggestions ("product" / "sku") instead of new_items, which would leave the lead
 * with no item and reject every item field. Lift them into new_items; the model's own new_items win if given.
 */
export function liftProducts(out) {
  const list = Array.isArray(out?.suggestions) ? out.suggestions : [];
  const lifted = new Map(), rest = [];
  for (const s of list) {
    const key = String(s?.field ?? '').trim();
    if (key !== 'product' && key !== 'sku') { rest.push(s); continue; }
    const n = Number(s.item) || 1;                                   // no item number means the first product
    const cur = lifted.get(n) ?? { message: s.message, confidence: s.confidence, evidence: s.evidence };
    if (key === 'product') cur.product = s.value; else cur.sku = s.value;
    lifted.set(n, cur);
  }
  if (!lifted.size) return out;
  const asked = Array.isArray(out.new_items) ? out.new_items : [];
  const items = [...lifted].map(([n, i]) => ({ ...i, product: i.product ?? i.sku, quantity: list.find((s) => s?.field === 'quantity' && (Number(s.item) || 1) === n)?.value }));
  return { ...out, suggestions: rest, new_items: asked.length ? asked : items };
}

const clamp = (c) => (Number.isFinite(Number(c)) && c !== null && c !== '' ? Math.min(1, Math.max(0, Number(c))) : null);
// capped so one bad answer cannot bloat the document
const evidenceOf = (s) => (s?.evidence ? String(s.evidence).slice(0, 200) : null);

/**
 * The products the model wants on the lead -> { items, exceptions }. Matched to the catalogue by SKU, exact name, or the one
 * linked product; otherwise kept by name. ctx: { products: Map(SKU -> product), msg: Map(chat line number -> message id) }
 */
export function readNewItems(out, { products, msg, linked = [] }) {
  const items = [], exceptions = [];
  for (const n of Array.isArray(out?.new_items) ? out.new_items : []) {
    const at = { scope: 'new_item', field: 'item', message_id: msg.get(Number(n?.message)) ?? null, evidence: evidenceOf(n) };
    let product, quantity = 1;
    try { product = str(n?.product, 'Product', { required: true, max: 200 }); if (n.quantity != null) quantity = int(n.quantity, 'Quantity', { min: 1, max: 50 }); }
    catch (e) { exceptions.push({ ...at, code: 'invalid_value', value: n?.product ?? null, reason: e.message }); continue; }
    const only = linked.length === 1 && (out.new_items?.length ?? 0) === 1 ? linked[0] : null;
    const p = (n.sku && products.get(String(n.sku).trim().toUpperCase())) || [...products.values()].find((x) => x.name.toLowerCase() === product.toLowerCase()) || only || null;
    items.push({ product, product_id: p?._id ?? null, quantity, confidence: clamp(n.confidence), source_message_id: at.message_id, evidence: at.evidence });
  }
  return { items, exceptions };
}

/**
 * The model's answer -> { suggestions, exceptions, keys }. A value is kept only if the manual edit path would accept it;
 * anything else becomes an exception with a code and reason. Empty values, unchanged values and weaker duplicates are
 * dropped quietly. ctx.addItems: products to propose for an EXISTING lead.
 */
export function validateOutput(out, ctx) {
  const { rb, fill, client, lead, msg } = ctx;
  const items = activeItems(lead);
  const kept = new Map(), exceptions = [];

  // A lead holds ONE currency (detected from each amount's own symbol): the quote's currency, else the most common one,
  // becomes the `currency` suggestion; amounts in another currency become exceptions.
  const asked = Array.isArray(out?.suggestions) ? out.suggestions : [];
  const moneyDef = (s) => (rb.defs.get(String(s?.field ?? '').trim()) ?? EXTRA_ITEM.find((e) => e.key === String(s?.field ?? '').trim()));
  const priced = asked.filter((s) => moneyDef(s)?.type === 'currency' && detectCurrency(s.value)).map((s) => ({ s, code: detectCurrency(s.value) }));
  const tally = priced.reduce((m, p) => m.set(p.code, (m.get(p.code) ?? 0) + 1), new Map());
  const main = priced.find((p) => p.s.field === 'quote_amount')?.code ?? [...tally].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const other = new Set(priced.filter((p) => p.code !== main).map((p) => p.s));
  const suggestions0 = [...asked];
  const first = priced.find((p) => p.code === main);
  if (first && !asked.some((s) => String(s?.field).trim() === 'currency')) {
    suggestions0.push({ field: 'currency', value: main, message: first.s.message, confidence: first.s.confidence, evidence: first.s.evidence });
  }
  // what the customer said that the AI could not place: chit-chat and the brand's own lines are dropped (counted in ignored);
  // a line that names a field after all is tried as a suggestion for it (routed); the rest stays unmapped for a person
  const unmappedOf = (u) => ({ code: 'unmapped', scope: null, field: null, item: u.item ?? null, value: String(u.text).slice(0, 300), reason: 'Stitch has no field for this: note it by hand, or ask an admin to add a field (or a word for one)', message_id: msg.get(Number(u.message)) ?? null, evidence: String(u.text).slice(0, 120), status: 'open' });
  const loose = [];
  let ignored = 0, routed = 0;
  const fillDefs = [...fill.values()].map((x) => x.def);
  const said = [...(ctx.texts ?? [])].map(([i, t]) => [i, quoteNorm(t)]);
  const staffOnly = (u) => {
    if (ctx.roles?.get(Number(u.message)) === 'staff') return true;
    const q = quoteNorm(u.text), at = said.filter(([, t]) => q.length >= 6 && t.includes(q));
    return at.length > 0 && at.every(([i]) => ctx.roles?.get(i) === 'staff');
  };
  for (const u of Array.isArray(out?.unmapped) ? out.unmapped : []) {
    if (!String(u?.text ?? '').trim()) continue;
    if (!holdsValue(u.text) || staffOnly(u)) { ignored++; continue; }
    const r = routeUnmapped(u.text, fillDefs);
    const rs = r ? [r] : routeMeasures(u.text, fillDefs);           // a line with several measurements: each one
    if (!rs.length) { loose.push(u); continue; }
    for (const x of rs) suggestions0.push({ ...x, item: u.item ?? null, message: u.message, confidence: 0.5, evidence: String(u.text).slice(0, 200), from_unmapped: u });
    routed++;
  }
  // a loose line that found its field but not its product stays "which product?" with the field, not back to unmapped
  const raise = (s, code, reason, scope = null, extra = {}) => exceptions.push(s?.from_unmapped && code !== 'unassigned' ? unmappedOf(s.from_unmapped)
    : { code, scope, field: s?.field ?? null, item: s?.item ?? null, value: s?.value ?? null, reason, message_id: msg.get(Number(s?.message)) ?? null, evidence: evidenceOf(s), status: 'open', ...extra });

  // products proposed for an existing lead; item numbers past the lead's own items point at them (model numbering continues)
  const adding = (ctx.addItems ?? []).map((n) => ({ ...n, existing: items.find((i) => i.product.toLowerCase() === n.product.toLowerCase()) ?? null, fields: {}, attrs: {}, derived: false }));
  // item fields for a product that is not on the lead and not proposed: on a draft of the product the chat links to, else
  // an "unassigned" entry where a person picks the product. Never thrown away.
  let draft = null;
  const draftItem = () => (draft ??= { product: ctx.draftName || 'Outfit from chat (rename)', product_id: null, quantity: 1, confidence: 0.5, evidence: null, source_message_id: null, existing: null, fields: {}, attrs: {}, derived: false, draft: true });
  const texts = ctx.texts ?? new Map();
  const at = new Map();                                              // suggestion -> chat line number, for "latest wins"
  const textOf = (mid) => { for (const [i, m] of msg ?? []) if (String(m) === String(mid)) return texts.get(i); return ''; };

  // every value the model gave ends in exactly one place: a suggestion, an exception, already on the lead, merged into the same
  // value, or carried on an "Add product" suggestion. dropped counts the rest (the audit job checks it stays 0).
  const sum = { seen: 0, same: 0, merged: 0, rode: 0, ex0: exceptions.length };
  const confirmed = [];                                              // values the lead already holds: the chat confirms them
  for (const s of suggestions0) {
    if (s?.value === null || s?.value === undefined || String(s.value).trim() === '') continue;        // nothing found is not an error
    sum.seen++;
    if (other.has(s)) { raise(s, 'mixed_currency', `This lead has one currency (${main}) but this amount is in ${detectCurrency(s.value)}. Enter it by hand, or on its own lead`, 'lead'); continue; }
    let key = String(s.field ?? '').trim();
    const attr = ATTR[key];
    let def = rb.defs.get(key) ?? EXTRA_ITEM.find((e) => e.key === key);
    if (def?.type === 'currency' && REFERENCE_WORDS.test(String(s.evidence ?? '')) && !CURRENCY_MARK.test(String(s.evidence ?? ''))) { raise(s, 'not_a_price', 'The chat line is about a tracking, order or invoice number, not a price'); continue; }
    if (!def) { raise(s, 'unknown_field', `Stitch has no field called "${key}"`); continue; }
    // a measurement whose quote names another measurement field goes there (the model's nearest guess is not trusted)
    let note = s.from_unmapped ? `Found among the words the AI could not place: "${String(s.from_unmapped.text).slice(0, 80)}"` : null;   // a person checks
    if (def.type === 'number' && def.unit) {
      const named = namedField(s.evidence, [s.value], fillDefs.filter((d) => d.scope === def.scope && d.type === 'number' && d.unit), def);
      if (named) { note = `The AI chose ${def.label}; the chat says "${named.alias}"`; key = named.def.key; def = named.def; }
    }
    if (def.computed) { raise(s, 'computed', `${def.label} is filled in by Stitch from payments and cannot be set from a chat`); continue; }
    if (key === 'phone') { raise(s, 'not_allowed', 'The phone number identifies the customer and is not changed from a chat'); continue; }
    if (key === 'product') { raise(s, 'not_allowed', 'Products are added as items, not as a field'); continue; }
    if (!attr && !fill.has(key)) { raise(s, 'not_used', `This brand does not use "${def.label}"`); continue; }
    if (CUSTOMER_ONLY.includes(key) && ctx.roles?.get(Number(s.message)) === 'staff') { raise(s, 'staff_text', `${def.label} comes from the customer; this is the brand's own message`); continue; }
    if (key === 'city' && isVisit(s.evidence, texts.get(Number(s.message)))) {
      raise(s, 'visit_location', 'Where the customer is now, not where they live: a store visit or appointment? Put it where it belongs'); continue;
    }

    const scope = def.scope;
    // which product: a lead item, a product being added, or else the draft to assign. One product on the lead and no
    // number given means that product.
    let item = null, target = null, unassigned = false;
    if (scope === 'item') {
      const n = s.item == null || s.item === '' ? (items.length + adding.length === 1 ? 1 : null) : Number(s.item);
      if (n >= 1 && n <= items.length) item = items[n - 1];
      else if (n > items.length && adding[n - items.length - 1]) { target = adding[n - items.length - 1]; item = target.existing; if (item) target = null; }
      else if (!items.length && adding.length === 1) target = adding[0];
      else if (ctx.draftName) target = draftItem();                                                    // no such item: the product the chat links to
      else unassigned = true;                                                                          // or a person says which
    }

    // select values in words ("Small", "Online") -> the option they mean, from the field's value_aliases
    let raw = s.value;
    const word = def.type === 'select' && typeof raw === 'string' ? def.value_aliases?.[raw.trim().toLowerCase()] : null;
    if (word && def.options?.includes(word)) raw = word;
    // numbers: "10½" / "28 1/2" -> decimals; a range "40-42" keeps the upper value and says so
    if (def.type === 'number' && typeof raw === 'string') {
      raw = fractions(raw);
      const r = raw.match(/^\s*(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)\s*(cm|mm|in|inch|inches|")?\s*$/i);
      if (r) { raw = `${Math.max(Number(r[1]), Number(r[2]))} ${r[3] ?? ''}`.trim(); note = [note, `The customer gave a range (${s.value}); the upper value is used`].filter(Boolean).join(". "); }
    }

    // the same checks a manual edit goes through; an out-of-range measurement is tried on the field it probably is
    let value, current;
    const parse = (d) => {
      if (scope === 'client') { const v = parseFieldValue(d, raw); clientInput({ [CLIENT_PATHS[d.key]]: v }); return v; }   // email format, consent and customer type lists
      if (attr) return attr(raw);
      writableDef(rb, d.key, scope);                                                                // exists, visible for the brand, not computed
      return parseFieldValue(d, d.type === 'currency' ? money(raw) : raw);                         // dates, select casing, cm -> inches, rupees -> paise
    };
    try { value = parse(def); }
    catch (e) {
      const alt = (def.overflow_to ?? []).map((k2) => rb.defs.get(k2)).find((d) => d && fill.has(d.key) && (() => { try { parse(d); return true; } catch { return false; } })());
      if (!alt) { raise(s, 'invalid_value', e.message, scope); continue; }
      note = `${s.value} is past ${def.label}'s limits; saved as ${alt.label}`; key = alt.key; def = alt; value = parse(def);
    }
    current = scope === 'client' ? client?.[CLIENT_PATHS[key]] : attr ? item?.[key] : scope === 'item' ? item?.fields?.[key] : lead.fields?.[key];
    if (value === null) { raise(s, 'invalid_value', `"${String(s.value).slice(0, 60)}" could not be read as ${def.label}`, scope); continue; }
    if (same(value, current)) { sum.same++; confirmed.push(fieldKey(scope, key, item?._id)); continue; }

    const evidence = evidenceOf(s);
    const { evidence_type, derived } = trustOf(def, value, evidence, texts.get(Number(s.message)), String(s.value));
    let conf = clamp(s.confidence);
    if (derived && conf != null) conf = Math.min(conf, DERIVED_MAX_CONFIDENCE);

    if (unassigned) {
      raise(s, 'unassigned', items.length ? `Which product is this for? The lead has ${items.length}: pick one` : 'No product on the lead yet: add it, then assign this', 'item', { field: key, label: def.label, type: def.type, value, note });
      continue;
    }
    if (target) {                                                                                     // rides on the "Add product" suggestion
      (attr ? target.attrs : target.fields)[key] = value;
      target.derived ||= derived;
      if (note) target.note = [target.note, note].filter(Boolean).join('. ');
      sum.rode++;
      continue;
    }
    // one suggestion per field (per item): the more confident one wins; a different value that loses is kept as a conflict
    const k = `${scope}|${key}|${item?._id ?? ''}`;
    const entry = {
      scope, field: key, label: def.label, type: def.type, item_id: item?._id ?? null, value, previous: current ?? null,
      confidence: conf, evidence, evidence_type, derived, note, source_message_id: msg.get(Number(s.message)) ?? null,
    };
    at.set(entry, Number.isFinite(Number(s.message)) && s.message !== null && s.message !== '' ? Number(s.message) : null);
    const prev = kept.get(k);
    if (prev) {
      // the customer's latest word wins when it is reasonably sure (0.6+); otherwise the more confident one
      const later = (a, b) => at.get(a) != null && at.get(b) != null && at.get(a) > at.get(b) && (a.confidence ?? 0) >= 0.6;
      const [win, lose] = later(entry, prev) ? [entry, prev] : later(prev, entry) ? [prev, entry] : (prev.confidence ?? 0) >= (conf ?? 0) ? [prev, entry] : [entry, prev];
      if (same(win.value, lose.value)) sum.merged++;
      else {
        exceptions.push({ code: 'conflict', scope, field: key, label: def.label, type: def.type, item: null, item_id: lose.item_id, value: lose.value, status: 'open',
          reason: `The chat gives two values for ${def.label}; the other one (${def.type === 'currency' ? win.value / 100 : win.value}) is suggested`, message_id: lose.source_message_id, evidence: lose.evidence });
      }
      kept.set(k, win);
      continue;
    }
    kept.set(k, entry);
  }
  const dropped = sum.seen - kept.size - (exceptions.length - sum.ex0) - sum.same - sum.merged - sum.rode;
  exceptions.push(...loose.map(unmappedOf));

  // products the chat adds to a lead that already exists wait for a person (with the values the chat gave for them);
  // a new lead gets them at creation
  const suggestions = [...kept.values()];
  for (const n of [...adding, ...(draft ? [draft] : [])]) {
    if (n.existing) continue;
    if (!ctx.addItems && !n.draft) continue;
    suggestions.push({ scope: 'new_item', field: 'item', label: n.draft ? 'Add product (name it: the chat gave measurements for it)' : 'Add product', type: null, item_id: null, previous: null,
      value: { product: n.product, product_id: n.product_id ? String(n.product_id) : null, quantity: n.attrs.quantity ?? n.quantity, ...(n.attrs.wearer ? { wearer: n.attrs.wearer } : {}), ...(n.attrs.unit_price != null ? { unit_price: n.attrs.unit_price } : {}), ...(Object.keys(n.fields).length ? { fields: n.fields } : {}) },
      confidence: n.derived ? Math.min(n.confidence ?? 1, DERIVED_MAX_CONFIDENCE) : n.confidence, evidence: n.evidence, evidence_type: trustOf({}, null, n.evidence, textOf(n.source_message_id)).evidence_type, derived: n.derived, note: n.note ?? null, source_message_id: n.source_message_id });
  }
  return { suggestions, exceptions, keys: new Set([...kept.keys()]), dropped, ignored, routed, confirmed };
}

/**
 * Per offered field (per item for item fields): "suggested", "filled" already, or "not_found".
 * Fields whose applies_when condition does not hold are left out.
 */
export function coverage(fill, { rb, client, lead, keys, exceptions = [] }) {
  const rows = [];
  // level decides whether a Yes/No "No" counts as filled (same rule as the gap engine)
  const mark = (def, item, level) => {
    const ctx = { client, lead, item };
    if (!conditionHolds(def.applies_when, rb.defs, ctx)) return;
    const raised = exceptions.some((e) => e.field === def.key && (def.scope !== 'item' || !e.item_id || String(e.item_id) === String(item?._id)));
    const state = keys.has(`${def.scope}|${def.key}|${item?._id ?? ''}`) ? 'suggested' : isFilled(def, valueOf(def, ctx), level) ? 'filled' : raised ? 'exception' : 'not_found';
    rows.push({ field: def.key, label: def.label, item_id: item?._id ?? null, state });
  };
  for (const { def, level } of fill.values()) {
    if (def.scope === 'item') activeItems(lead).forEach((i) => mark(def, i, level)); else mark(def, null, level);
  }
  return rows;
}

// ---------------------------------------------------------------- running it

export const extractionDto = (e) => ({
  id: e._id, lead_id: e.lead_id, conversation_id: e.conversation_id, model: e.model, created_at: e.created_at, stats: e.stats, exceptions: e.exceptions,
  suggestions: e.suggestions.map((s) => ({
    id: s._id, scope: s.scope, field: s.field, label: s.label, type: s.type, item_id: s.item_id, value: s.value, previous: s.previous,
    confidence: s.confidence, evidence: s.evidence, evidence_type: s.evidence_type ?? null, derived: s.derived ?? false, note: s.note ?? null, source_message_id: s.source_message_id, status: s.status, error: s.error,
  })),
});

/** What reading a chat needs besides the lead: the brand's rules and fields, the numbered chat, the catalogue, the linked product. */
export async function readContext(tenantId, conv, given = null) {     // given: messages not saved anywhere (the New lead form)
  const rb = await loadBrandRules(tenantId, conv.brand_id);
  const [messages, productList] = await Promise.all([
    given ?? Message.find({ conversation_id: conv._id }).sort({ idx: 1 }).lean(),
    Product.find({ tenant_id: tenantId, brand_id: conv.brand_id, active: true }).select('sku name base_price handle').sort({ name: 1 }).limit(3000).lean(),
  ]);
  const { shown, linked } = pickCatalogue(productList, messages.map((m) => m.text));
  const link = firstLink(messages);
  return {
    rb, fill: fillable(rb), messages, shown, linked, link,
    products: new Map(productList.map((p) => [p.sku, p])),
    msg: new Map(messages.map((m) => [m.idx, m._id])),               // chat line number -> message id
    texts: new Map(messages.map((m) => [m.idx, m.text ?? ''])),
    roles: new Map(messages.map((m) => [m.idx, m.role])),            // customer / staff, for the fields only the customer fills
    draftName: link ? (linked.find((p) => String(p.handle).toLowerCase() === link.handle)?.name ?? link.name) : null,   // the product the chat links to
  };
}

/**
 * One run over a chat. body: { lead_id } to fill an open lead, or { create_lead: true, owner_id?, confirm_new_purchase? }.
 * Order matters: every check that can refuse runs BEFORE the LLM call (a refusal costs nothing), and a new lead is created
 * only AFTER the model answered (a failed call leaves no empty lead). Internal options, never from a request: onlyIfFound
 * (automatic reads), full (read the whole chat again, not only its new lines: the backfill).
 */
export async function extractFromChat(scope, conversationId, body = {}, { onlyIfFound = false, full = false } = {}) {
  const conv = await getConversation(scope, conversationId);          // 404 for another brand's chat
  const createNew = body.create_lead === true;
  if (!createNew && !body.lead_id) throw badRequest('Say which lead to fill (lead_id), or send create_lead: true to start a new lead from this chat');
  let lead = null;
  if (!createNew) {
    lead = await getLead(scope, body.lead_id);
    if (String(lead.brand_id) !== String(conv.brand_id)) throw badRequest('This chat is on another brand\'s WhatsApp number, so it cannot fill this lead');
    if (lead.stage_type !== 'open') throw conflict(`This lead is ${lead.stage}, so it can no longer be filled from a chat`, { code: 'lead_closed' });
  }
  const client = await Client.findById(conv.client_id).lean();
  // one lead = one purchase: same warning as adding a lead by hand
  if (createNew && body.confirm_new_purchase !== true) {
    const open = await Lead.findOne({ tenant_id: scope.tenantId, client_id: client._id, brand_id: conv.brand_id, stage_type: 'open' }).select('lead_no').lean();
    if (open) throw conflict(`${client.name || client.phone_e164} already has open lead ${open.lead_no}. Fill that one, or send confirm_new_purchase: true if this chat is a separate purchase.`, { code: 'open_lead_exists', lead_id: open._id, lead_no: open.lead_no });
  }

  const { rb, fill, messages, products, msg, texts, roles, shown, linked, link, draftName } = await readContext(scope.tenantId, conv);
  // where the last read of this chat stopped: later lines are marked NEW in the prompt
  const prev = await Extraction.findOne({ tenant_id: scope.tenantId, conversation_id: conv._id }).sort({ created_at: -1 }).select('stats created_at').lean();
  const readUpTo = prev && !full ? (prev.stats?.last_idx ?? messages.filter((m) => m.ts <= prev.created_at).at(-1)?.idx ?? null) : null;
  // a long chat is read in overlapping parts (a re-read: only the parts with new lines), never cut from the start
  const { parts, skipped } = chatParts(messages, readUpTo);
  const prompts = parts.map((p, i) => buildPrompt({
    rb, fill, client, lead: lead ?? { items: [], fields: {} }, products: shown, linked, messages: p, today: todayIso(), readUpTo,
    part: parts.length > 1 ? { n: i + 1, of: parts.length, from: p[0]?.idx, to: p.at(-1)?.idx } : null,
  }));
  // ai_read_at (what the sweep compares against) is set only when the read succeeds; a failure is recorded and retried later
  await Conversation.updateOne({ _id: conv._id }, { $set: { ai_read_tried_at: new Date() } });
  try {
    return await finishRead();
  } catch (e) {
    await Conversation.updateOne({ _id: conv._id }, { $set: { ai_read_error: String(e?.message ?? e).slice(0, 300) } });
    throw e;
  }

  async function finishRead() {
    const done = () => Conversation.updateOne({ _id: conv._id }, { $set: { ai_read_at: new Date(), ai_read_error: null, ...(readUpTo == null ? { backfill_round: readRound() } : {}) } });
    const answers = [];
    for (const p of prompts) {                                      // one part at a time (rate limits); a cut-off part fails the read
      const a = await complete(p);
      if (a.cutOff) throw new HttpError(502, 'The model\'s answer was cut off before it finished. Raise EXTRACT_MAX_TOKENS, or lower EXTRACT_MAX_CHARS', { code: 'llm_cut_off' });
      answers.push(a);
    }
    const text = answers.map((a) => a.text).join('\n---\n');
    const model = answers[0].model;
    const out = mergeAnswers(answers.map((a) => liftProducts(parseJson(a.text))), activeItems(lead ?? { items: [] }).length);
    if (!(lead?.items ?? []).some((i) => !i.removed_at)) linkedItem(out, link, linked);

    // a new lead gets its products now (via createLead, so its checks apply); an existing lead gets "Add product" suggestions
    const extra = [];
    // an automatic read only starts a lead when the chat gave something ("hi" does not)
    if (createNew && onlyIfFound && !out.new_items?.length && !out.suggestions?.length) { await done(); return null; }
    let addItems = null, warnings = [], created = false;
    if (createNew) {
      const ni = readNewItems(out, { products, msg, linked });
      extra.push(...ni.exceptions);
      const r = await createLead(scope, {
        brand_id: String(conv.brand_id), owner_id: body.owner_id, intake_method: 'Chat export', confirm_new_purchase: body.confirm_new_purchase,
        client: { phone: client.phone_e164, ...(client.name ? { name: client.name } : {}) },
        items: ni.items.map((i) => (i.product_id ? { product_id: String(i.product_id), quantity: i.quantity } : { product: i.product, quantity: i.quantity })),
      });
      lead = await getLead(scope, r.id);
      warnings = r.warnings; created = true;
    } else {
      const ni = readNewItems(out, { products, msg, linked });
      extra.push(...ni.exceptions);
      addItems = ni.items;
    }

    // validated against the lead as it is now, so a new lead's "item 1" exists
    const ctx = { rb, fill, client, lead, products, msg, texts, roles, addItems, draftName };
    const v = validateOutput(out, ctx);
    fallbackSuggestions(v, { fill, client, lead });
    const rows = coverage(fill, { rb, client, lead, keys: v.keys, exceptions: [...extra, ...v.exceptions] });
    // fields_offered counts the same rows as found + already_filled + not_found (item fields once per product)
    const stats = {
      messages_total: messages.length, messages_read: messages.length - skipped, truncated: skipped > 0 || prompts.some((p) => p.truncated),
      parts: prompts.length, last_idx: messages.at(-1)?.idx ?? null, fields_offered: rows.length,
      suggested: v.suggestions.length, exceptions: v.exceptions.length + extra.length,
      found: rows.filter((r) => r.state === 'suggested').length, already_filled: rows.filter((r) => r.state === 'filled').length,
      exception_fields: rows.filter((r) => r.state === 'exception').length, dropped: v.dropped, unmapped: v.exceptions.filter((e) => e.code === 'unmapped').length, unmapped_ignored: v.ignored, unmapped_routed: v.routed,
      full: readUpTo == null, confirmed: v.confirmed,                                         // full: the whole chat was read
      not_found: rows.filter((r) => r.state === 'not_found').map(({ field, label, item_id }) => ({ field, label, item_id })),
    };
    // a new run replaces the pending suggestions of earlier runs for this lead (they are marked dismissed, not deleted)
    await Extraction.updateMany({ tenant_id: scope.tenantId, lead_id: lead._id }, { $set: { 'suggestions.$[s].status': 'dismissed' } }, { arrayFilters: [{ 's.status': 'pending' }] });
    // a read of the whole chat: its open entries replace the older reads' (they no longer pile up)
    if (readUpTo == null) await Extraction.updateMany({ tenant_id: scope.tenantId, conversation_id: conv._id }, { $set: { 'exceptions.$[e].status': 'reprocessed' } }, { arrayFilters: [{ 'e.status': { $in: ['open', null] } }] });
    // a long chat with nothing found: keep what the model said, to tell "nothing to find" from a broken answer
    const empty = !v.suggestions.length && messages.length >= 20;
    if (empty) console.log(`extraction: nothing found in a ${messages.length}-message chat (${conv._id}); model said: ${String(text).slice(0, 300)}`);
    const ex = await Extraction.create({
      tenant_id: scope.tenantId, brand_id: conv.brand_id, lead_id: lead._id, conversation_id: conv._id, model, requested_by: scope.user._id,
      stats, suggestions: v.suggestions, exceptions: [...extra, ...v.exceptions], raw_output: empty ? String(text).slice(0, 4000) : null,
    });
    await done();
    try { await linkLead(scope, conv._id, { lead_id: String(lead._id), note: 'Read by the model' }); }
    catch (e) { if (e.status !== 409) throw e; }                                                          // already linked
    const payLink = messages.find((m) => m.role === 'staff' && PAY_LINK.test(m.text ?? ''));
    if (payLink && !lead.chat_payment_link_at) await markChatPaymentLink(scope, lead._id, payLink._id);
    return { ...extractionDto(ex), lead: { id: lead._id, lead_no: lead.lead_no, created }, warnings };
  }
}

// The chat said nothing: the country from the customer's phone, and "Website" as the source, offered for a person to click
// (derived + a note: never auto-accepted). Only when the lead has no value and the model suggested none.
export function fallbackSuggestions(v, { fill, client, lead }) {
  const offer = (field, value, note) => {
    const def = fill.get(field)?.def;
    if (!def || value == null || lead.fields?.[field] || v.suggestions.some((s) => s.scope === 'lead' && s.field === field)) return;
    v.suggestions.push({ scope: 'lead', field, label: def.label, type: def.type, item_id: null, value, previous: null, confidence: 0.5,
      evidence: null, evidence_type: 'paraphrase', derived: true, note, source_message_id: null });
    v.keys.add(`lead|${field}|`);
  };
  offer('country', client?.country || parsePhone(client?.phone_e164)?.country, "From the customer's phone number");
  offer('lead_source', 'Website', 'The chat does not say where the customer came from: Website for now');
}

// no product from the model and none on the lead: the chat's first product link names it
function linkedItem(out, link, linked) {
  if (!link || out.new_items?.length) return;
  const known = linked.find((p) => String(p.handle).toLowerCase() === link.handle);
  out.new_items = [{ product: known?.name ?? link.name, sku: known?.sku ?? null, quantity: 1, message: link.idx, confidence: 0.95, evidence: `product link: /products/${link.handle}` }];
}

// WhatsApp Web's "copy" puts the time first ([10:30 am, 11/12/2026] Name: text); the export puts the date first
const webCopy = (t) => t.replace(/^\[(\d{1,2}:\d{2}(?::\d{2})?\s?(?:[ap]\.?m\.?)?),\s*(\d{1,2}[/.]\d{1,2}[/.]\d{2,4})\]/gim, '[$2, $1]');

/**
 * The New lead form's "Fill the form": pasted messages read with the same prompt and checks as a chat, on an empty lead.
 * Nothing is saved; the answer is suggestions for the form. Text that is not a chat counts as one message from the customer.
 */
export async function readDraft(scope, body = {}) {
  const brandId = id(body.brand_id, 'brand_id');
  if (!scope.canSeeBrand(brandId)) throw notFound('Brand');
  const text = str(body.text, 'Chat', { required: true, max: 200000 });
  const [brand, accounts] = await Promise.all([Brand.findOne({ _id: brandId, tenant_id: scope.tenantId }).select('name').lean(), WhatsappAccount.find({ brand_id: brandId }).select('display_name').lean()]);
  if (!brand) throw notFound('Brand');
  const parsed = parseWhatsApp(webCopy(text), { staffNames: [brand.name, ...accounts.map((a) => a.display_name)].filter(Boolean) }).messages;
  const now = new Date();
  const messages = (parsed.length ? parsed : [{ sender: 'Customer', role: 'customer', text: text.trim() }])
    .map((m, idx) => ({ _id: idx, idx, ts: m.ts ? localToDate(m.ts) : now, sender: m.sender, role: m.role, text: m.text, media: m.media ?? null }));
  const ctx = await readContext(scope.tenantId, { brand_id: brandId }, messages);
  const lead = { items: [], fields: {} };
  const { parts } = chatParts(messages);
  const answers = [];
  for (const [i, p] of parts.entries()) {
    const a = await complete(buildPrompt({ rb: ctx.rb, fill: ctx.fill, client: {}, lead, products: ctx.shown, linked: ctx.linked, messages: p, today: todayIso(),
      part: parts.length > 1 ? { n: i + 1, of: parts.length, from: p[0].idx, to: p.at(-1).idx } : null }));
    if (a.cutOff) throw new HttpError(502, 'The model\'s answer was cut off before it finished. Paste a shorter part of the chat', { code: 'llm_cut_off' });
    answers.push(a);
  }
  const out = mergeAnswers(answers.map((a) => liftProducts(parseJson(a.text))), 0);
  linkedItem(out, ctx.link, ctx.linked);
  const v = validateOutput(out, { ...ctx, client: {}, lead, addItems: readNewItems(out, ctx).items });
  const who = parsed.find((m) => m.role === 'customer')?.sender;
  return {
    suggestions: v.suggestions.map(({ scope: sc, field, label, type, value, confidence, evidence, note }) => ({ scope: sc, field, label, type, value, confidence, evidence, note })),
    customer: { phone: looksLikePhone(who) ? phoneFromLabel(who)?.e164 ?? null : null, name: who && !looksLikePhone(who) ? who : null },
    customer_wrote: messages.some((m) => m.role === 'customer'),
  };
}

// another brand's run answers 404
async function loadExtraction(scope, extractionId) {
  const ex = await Extraction.findOne({ _id: id(extractionId, 'extraction id'), tenant_id: scope.tenantId });
  if (!ex || !scope.canSeeBrand(ex.brand_id)) throw notFound('Extraction');
  return ex;
}

// One suggestion as a PATCH /leads/:id body, so updateLead gives version check, audit, gap recount and undo.
export function editFor(s) {
  switch (s.scope) {
    case 'client': return { client: { [CLIENT_PATHS[s.field]]: s.value } };
    case 'lead': return { fields: { [s.field]: s.value } };
    // the product with the values the chat gave for it (measurements etc.), all checked by updateLead
    case 'new_item': return { items: [{ ...(s.value.product_id ? { product_id: s.value.product_id } : { product: s.value.product }), quantity: s.value.quantity,
      ...(s.value.wearer ? { wearer: s.value.wearer } : {}), ...(s.value.unit_price != null ? { unit_price: s.value.unit_price } : {}), ...(s.value.fields ? { fields: s.value.fields } : {}) }] };
    // item: quantity / wearer / unit_price sit on the item itself, everything else in item.fields
    default: return ATTR[s.field]
      ? { items: [{ id: String(s.item_id), [s.field]: s.value }] }
      : { items: [{ id: String(s.item_id), fields: { [s.field]: s.value } }] };
  }
}

const blank = (v) => v == null || (Array.isArray(v) ? !v.length : String(v).trim() === '');
// what the lead (or its client / item) holds now for a suggestion's field
async function currentValue(lead, s) {
  if (s.scope === 'lead') return lead.fields?.[s.field];
  if (s.scope === 'client') return (await Client.findById(lead.client_id).lean())?.[CLIENT_PATHS[s.field]];
  const item = (lead.items ?? []).find((i) => String(i._id) === String(s.item_id));
  return ATTR[s.field] ? item?.[s.field] : item?.fields?.[s.field];
}

/**
 * Accept or dismiss a run's pending suggestions (body.suggestion_ids, or all). Each accept is its own updateLead with a
 * fresh version; one that no longer applies is marked failed and the rest still go through.
 */
export async function decide(scope, extractionId, body, action, { auto = false } = {}) {   // auto: the automatic pass
  const ex = await loadExtraction(scope, extractionId);
  const want = ids(body?.suggestion_ids, 'suggestion_ids');
  const pending = ex.suggestions.filter((s) => s.status === 'pending' && (!want || want.some((w) => w.equals(s._id))));
  if (!pending.length) throw badRequest('Nothing pending to decide');
  let applied = 0, failed = 0, clientChanged = false;
  for (const s of pending) {
    if (action === 'dismiss') { s.decided_by = scope.user._id; s.decided_at = new Date(); s.status = 'dismissed'; continue; }
    try {
      const lead = await getLead(scope, ex.lead_id);                                                     // fresh version for each edit
      if (auto && s.scope !== 'new_item' && !blank(await currentValue(lead, s))) continue;               // filled since the read: a person decides
      s.decided_by = scope.user._id; s.decided_at = new Date(); s.auto = auto;
      const had = s.scope === 'new_item' ? new Set((lead.items ?? []).map((i) => String(i._id))) : null;
      s.before = s.scope === 'new_item' ? null : (await currentValue(lead, s)) ?? null;
      await updateLead(scope, lead._id, {
        version: lead.version, ...editFor(s), source: 'chat', source_message_id: s.source_message_id ? String(s.source_message_id) : undefined,
        reason: 'Accepted from a chat suggestion',
      });
      if (had) s.created_item_id = (await getLead(scope, lead._id)).items.find((i) => !had.has(String(i._id)))?._id ?? null;
      s.status = 'accepted'; applied++;
      if (s.scope === 'client') clientChanged = true;
    } catch (e) { s.status = 'failed'; s.error = e.message; failed++; }
  }
  await ex.save();
  // a client detail (email, city ...) can change the gaps of the client's other open leads too
  if (clientChanged) await recountLeads(scope.tenantId, { client_id: (await getLead(scope, ex.lead_id)).client_id });
  return { ...extractionDto(ex), applied, failed };
}

/**
 * Undo: put the named suggestions back to pending. A dismissed one just reopens. An accepted one (by this person, not the
 * automatic pass) gets the lead's earlier value back, or its added product removed, but only while the lead still holds
 * what the accept wrote: anything changed since stays as it is and is reported as failed.
 */
export async function revert(scope, extractionId, body) {
  const ex = await loadExtraction(scope, extractionId);
  const want = ids(body?.suggestion_ids, 'suggestion_ids');
  if (!want?.length) throw badRequest('suggestion_ids is required');
  let reverted = 0, failed = 0, clientChanged = false;
  for (const s of ex.suggestions.filter((x) => want.some((w) => w.equals(x._id)))) {
    if (s.status === 'accepted') {
      if (s.auto || String(s.decided_by) !== String(scope.user._id)) { failed++; continue; }
      try {
        const lead = await getLead(scope, ex.lead_id);
        let edit;
        if (s.scope === 'new_item') {
          if (!s.created_item_id || !lead.items.some((i) => String(i._id) === String(s.created_item_id) && !i.removed_at)) { failed++; continue; }
          edit = { items: [{ id: String(s.created_item_id), remove: true }] };
        } else {
          if (!same(await currentValue(lead, s), s.value)) { failed++; continue; }
          edit = editFor({ scope: s.scope, field: s.field, item_id: s.item_id, value: s.before ?? null });
        }
        await updateLead(scope, lead._id, { version: lead.version, ...edit, reason: 'Undo of an accepted chat suggestion' });
        if (s.scope === 'client') clientChanged = true;
      } catch { failed++; continue; }
    } else if (s.status !== 'dismissed') continue;
    Object.assign(s, { status: 'pending', decided_by: null, decided_at: null, before: undefined, created_item_id: null });
    reverted++;
  }
  await ex.save();
  if (clientChanged) await recountLeads(scope.tenantId, { client_id: (await getLead(scope, ex.lead_id)).client_id });
  return { ...extractionDto(ex), reverted, failed };
}
