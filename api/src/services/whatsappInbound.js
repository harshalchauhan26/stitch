// Live WhatsApp webhooks (Meta Cloud API or PayPerWA) -> the same conversations and messages a chat upload creates.
// The route stores each raw call in wa_inbound and answers 200 at once; drainInbound() processes them one at a time, oldest
// first, so message numbers never clash. Unknown numbers stay "unmatched" for a retry. Messages are deduped by wamid.
import crypto from 'node:crypto';
import { Brand, Client, Conversation, Extraction, Lead, Message, QaRun, User, WaInbound, WhatsappAccount } from '../models/index.js';
import { CUSTOMER_ONLY, decide, extractFromChat, fieldKey, fieldNamed, isVisit, measuresOf, NEVER_AUTO_ACCEPT, readRound, trustOf } from './extraction.js';
import { NO_KEY, llmReady, primaryModel } from './llm.js';
import { openEntries } from './attention.js';
import { loadBrandRules } from './rules.js';
import { verify } from '../lib/auditVerify.js';
import { alertAdmins, resolveAlerts } from './alerts.js';
import { chatSettings } from './chatSettings.js';
import { loadScope } from './scope.js';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const digits = (v) => String(v ?? '').replace(/\D/g, '');
const e164 = (v) => (digits(v) ? `+${digits(v)}` : null);

// ---------------------------------------------------------------- reading one WhatsApp message

// A WhatsApp message -> { text, media }, or null for reactions, system notices and unsupported types. Media is not downloaded.
export function readContent(m) {
  switch (m?.type) {
    case 'text': return { text: m.text?.body ?? '', media: null };
    case 'image': case 'video': case 'document': case 'sticker':
      return { text: m[m.type]?.caption ?? (m.type === 'document' ? m.document?.filename ?? '' : ''), media: m.type };
    case 'audio': return { text: '', media: m.audio?.voice ? 'voice note' : 'audio' };
    case 'location': return { text: `Location: ${[m.location?.name, m.location?.address].filter(Boolean).join(', ') || `${m.location?.latitude}, ${m.location?.longitude}`}`, media: null };
    case 'contacts': return { text: `Shared contact: ${(m.contacts ?? []).map((c) => c.name?.formatted_name).filter(Boolean).join(', ')}`, media: null };
    case 'button': return { text: m.button?.text ?? '', media: null };
    case 'interactive': return { text: m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '', media: null };
    default: return null;
  }
}

/**
 * One Meta webhook call -> { messages, ignored }. Reads the fields messages (customer), smb_message_echoes (staff replies
 * from the phone) and history (past chats, sent once after onboarding); everything else is counted in `ignored`.
 */
export function flatten(payload) {
  const out = [], ignored = {};
  const skip = (why) => { ignored[why] = (ignored[why] ?? 0) + 1; };
  for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) {
    for (const ch of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = ch?.value ?? {};
      const business = e164(v.metadata?.display_phone_number);
      const phoneNumberId = v.metadata?.phone_number_id ? String(v.metadata.phone_number_id) : null;
      const push = (m, role, customer, customerName, history = false) => {
        const c = readContent(m);
        if (!c) return skip(`type:${m?.type ?? 'none'}`);
        if (!m.id || !customer) return skip('incomplete');
        out.push({ business, phoneNumberId, customer, customerName: customerName ?? null, wamid: String(m.id), ts: new Date(Number(m.timestamp) * 1000 || Date.now()), role, ...c, history });
      };
      if (ch.field === 'messages') {
        const names = new Map((v.contacts ?? []).map((c) => [digits(c.wa_id), c.profile?.name]));
        for (const m of v.messages ?? []) push(m, 'customer', e164(m.from), names.get(digits(m.from)));
        if (v.statuses?.length) skip('statuses');
      } else if (ch.field === 'smb_message_echoes') {
        for (const m of v.message_echoes ?? []) push(m, 'staff', e164(m.to));
      } else if (ch.field === 'history') {
        for (const chunk of v.history ?? []) {
          for (const thread of chunk.threads ?? []) {
            const customer = e164(thread.id);
            for (const m of thread.messages ?? []) {
              // in a thread, a message from the business number is the team's; anything else is the customer's
              const fromBusiness = business && e164(m.from) === business;
              push(m, fromBusiness ? 'staff' : 'customer', customer, null, true);
            }
          }
        }
      } else skip(`field:${ch?.field ?? 'none'}`);
    }
  }
  return { messages: out, ignored };
}

// ---------------------------------------------------------------- PayPerWA's format

// ISO text, or a number in seconds or milliseconds; the first usable value wins, else now
function firstDate(...vals) {
  for (const v of vals) {
    if (v === null || v === undefined || v === '') continue;
    const n = Number(v);
    const d = new Date(Number.isNaN(n) ? v : (n < 1e12 ? n * 1000 : n));
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}
const bodyText = (c) => (typeof c === 'string' ? c : String(c?.text ?? c?.body ?? c?.caption ?? ''));
const PHONE_REPLY = '[reply typed on the phone, text not available]';

/**
 * PayPerWA's webhook { event, timestamp, data } (https://payperwa.com/docs#webhooks) in flatten()'s shape, plus channelId.
 *   message.received -> customer; message.sent with sentFrom whatsapp_app -> staff reply typed on the phone; rest ignored.
 */
export function flattenPayPerWA(payload) {
  const out = [], ignored = {};
  const skip = (why) => { ignored[why] = (ignored[why] ?? 0) + 1; };
  const event = payload?.event;
  const d = payload?.data && typeof payload.data === 'object' ? payload.data : {};
  const push = (customer, customerName, role, text, media, ts) => {
    if (!d.wamid || !customer) return skip('incomplete');
    out.push({ business: null, phoneNumberId: null, channelId: d.channelId ? String(d.channelId) : null, customer, customerName: customerName ?? null,
      wamid: String(d.wamid), ts, role, text, media, history: false, byCustomer: !d.channelId });   // no channel (a reply typed on the phone): matched by the customer
  };
  if (event === 'message.received') {
    const type = d.type || 'text';
    const media = type === 'text' ? null : type;
    // media arrives with its WhatsApp media id as "content" (a bare long number): drop it so the AI never reads it as an amount
    const raw = bodyText(d.content), text = media && /^\d{10,}$/.test(raw.trim()) ? '' : raw;
    if (!text && !media) return { messages: out, ignored: { ...ignored, 'empty': 1 } };
    push(e164(d.from), d.contactName, 'customer', text, media, firstDate(d.timestamp, d.receivedAt, payload.timestamp));
  } else if (event === 'message.sent' && d.sentFrom === 'whatsapp_app') {
    push(e164(d.contactPhone), null, 'staff', bodyText(d.text ?? d.caption ?? d.content) || PHONE_REPLY, null, firstDate(d.sentAt, d.timestamp, payload.timestamp));
  } else skip(`event:${event ?? 'none'}`);
  return { messages: out, ignored };
}

/**
 * X-PayPerWA-Signature = "sha256=" + hex HMAC-SHA256 of the RAW body, keyed with the whole secret ("whsec_" included).
 * PAYPERWA_WEBHOOK_SECRET must be set, or everything is refused. Returns null when allowed, else the reason.
 */
export function checkPayPerWA({ rawBody, signature }, env = process.env) {
  // comma separated: one secret per PayPerWA account
  const secrets = String(env.PAYPERWA_WEBHOOK_SECRET ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!secrets.length) return 'not_configured';
  return secrets.some((x) => signatureOk(rawBody, signature, x)) ? null : 'bad_signature';
}

export const signatureOk = (rawBody, signature, secret) => safeEqual(signature, `sha256=${crypto.createHmac('sha256', secret).update(rawBody ?? Buffer.alloc(0)).digest('hex')}`);

// ---------------------------------------------------------------- storing

// The webhook knows no tenant: a key matching more than one account matches NONE, so a call never lands in the wrong tenant.
async function only(filter) {
  const found = await WhatsappAccount.find({ ...filter, active: true }).limit(2).lean();
  return found.length === 1 ? found[0] : null;
}

// PayPerWA's message.sent has no channelId, only the customer: it goes to the PayPerWA number this customer last chatted with.
// No chat yet: placed on the only linked PayPerWA number if there is exactly one, else it waits. Multi-tenant customers match nothing.
// Limitation: a customer talking to two of our brands at once gets the reply on the most recent chat.
async function findAccountByCustomer(customer) {
  const clients = await Client.find({ phone_e164: customer }).select('_id tenant_id').lean();
  if (new Set(clients.map((c) => String(c.tenant_id))).size > 1) return null;
  if (clients.length) {
    const accIds = (await WhatsappAccount.find({ tenant_id: clients[0].tenant_id, payperwa_channel_id: { $type: 'string' }, active: true }).select('_id').lean()).map((a) => a._id);
    const conv = await Conversation.findOne({ client_id: { $in: clients.map((c) => c._id) }, whatsapp_account_id: { $in: accIds }, status: { $ne: 'archived' } })
      .sort({ last_msg_at: -1 }).select('whatsapp_account_id').lean();
    if (conv) return WhatsappAccount.findById(conv.whatsapp_account_id).lean();
  }
  return only({ payperwa_channel_id: { $type: 'string' } });
}

// PayPerWA channelId, else Meta's phone_number_id (stable), else the display number (then its id is remembered).
// A PayPerWA phone reply has none of these and is matched by its customer.
async function findAccount(phoneNumberId, business, channelId, customer) {
  if (channelId) return only({ payperwa_channel_id: channelId });
  if (!phoneNumberId && !business) return customer ? findAccountByCustomer(customer) : null;
  let acc = phoneNumberId ? await only({ wa_phone_number_id: phoneNumberId }) : null;
  if (!acc && business) {
    acc = await only({ phone_e164: business });
    if (acc && phoneNumberId && !acc.wa_phone_number_id) await WhatsappAccount.updateOne({ _id: acc._id }, { $set: { wa_phone_number_id: phoneNumberId } });
  }
  return acc;
}

// A WhatsApp profile name only fills an empty name, never replaces one a person typed.
// wrote: the customer messaged the brand, which is their consent to WhatsApp (only ever fills "Unknown", never overrides "No")
async function findClient(tenantId, phone, name, wrote = false) {
  const c = await Client.findOne({ tenant_id: tenantId, phone_e164: phone });
  if (c) {
    if (!c.name && name) c.name = name;
    if (wrote && c.whatsapp_consent === 'Unknown') c.whatsapp_consent = 'Yes';
    if (c.isModified()) await c.save();
    return c;
  }
  try {
    return await Client.create({ tenant_id: tenantId, phone_e164: phone, ...(name ? { name } : {}), ...(wrote ? { whatsapp_consent: 'Yes' } : {}) });
  } catch (e) {
    if (e?.code === 11000) return Client.findOne({ tenant_id: tenantId, phone_e164: phone });   // created meanwhile
    throw e;
  }
}

// One conversation per brand number and customer, the same one a chat upload appends to
async function findConversation(acc, client) {
  const c = await Conversation.findOne({ tenant_id: acc.tenant_id, whatsapp_account_id: acc._id, client_id: client._id, status: { $ne: 'archived' } }).lean();
  if (c) return c;
  return (await Conversation.create({
    tenant_id: acc.tenant_id, whatsapp_account_id: acc._id, brand_id: acc.brand_id, client_id: client._id,
    source: 'whatsapp', file_name: null, content_hash: `whatsapp:${acc._id}:${client._id}`,
  })).toObject();
}

/**
 * Renumbers a chat by time when older messages (history) arrive late. Two passes (negative first) keep the unique
 * (conversation, idx) index happy. Safe because suggestions point at message ids, not numbers.
 */
async function renumber(conversationId) {
  const all = await Message.find({ conversation_id: conversationId }).sort({ ts: 1, _id: 1 }).select('_id idx').lean();
  const moves = all.map((m, i) => ({ _id: m._id, from: m.idx, to: i })).filter((m) => m.from !== m.to);
  if (!moves.length) return;
  await Message.bulkWrite(moves.map((m) => ({ updateOne: { filter: { _id: m._id }, update: { $set: { idx: -1 - m.to } } } })));
  await Message.bulkWrite(moves.map((m) => ({ updateOne: { filter: { _id: m._id }, update: { $set: { idx: m.to } } } })));
}

async function refreshCounts(conversationId) {
  const [a] = await Message.aggregate([
    { $match: { conversation_id: conversationId } },
    { $group: { _id: null, n: { $sum: 1 }, c: { $sum: { $cond: [{ $eq: ['$role', 'customer'] }, 1, 0] } }, first: { $min: '$ts' }, last: { $max: '$ts' }, lastC: { $max: { $cond: [{ $eq: ['$role', 'customer'] }, '$ts', null] } } } },
  ]);
  const m = await Message.findOne({ conversation_id: conversationId }).sort({ idx: -1 }).select('text media role').lean();
  await Conversation.updateOne({ _id: conversationId }, { $set: { message_count: a?.n ?? 0, customer_message_count: a?.c ?? 0, first_msg_at: a?.first ?? null, last_msg_at: a?.last ?? null, last_customer_msg_at: a?.lastC ?? null,
    last_message: m ? { text: m.text ?? null, media: m.media ?? null, role: m.role } : null } });
}

const pushConv = (summary, conv) => { const id = String(conv._id); if (!summary.conversations.includes(id)) summary.conversations.push(id); };

/** One stored webhook call -> messages. Returns { status, tenant_id, summary } for its wa_inbound row. */
export async function processPayload(payload, placeOn = null) {
  const { messages, ignored } = typeof payload?.event === 'string' ? flattenPayPerWA(payload) : flatten(payload);   // PayPerWA's calls have an event name, Meta's do not
  const summary = { stored: 0, repeats: 0, ignored, unmatched_numbers: [], unmatched_channels: [], conversations: [] };
  if (!messages.length) return { status: 'processed', tenant_id: null, summary };

  let tenantId = null, matched = 0;
  const touched = new Map();                                // conversation id -> needs renumbering
  const toRead = new Set();
  for (const m of messages) {
    const acc = placeOn && !m.channelId ? placeOn : await findAccount(m.phoneNumberId, m.business, m.channelId, m.byCustomer ? m.customer : null);   // placeOn: put here by an admin
    if (!acc) {
      if (m.channelId) { if (!summary.unmatched_channels.includes(m.channelId)) summary.unmatched_channels.push(m.channelId); }
      else if (!summary.unmatched_numbers.includes(m.business ?? m.customer)) summary.unmatched_numbers.push(m.business ?? m.customer);
      continue;
    }
    matched++; tenantId = acc.tenant_id;
    const client = await findClient(acc.tenant_id, m.customer, m.role === 'customer' ? m.customerName : null, m.role === 'customer');
    const conv = await findConversation(acc, client);
    const hash = sha(`wa:${m.wamid}`);
    if (await Message.exists({ conversation_id: conv._id, msg_hash: hash })) { summary.repeats++; pushConv(summary, conv); continue; }
    const brand = m.role === 'staff' ? await Brand.findById(acc.brand_id).select('name').lean() : null;
    const last = await Message.findOne({ conversation_id: conv._id }).sort({ idx: -1 }).select('idx ts').lean();
    try {
      await Message.create({
        tenant_id: acc.tenant_id, conversation_id: conv._id, idx: (last?.idx ?? -1) + 1, ts: m.ts,
        sender: m.role === 'customer' ? (m.customerName || m.customer) : (acc.display_name || brand?.name || 'Staff'),
        role: m.role, text: m.text, media: m.media, msg_hash: hash, wamid: m.wamid,
      });
    } catch (e) {
      if (e?.code === 11000) { summary.repeats++; pushConv(summary, conv); continue; }
      throw e;
    }
    summary.stored++; pushConv(summary, conv);
    if (m.role === 'customer' && !m.history && m.media !== 'unsupported') toRead.add(String(conv._id));
    const needs = touched.get(String(conv._id)) ?? { id: conv._id, renumber: false };
    if (last && m.ts < last.ts) needs.renumber = true;
    touched.set(String(conv._id), needs);
  }
  for (const t of touched.values()) {
    if (t.renumber) await renumber(t.id);
    await refreshCounts(t.id);
  }
  for (const id of toRead) readSoon(id);                    // after refreshCounts: the read checks last_msg_at
  return { status: matched ? 'processed' : 'unmatched', tenant_id: tenantId, summary };
}

// ---------------------------------------------------------------- the queue

const MAX_ATTEMPTS = 5;
let running = null;

/** Processes every pending call, oldest first, one at a time. Calls made while it runs wait for the same run. */
export function drainInbound() {
  if (running) return running;
  running = (async () => {
    let n = 0;
    for (;;) {
      const row = await WaInbound.findOne({ status: 'pending', attempts: { $lt: MAX_ATTEMPTS } }).sort({ created_at: 1, _id: 1 }).lean();
      if (!row) break;
      try {
        const r = await processPayload(row.payload, row.place_account_id ? await WhatsappAccount.findById(row.place_account_id).lean() : null);
        await WaInbound.updateOne({ _id: row._id }, { $set: { status: r.status, tenant_id: r.tenant_id, summary: r.summary, error: null }, $inc: { attempts: 1 } });
        await resolveAlerts('payperwa');
        // a customer message may have created the chat that waiting phone replies need: retry them now
        if (row.payload?.event === 'message.received' && r.summary.stored > 0) await WaInbound.updateMany({ status: 'unmatched', 'payload.event': 'message.sent' }, { $set: { status: 'pending', attempts: 0, error: null } });
      } catch (e) {
        const attempts = row.attempts + 1;
        await WaInbound.updateOne({ _id: row._id }, { $set: { status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', error: String(e?.message ?? e).slice(0, 500) }, $inc: { attempts: 1 } });
        console.error('whatsapp inbound:', e?.message ?? e);
        if (attempts >= MAX_ATTEMPTS) await alertAdmins({ kind: 'payperwa', title: 'A PayPerWA message could not be processed', detail: String(e?.message ?? e).slice(0, 200), link: '/live' });
        if (attempts < MAX_ATTEMPTS) break;                  // leave it for the next kick instead of spinning on it
      }
      n++;
    }
    return n;
  })().finally(() => { running = null; });
  return running;
}

/** Fire and forget: after storing a call, and at start-up */
export function kickInbound() { drainInbound().catch((e) => console.error('whatsapp inbound:', e?.message ?? e)); }

// ---------------------------------------------------------------- reading new chats automatically

// Customers write in bursts, so a chat is read once quiet for AUTO_READ_DELAY_MS (default 15 min). Reads run one at a time.
// Off with AUTO_READ=off or without an LLM key. History chats are not auto-read.
// Limitation: timers live in memory, so a restart drops pending reads; the sweep below catches them.
const timers = new Map();
let reads = Promise.resolve();

function readSoon(conversationId) {
  if (process.env.AUTO_READ === 'off' || !llmReady()) return;
  const key = String(conversationId);
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => {
    timers.delete(key);
    reads = reads.then(() => autoRead(conversationId)).catch((e) => console.error('auto read:', e?.message ?? e));
  }, Number(process.env.AUTO_READ_DELAY_MS ?? 15 * 60_000)).unref());
}

/** Waits until every scheduled read has run (tests) */
export async function drainReads() {
  while (timers.size) await new Promise((ok) => setTimeout(ok, 10));
  await reads;
}

/** Reads one chat as the tenant's first admin (the actor shown in History). manual: the "Read all unread chats" button, which ignores the tenant's Reading chats settings */
export async function autoRead(conversationId, { manual = false } = {}) {
  const conv = await Conversation.findById(conversationId).lean();
  if (!conv || conv.status === 'archived') return null;
  const settings = manual ? null : await chatSettings(conv.tenant_id);
  if (settings && !settings.auto_read) return null;
  const lastCustomer = conv.last_customer_msg_at ?? conv.last_msg_at;
  if (conv.ai_read_at && lastCustomer && conv.ai_read_at > lastCustomer) return null;               // no customer message since the last read (a sweep may have just done it)
  const admin = await User.findOne({ tenant_id: conv.tenant_id, role: 'admin', active: true }).sort({ created_at: 1 });
  if (!admin) return null;
  const linked = (conv.lead_links ?? []).map((l) => l.lead_id);
  const open = await Lead.findOne({ tenant_id: conv.tenant_id, brand_id: conv.brand_id, stage_type: 'open', $or: [{ _id: { $in: linked } }, { client_id: conv.client_id }] })
    .sort({ updated_at: -1 }).select('_id').lean();
  if (!open && settings && !settings.read_unlinked) return null;                                    // "Also read chats without a lead" is off
  try {
    const r = await extractFromChat(await loadScope(admin), conv._id, open ? { lead_id: String(open._id) } : { create_lead: true }, { onlyIfFound: true });
    await resolveAlerts('ai', conv.tenant_id);
    return r;
  }
  catch (e) {
    // nobody watches an automatic read, so LLM failures alert the admins
    if (String(e?.extra?.code).startsWith('llm_')) await alertAdmins({ kind: 'ai', tenantId: conv.tenant_id, title: e.extra.retired?.length ? `Chat reading model shut down: ${e.extra.retired.join(', ')}` : /429|rate|limit|quota/i.test(e.message) ? 'Chat reading hit its limit' : 'Chat reading is failing', detail: e.message.slice(0, 250), link: '/quality' });
    throw e;
  }
}

// ---------------------------------------------------------------- the catch-up sweep (every 4 hours)

// Safety net for the in-memory reads: retries waiting/failed calls, then reads every chat (linked or not) with a customer
// message newer than its last successful read (staff-only replies do not cost a read). Never-tried and least-recently-tried chats go first, so a chat that keeps failing does not
// block the others. AUTO_READ_EVERY_HOURS (default 4), AUTO_READ_GAP_MS (default 5000), AUTO_READ_MAX (default 200 per sweep).
// Limitation: a late OLD message (history sync) is not newer than ai_read_at, so it does not trigger a read by itself.
const unreadFilter = (tenantId) => ({
  ...(tenantId ? { tenant_id: tenantId } : {}),
  status: { $ne: 'archived' }, customer_message_count: { $gt: 0 },
  $or: [{ ai_read_at: null }, { $expr: { $gt: [{ $ifNull: ['$last_customer_msg_at', '$last_msg_at'] }, '$ai_read_at'] } }],
});

let sweeping = false;
// manual: the "Read all unread chats" button; still needs a key, but ignores AUTO_READ=off
export async function sweepUnread({ gapMs = Number(process.env.AUTO_READ_GAP_MS ?? 5_000), max = Number(process.env.AUTO_READ_MAX ?? 200), tenantId = null, manual = false } = {}) {
  const out = { replayed: 0, read: 0, failed: 0, left: 0 };
  if (sweeping) return { ...out, skipped: 'a sweep is already running' };
  sweeping = true;
  try {
    out.replayed = (await WaInbound.updateMany({ status: { $in: ['unmatched', 'failed'] } }, { $set: { status: 'pending', attempts: 0, error: null } })).modifiedCount;
    if (out.replayed) await drainInbound();
    if ((!manual && process.env.AUTO_READ === 'off') || !llmReady()) return { ...out, skipped: 'the AI is off or has no key' };

    const unread = unreadFilter(tenantId);
    const chats = await Conversation.find(unread).sort({ ai_read_tried_at: 1, last_msg_at: 1 }).limit(max).select('_id').lean();
    out.left = Math.max(0, (await Conversation.countDocuments(unread)) - chats.length);
    for (const [i, c] of chats.entries()) {
      try { await autoRead(c._id, { manual }); out.read++; }
      catch (e) { out.failed++; console.error('sweep read:', e?.message ?? e); if (['llm_not_configured', 'llm_rate_limited'].includes(e?.extra?.code)) break; }   // no key, or every model is out of tokens: the rest wait for the next sweep
      if (gapMs && i < chats.length - 1) await new Promise((ok) => setTimeout(ok, gapMs));
    }
    return out;
  } finally { sweeping = false; }
}

/** What the button will read: chats (linked or not) with a customer message since their last read, as the sweep picks them */
export const unreadCount = (tenantId) => Conversation.countDocuments(unreadFilter(tenantId));

/** The "Read all unread chats" button: answers at once with the count, reads in the background. One tenant only. */
export async function readUnreadNow(tenantId) {
  if (!llmReady()) return { started: false, unread: 0, reason: NO_KEY };
  if (sweeping) return { started: false, unread: await Conversation.countDocuments(unreadFilter(tenantId)), reason: 'A read of all chats is already running' };
  const unread = await Conversation.countDocuments(unreadFilter(tenantId));
  if (unread) sweepUnread({ tenantId, manual: true }).then((r) => console.log('manual read of unread chats:', JSON.stringify(r))).catch((e) => console.error('manual read:', e?.message ?? e));
  return { started: unread > 0, unread, reason: unread ? null : 'Every chat has been read already' };
}

// ---------------------------------------------------------------- the one-time full re-read

/** last_customer_msg_at for chats from before the field existed (once; cheap afterwards: only chats still missing it) */
export async function fillCustomerTimes() {
  const missing = await Conversation.find({ last_customer_msg_at: null, customer_message_count: { $gt: 0 } }).select('_id').lean();
  if (!missing.length) return 0;
  const times = await Message.aggregate([
    { $match: { conversation_id: { $in: missing.map((c) => c._id) }, role: 'customer' } },
    { $group: { _id: '$conversation_id', at: { $max: '$ts' } } },
  ]);
  if (times.length) await Conversation.bulkWrite(times.map((x) => ({ updateOne: { filter: { _id: x._id }, update: { $set: { last_customer_msg_at: x.at } } } })));
  return times.length;
}

const ROUND = readRound;
// open entries today's code reads differently (unmapped words now go to their field; "I am in Delhi today" is not a city)
const REREAD_CODES = ['unmapped', 'visit_location'];
const RANK = ['unmeasured', 'stale', 'truncated', 'review', 'exceptions', 'old_model'];   // the order backfillReason checks in
/** The running (or last) re-read, for the AI quality page; a deploy restarts it where it stopped (done chats carry the round) */
// phase: waiting (before its first run) | finding (checking every chat; checked) | reading | done | off; sweep: the unread sweep runs first
export const backfillProgress = { round: null, phase: 'waiting', sweep: false, running: false, checked: 0, candidates: 0, read: 0, skipped: 0, failed: 0, reasons: {}, stopped: null, started_at: null, finished_at: null };
/** Why a chat's latest read should be redone, or null: drops not counted (a read from before that check), stale, cut short,
 * on the AI quality review list or with open entries today's code reads differently (both only while the latest read was not
 * of the whole chat: one that was already used today's code), or another model than today's. A re-read never overwrites: a
 * changed value waits for a person as "was X". review: Set(conversation id); open: the chat's open entries (all its reads) */
export function backfillReason(conv, ex, { review = new Set(), open = [], model = primaryModel() } = {}) {
  if (!ex) return null;                                                            // never read: the sweep reads it
  if (ex.stats?.dropped == null) return 'unmeasured';
  if (conv.last_customer_msg_at && conv.last_customer_msg_at > ex.created_at && !(conv.ai_read_at > conv.last_customer_msg_at)) return 'stale';
  if (ex.stats?.truncated) return 'truncated';
  if (!ex.stats?.full && review.has(String(conv._id))) return 'review';
  if (!ex.stats?.full && open.some((e) => REREAD_CODES.includes(e.code))) return 'exceptions';
  if (model && ex.model && ex.model !== model && ex.model !== 'mock') return 'old_model';
  return null;
}

/**
 * Once per READ_BACKFILL_ROUND: reads again, whole (not only the new lines), every chat whose latest read backfillReason()
 * picks, unmeasured ones first, on the customer's open lead (chats with no open lead are skipped: a full re-read must not
 * start a second lead from old messages). Throttled by AUTO_READ_GAP_MS; stops on a rate limit and resumes later (done chats
 * carry backfill_round). Progress in backfillProgress, and logged every 10 chats. READ_BACKFILL=off turns it off.
 */
export async function backfillReads({ gapMs = Number(process.env.AUTO_READ_GAP_MS ?? 5_000), tenantId = null } = {}) {
  const fresh = { round: ROUND(), candidates: 0, read: 0, skipped: 0, failed: 0, stopped: null, reasons: {} };
  if (process.env.READ_BACKFILL === 'off' || process.env.AUTO_READ === 'off' || !llmReady()) {
    return Object.assign(backfillProgress, fresh, { phase: 'off', stopped: !llmReady() ? 'no AI key' : 'READ_BACKFILL or AUTO_READ is off', finished_at: new Date() });
  }
  if (sweeping) return { ...fresh, stopped: 'a sweep is running' };
  sweeping = true;
  const out = Object.assign(backfillProgress, fresh, { phase: 'finding', checked: 0, running: true, started_at: new Date(), finished_at: null });   // live on the page
  try {
    // the chats behind each tenant's latest review list
    const review = new Set();
    for (const t of tenantId ? [tenantId] : await QaRun.distinct('tenant_id')) {
      const q = await QaRun.findOne({ tenant_id: t }).sort({ created_at: -1 }).select('review.conversation_id').lean();
      for (const r of q?.review ?? []) review.add(String(r.conversation_id));
    }
    const todo = [];
    for await (const conv of Conversation.find({ ...(tenantId ? { tenant_id: tenantId } : {}), status: { $ne: 'archived' }, customer_message_count: { $gt: 0 }, backfill_round: { $ne: ROUND() } }).lean()) {
      out.checked++;
      const runs = await Extraction.find({ tenant_id: conv.tenant_id, conversation_id: conv._id }).sort({ created_at: -1 }).select('created_at stats exceptions model').lean();
      const why = backfillReason(conv, runs[0], { review, open: openEntries(runs) });
      if (why) todo.push({ conv, why }); else await Conversation.updateOne({ _id: conv._id }, { $set: { backfill_round: ROUND() } });
    }
    todo.sort((a, b) => RANK.indexOf(a.why) - RANK.indexOf(b.why));
    Object.assign(out, { candidates: todo.length, phase: 'reading' });
    const readOn = new Map();                                                       // tenant -> "Read new messages automatically"
    for (const [i, { conv, why }] of todo.entries()) {
      const t = String(conv.tenant_id);
      if (!readOn.has(t)) readOn.set(t, (await chatSettings(conv.tenant_id)).auto_read);
      if (!readOn.get(t)) { out.skipped++; continue; }                                // stays for a later run
      const linked = (conv.lead_links ?? []).map((l) => l.lead_id);
      const open = await Lead.findOne({ tenant_id: conv.tenant_id, brand_id: conv.brand_id, stage_type: 'open', $or: [{ _id: { $in: linked } }, { client_id: conv.client_id }] }).sort({ updated_at: -1 }).select('_id').lean();
      const admin = await User.findOne({ tenant_id: conv.tenant_id, role: 'admin', active: true }).sort({ created_at: 1 });
      if (!open || !admin) { out.skipped++; await Conversation.updateOne({ _id: conv._id }, { $set: { backfill_round: ROUND() } }); continue; }
      try {
        await extractFromChat(await loadScope(admin), conv._id, { lead_id: String(open._id) }, { full: true });
        await Conversation.updateOne({ _id: conv._id }, { $set: { backfill_round: ROUND() } });
        out.read++; out.reasons[why] = (out.reasons[why] ?? 0) + 1;
      } catch (e) {
        out.failed++; console.error('read backfill:', String(conv._id), e?.message ?? e);
        if (['llm_not_configured', 'llm_rate_limited'].includes(e?.extra?.code)) { out.stopped = e.extra.code; break; }   // the rest resume later
      }
      if ((i + 1) % 10 === 0) console.log(`read backfill: ${i + 1}/${todo.length} (read ${out.read}, skipped ${out.skipped}, failed ${out.failed})`);
      if (gapMs && i < todo.length - 1) await new Promise((ok) => setTimeout(ok, gapMs));
    }
    return out;
  } finally {
    sweeping = false;
    Object.assign(out, { running: false, phase: 'done', finished_at: new Date() });
  }
}

/**
 * A minute after start-up: the sweep, then the full re-read; both again every AUTO_READ_EVERY_HOURS (the re-read finds nothing
 * left once its round is done). A re-read stopped by a rate limit tries again 15 minutes later.
 */
export function startAutoReadSweep() {
  if (process.env.AUTO_READ === 'off') return;
  const backfill = () => backfillReads().then((r) => {
    console.log('read backfill:', JSON.stringify(r));
    if (r.stopped === 'llm_rate_limited') setTimeout(backfill, 15 * 60_000).unref();
  }).catch((e) => console.error('read backfill:', e?.message ?? e));
  const run = () => { backfillProgress.sweep = true; return sweepUnread().then((r) => console.log('auto read sweep:', JSON.stringify(r))).catch((e) => console.error('auto read sweep:', e?.message ?? e)).finally(() => { backfillProgress.sweep = false; }).then(backfill); };
  setTimeout(() => fillCustomerTimes().catch((e) => console.error('customer times:', e?.message ?? e)).then(run), 60_000).unref();
  setInterval(run, (Number(process.env.AUTO_READ_EVERY_HOURS) || 4) * 3_600_000).unref();
}

// ---------------------------------------------------------------- checking who is calling

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Meta webhook auth; one must be set or everything is refused:
 *   WA_APP_SECRET   checks X-Hub-Signature-256 (HMAC-SHA256 of the raw body)
 *   WA_WEBHOOK_KEY  a random ?key=... in the URL, for providers that forward without Meta's signature
 * Returns null when allowed, else the reason.
 */
export function checkCaller({ rawBody, signature, key }, env = process.env) {
  const secret = env.WA_APP_SECRET, urlKey = env.WA_WEBHOOK_KEY;
  if (!secret && !urlKey) return 'not_configured';
  if (secret && signature) {
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody ?? Buffer.alloc(0)).digest('hex')}`;
    if (safeEqual(signature, expected)) return null;
  }
  if (urlKey && key && safeEqual(key, urlKey)) return null;
  return 'bad_signature';
}

// ---------------------------------------------------------------- accepting the AI's suggestions

/** Minimum confidence per field type. AUTO_ACCEPT_MIN_CONFIDENCE: one number (0.8), or JSON like {"default":0.8,"text":0.9,"new_item":0.9}. */
export function acceptThresholds(raw = process.env.AUTO_ACCEPT_MIN_CONFIDENCE) {
  try { const v = JSON.parse(raw ?? '0.8'); return typeof v === 'number' ? { default: v } : { default: 0.8, ...v }; }
  catch { return { default: 0.8 }; }
}

export const money = (s) => s.type === 'currency' || NEVER_AUTO_ACCEPT.has(s.field)
  || (s.scope === 'new_item' && (s.value?.unit_price != null || Object.keys(s.value?.fields ?? {}).some((k) => NEVER_AUTO_ACCEPT.has(k))));

/**
 * May the automatic pass save this suggestion? Its evidence is a real quote of the cited message, the value is written
 * there (not worked out), the server changed nothing (no note), it is not money, it fills an empty field, and it is
 * confident enough for its field type. With ctx (the automatic pass and the audit always give it):
 *   measures  a measurement is saved only when the words before its number name that very field ("bust 38" is never
 *             saved as chest), checked against every measurement field, not only the brand's
 *   open      fields with an open exception or conflict on the lead ("scope|field|item_id"): a person decides
 *   source    message id -> { role, text }: a customer-only field (notes, city ...) quoting the brand's own message, or a city
 *             where the customer is today, waits. Judged now, so a suggestion from a read made before those checks is too.
 * A new product carrying measurements always waits: its values have no quote of their own.
 */
export const autoAcceptable = (s, min, { measures = null, open = null, source = null } = {}) => s.evidence_type === 'quote' && !s.derived && !s.note && !money(s) && s.previous == null
  && (s.confidence ?? 0) >= (typeof min === 'number' ? min : min[s.type ?? 'new_item'] ?? min.default)
  && !(s.scope === 'new_item' && Object.keys(s.value?.fields ?? {}).length)
  && !(measures?.some((d) => d.key === s.field) && fieldNamed(s.evidence, [s.value], measures)?.def.key !== s.field)
  && !open?.has(fieldKey(s.scope, s.field, s.item_id)) && !open?.has(fieldKey(s.scope, s.field))
  && !(CUSTOMER_ONLY.includes(s.field) && source?.get(String(s.source_message_id))?.role === 'staff')
  && !(s.field === 'city' && isVisit(s.evidence, source?.get(String(s.source_message_id))?.text));

// "scope|field|item_id": one field of a lead; without item_id it stands for that field on every product
/** fieldKey of every open exception on a lead (the queue), for autoAcceptable. An entry with no scope but an item is an item field */
export async function openFields(tenantId, leadId) {
  const runs = await Extraction.find({ tenant_id: tenantId, lead_id: leadId }).sort({ created_at: -1 }).select('exceptions created_at').lean();
  return new Set(openEntries(runs).filter((e) => e.field).map((e) => fieldKey(e.scope ?? (e.item_id || e.item ? 'item' : null), e.field, e.item_id)));
}

/**
 * Accepts pending AI suggestions through decide(): all of them ("Accept all"), or only runs older than olderThanHours
 * (the automatic pass). One tenant when tenantId is given. tenantWait: also hold each run to its tenant's "Wait before adding" (the timer).
 */
export async function acceptPending({ tenantId = null, olderThanHours = 0, minConfidence = 0, tenantWait = false } = {}) {
  const auto = typeof minConfidence === 'object' || minConfidence > 0;
  const out = { runs: 0, applied: 0, failed: 0 };
  const runs = await Extraction.find({
    ...(tenantId ? { tenant_id: tenantId } : {}),
    'suggestions.status': 'pending',
    ...(olderThanHours ? { created_at: { $lte: new Date(Date.now() - olderThanHours * 3_600_000) } } : {}),
  }).select('_id tenant_id brand_id lead_id conversation_id suggestions created_at').lean();
  const scopes = new Map();                                                                  // one admin scope per tenant
  const settings = new Map();                                                                // the automatic pass: per tenant
  const measures = new Map();                                                                // per brand
  for (const r of runs) {
    try {
      const key = String(r.tenant_id);
      if (!scopes.has(key)) { const a = await User.findOne({ tenant_id: r.tenant_id, role: 'admin', active: true }).sort({ created_at: 1 }); scopes.set(key, a ? await loadScope(a) : null); }
      if (!scopes.get(key)) continue;
      // the automatic pass saves only confident values whose quote really is in the chat, never a value worked out from other
      // numbers and never money; the rest wait for a person. Limitation: such runs are re-checked every pass; cheap while few.
      let want = {};
      if (auto) {
        if (!settings.has(key)) settings.set(key, await chatSettings(r.tenant_id));
        const s = settings.get(key);
        // "Add details without asking me" off, or not waited long enough for this tenant yet
        if (!s.auto_accept || (tenantWait && r.created_at > new Date(Date.now() - s.accept_after_hours * 3_600_000))) continue;
        const b = String(r.brand_id);
        if (!measures.has(b)) measures.set(b, measuresOf(await loadBrandRules(r.tenant_id, r.brand_id)));
        const msgs = await Message.find({ conversation_id: r.conversation_id }).select('text role').lean();
        const ctx = { measures: measures.get(b), open: await openFields(r.tenant_id, r.lead_id), source: new Map(msgs.map((m) => [String(m._id), m])) };
        const ok = r.suggestions.filter((s) => s.status === 'pending' && autoAcceptable(s, minConfidence, ctx) && verify(s, msgs).ok).map((s) => String(s._id));
        if (!ok.length) continue;
        want = { suggestion_ids: ok };
      }
      const d = await decide(scopes.get(key), r._id, want, 'accept', { auto });
      out.runs++; out.applied += d.applied; out.failed += d.failed;
    } catch (e) { if (e.status !== 400) console.error('accept pending:', e?.message ?? e); }     // 400 = nothing left pending (someone just decided it)
  }
  return out;
}

/**
 * Sets evidence_type and derived with trustOf on pending suggestions written before the server decided them (evidence_type
 * still empty). Ones already checked keep their flags: the read saw the model's own value ("76 cm"), this cannot.
 * Idempotent; runs at each start. -> counts, including how many auto-accept may now take.
 */
export async function backfillTrust() {
  const out = { runs: 0, pending: 0, quote: 0, paraphrase: 0, derived: 0, auto_candidates: 0 };
  const min = acceptThresholds();
  for await (const ex of Extraction.find({ suggestions: { $elemMatch: { status: 'pending', evidence_type: null } } })) {
    const pending = ex.suggestions.filter((s) => s.status === 'pending' && !s.evidence_type);
    const msgs = await Message.find({ _id: { $in: pending.map((s) => s.source_message_id).filter(Boolean) } }).select('text').lean();
    const text = new Map(msgs.map((m) => [String(m._id), m.text]));
    for (const s of pending) {
      const t = trustOf({ type: s.scope === 'new_item' ? null : s.type, key: s.field }, s.value, s.evidence, text.get(String(s.source_message_id)));
      s.evidence_type = t.evidence_type;
      if (s.scope !== 'new_item') s.derived = t.derived;                 // a new product's flag comes from its bundled values
      out.pending++; out[s.evidence_type]++; if (s.derived) out.derived++;
      if (autoAcceptable(s, min)) out.auto_candidates++;
    }
    await ex.save(); out.runs++;
  }
  return out;
}

/**
 * Every 15 minutes: saves suggestions unreviewed for each tenant's "Wait before adding" (Settings; AUTO_ACCEPT_AFTER_HOURS is the default) that autoAcceptable allows
 * (thresholds from AUTO_ACCEPT_MIN_CONFIDENCE) and whose quote verify() finds. AUTO_ACCEPT=off stops it.
 */
export function startAutoAccept() {
  if (process.env.AUTO_ACCEPT === 'off') return;
  const minConfidence = acceptThresholds();
  // the shortest wait any tenant can pick; acceptPending then holds each run to its own tenant's wait
  const run = () => acceptPending({ olderThanHours: 1, minConfidence, tenantWait: true }).then((r) => { if (r.runs) console.log('auto accept:', JSON.stringify(r)); }).catch((e) => console.error('auto accept:', e?.message ?? e));
  setInterval(run, 15 * 60_000).unref();
}
