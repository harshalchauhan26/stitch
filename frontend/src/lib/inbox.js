import { fullDate, inr, label as keyLabel, phone } from './format.js';

// Shared by the Inbox and Home: who a customer is, the one status a chat shows, and what to ask for a missing field.

// Country from the phone code, for a customer with no name yet: "Customer · India" with IN in the avatar. The number
// itself is never the main line (it goes on the line under it).
const CODES = [['91', 'India', 'IN'], ['971', 'UAE', 'AE'], ['974', 'Qatar', 'QA'], ['966', 'Saudi Arabia', 'SA'], ['965', 'Kuwait', 'KW'], ['968', 'Oman', 'OM'], ['973', 'Bahrain', 'BH'],
  ['977', 'Nepal', 'NP'], ['880', 'Bangladesh', 'BD'], ['852', 'Hong Kong', 'HK'], ['94', 'Sri Lanka', 'LK'], ['65', 'Singapore', 'SG'], ['61', 'Australia', 'AU'],
  ['64', 'New Zealand', 'NZ'], ['60', 'Malaysia', 'MY'], ['44', 'UK', 'GB'], ['49', 'Germany', 'DE'], ['33', 'France', 'FR'], ['27', 'South Africa', 'ZA'], ['1', 'USA / Canada', 'US']];
const countryOf = (p = '') => { const d = String(p ?? '').replace(/\D/g, ''); return d ? CODES.find(([c]) => d.startsWith(c)) ?? null : null; };
/**
 * Who a customer is: their name (the client name, else the WhatsApp profile name, which is stored as the name), else
 * "Customer · <city or country>". generic: no name yet, so show the number on the line under it. A profile with no name
 * gives the number as the name: that counts as no name.
 */
export function who(client) {
  if (client?.name && !/^[+\d\s()-]+$/.test(client.name)) return { name: client.name, generic: false };
  const c = countryOf(client?.phone);
  if (client?.city) return { name: `Customer · ${client.city}`, label: c?.[2], generic: true };
  if (c) return { name: `Customer · ${c[1]}`, label: c[2], generic: true };
  return { name: 'Customer', generic: true };
}

/** The one status pill a chat shows; any status puts it under "Needs you". */
export function status(r) {
  if (r.pending) return ['details', `${r.pending} to add`];
  if (r.needs_reply) return ['reply', 'Needs a reply'];
  if (r.lead?.store_visit === 'Requested') return ['ok', 'Store visit'];
  if (r.lead?.stage_type === 'open' && (r.lead.open_gap_count || r.lead.blocking_gap_count)) return ['missing', 'Missing info'];
  return null;
}

// the main details, shown first on a lead as the ones to fill (country, lead source and customer type also go to GMS)
export const MAIN_FIELDS = [['lead', 'country'], ['lead', 'lead_source'], ['lead', 'next_followup_date'], ['client', 'customer_type'], ['lead', 'payment_link_sent'], ['lead', 'notes']];
const WHEN = ['event_date', 'delivery_deadline', 'needed_by', 'return_date'];
// filled in by the brand, not asked of the customer: no Ask button, no quick reply
export const BRAND_SIDE = ['lead_source', 'next_followup_date', 'whatsapp_consent', 'customer_type', 'notes', 'quote_status', 'quote_amount', 'payment_link_sent',
  'fabric_swatches_sent', 'promised_ship_date', 'payment_mode', 'transaction_id', 'payment_received_date', 'design_approval_status', 'alterations_included', 'advance_amount',
  'priority', 'tags', 'karigar_slot_until', 'order_number', 'link_expiry', 'quote_validity', 'shipping_cost', 'duty_estimate', 'surcharge', 'customisation_notes'];

/** What to ask for one missing field: the chip text and the message it puts in the reply box. */
export function ask(gap, def, measures) {
  const l = (gap.label ?? '').toLowerCase();
  if (WHEN.includes(gap.field)) return { key: 'when', chip: 'Ask when they need it', text: 'Could you let us know by when you need it?' };
  if (BRAND_SIDE.includes(gap.field)) return null;
  if (gap.field === 'city') return { key: 'city', chip: 'Ask for city', text: 'Which city are you in?' };
  if (gap.field === 'client_name') return { key: 'name', chip: 'Ask their name', text: 'May I know your name, please?' };
  if (gap.field === 'country') return { key: 'country', chip: 'Ask for country', text: 'Which country should we deliver to?' };
  if (def?.unit) return { key: 'measure', chip: 'Send measurement form', text: `Could you share your measurements? We need: ${measures.join(', ')}.` };
  if (gap.scope === 'client') return { key: gap.field, chip: `Ask for ${l}`, text: `Could you share your ${l}?` };
  return { key: `${gap.field}:${gap.item_id ?? ''}`, chip: `Ask for ${l}`, text: gap.scope === 'item' ? `Could you tell us the ${l} you'd like?` : `Could you tell us the ${l}?` };
}

/** Why a lead was marked lost: the Mark lost menu on the Inbox panel and the Order page. */
export const LOST_REASONS = ['Price', 'Timeline', 'Chose competitor', 'No response', 'Other'];
/** Stitch cannot send WhatsApp messages itself: this opens WhatsApp with the message written, on this device's account. */
export const openWhatsApp = (to, text) => window.open(`https://wa.me/${(to ?? '').replace(/\D/g, '')}?text=${encodeURIComponent(text)}`, '_blank', 'noopener');

/** A field value as text; null when empty. */
export const fmt = (type, v) => (v == null || v === '' ? null : type === 'currency' ? inr(v) : type === 'date' ? fullDate(v)
  : Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : typeof v === 'object' ? JSON.stringify(v) : String(v));
export const ITEM_TYPE = { unit_price: 'currency', quantity: 'number' };
/** A chat suggestion's value as text; a new product shows its price, quantity and details. */
export const showSugg = (s) => (s.scope === 'new_item'
  ? [s.value.unit_price != null && inr(s.value.unit_price), (s.value.quantity ?? 1) > 1 && `× ${s.value.quantity}`, ...Object.entries(s.value.fields ?? {}).map(([k, v]) => `${keyLabel(k).toLowerCase()} ${v}`)].filter(Boolean).join(' · ') || `× ${s.value.quantity ?? 1}`
  : fmt(s.type ?? ITEM_TYPE[s.field], s.value));
