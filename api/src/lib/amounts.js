// Reading money and body measurements the way people write them in chats. Pure (no database), unit tested in tests/amounts.test.js.
//
// Why this exists: the AI is told to answer in plain numbers (prompt: rupees, inches), but models slip ("2.5 lakh", "70k", "5'4"").
// A wrong number here is worse than a refused one (a quote of ₹2,500 instead of ₹2,50,000 looks fine on screen), so the rule
// is: understand the clear cases exactly, and return null for anything ambiguous so the normal check refuses it with a message.
// A person reviews every value before it is saved, so a refusal costs one click, a wrong number could cost a customer.

export const CM_PER_IN = 2.54;
const quarter = (n) => Math.round(n * 4) / 4;      // tailors work in quarter inches (spec A11)

// Indian and international ways to say a multiple. "m" alone is left out on purpose: it could mean metres or minutes.
const MULTIPLIER = { crore: 1e7, crores: 1e7, cr: 1e7, lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, l: 1e5, thousand: 1e3, k: 1e3, million: 1e6, mn: 1e6 };

// The currency is read from the amount itself, never from where the lead is: "$12200" is USD, a rupee sign / "Rs" / "rupees" is
// INR, "£950" GBP, "€80" EUR, "AED 900" AED. A price can be in dollars or rupees whatever the customer's country is.
// (The symbols are the currencies in the `currency` field's list in catalogue.js.)
const CURRENCIES = [
  ['INR', /₹|\brs\.?|\binr\b|\brupees?\b/i],
  ['USD', /\bus\$|\$|\busd\b|\bdollars?\b/i],
  ['GBP', /£|\bgbp\b|\bpounds?\b/i],
  ['EUR', /€|\beur\b|\beuros?\b/i],
  ['AED', /\baed\b|\bdirhams?\b/i],
];
// words and marks that may sit around an amount: stripped before the number is read
const NOISE = /₹|\bus\$|\$|£|€|\brs\.?|\binr\b|\busd\b|\bgbp\b|\beur\b|\baed\b|\brupees?\b|\bdollars?\b|\bpounds?\b|\beuros?\b|\bdirhams?\b|\bapprox\.?\b|\baround\b|\babout\b|\bonly\b|\/-|~/gi;

/**
 * Which currency does an amount say it is in? 'INR' | 'USD' | 'GBP' | 'EUR' | 'AED', or null when it names none
 * ("2.5 lakh", 250000) or names two ("$100 or ₹8000"): then nothing is assumed.
 */
export function detectCurrency(v) {
  if (typeof v !== 'string') return null;
  const found = CURRENCIES.filter(([, re]) => re.test(v)).map(([code]) => code);
  return found.length === 1 ? found[0] : null;
}

/**
 * An amount as written -> a number in the MAJOR unit (rupees, dollars), or null when it cannot be read with certainty.
 *   250000, "2,45,000", "₹2.5 lakh", "2.5L", "70k", "1.2 cr", "Rs. 85,000/-"  -> a number
 *   "2-3 lakh" (a range), "two lakh" (words), "", "abc"                       -> null (a range belongs in budget_min / budget_max)
 */
export function parseAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  const s = String(v ?? '').toLowerCase().replace(NOISE, ' ').replace(/,/g, '').replace(/\s+/g, ' ').trim();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)?$/);
  if (!m) return null;
  const mult = m[2] === undefined ? 1 : MULTIPLIER[m[2]];
  if (mult === undefined) return null;               // an unknown word after the number: do not guess
  // multiply in whole paise so 1.8 lakh is exactly 180000, not 180000.00000000003
  return Math.round(Number(m[1]) * mult * 100) / 100;
}

/** Major unit -> the stored smallest unit (paise / cents). Unreadable values come back untouched so the normal parsing refuses them. */
export function toMinorUnits(v) {
  const n = parseAmount(v);
  return n === null ? v : Math.round(n * 100);
}

/**
 * A body measurement as written -> inches (rounded to a quarter inch when it had to be converted), or null when unreadable.
 *   28, "28", "28 in", `28"`, "28.5 inches", "28 1/2", "28-1/2"   inches as given
 *   "71 cm", "710 mm"                                              converted
 *   `5'4"`, "5 ft 6 in", "5 feet"                                  feet and inches (heights)
 * A bare number is taken as inches (the unit of every measurement field). The field's own limits (e.g. waist 18 to 70) then
 * refuse a centimetre value written without its unit (a "71" waist is 71 inches: out of range), so it is never saved silently wrong.
 */
export function parseInches(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v ?? '').toLowerCase().trim();
  let m;
  if ((m = s.match(/^(\d+(?:\.\d+)?)\s*cm$/))) return quarter(Number(m[1]) / CM_PER_IN);
  if ((m = s.match(/^(\d+(?:\.\d+)?)\s*mm$/))) return quarter(Number(m[1]) / (CM_PER_IN * 10));
  if ((m = s.match(/^(\d+)\s*(?:ft|feet|foot|')\s*(?:(\d+(?:\.\d+)?)\s*(?:in|inch|inches|")?)?$/))) return Number(m[1]) * 12 + Number(m[2] ?? 0);
  if ((m = s.match(/^(?:(\d+)[\s-]+)?(\d+)\/(\d+)\s*(?:in|inch|inches|")?$/)) && Number(m[3]) !== 0) return Number(m[1] ?? 0) + Number(m[2]) / Number(m[3]);
  if ((m = s.match(/^(\d+(?:\.\d+)?)\s*(?:in|inch|inches|")?$/))) return Number(m[1]);
  return null;
}
