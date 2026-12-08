// WhatsApp messages arriving live (docs/WHATSAPP_AGENT.md, "Runbook"). A brand's number is connected to the WhatsApp Business
// Platform through Coexistence: the team keeps using the WhatsApp Business app, and Meta (directly, or through a provider such
// as 360dialog that forwards Meta's format) calls our webhook for every message. This file turns those calls into the same
// conversations and messages a chat upload creates, so the Chats page and the AI chat reading work on them unchanged.
//
// What is read (Meta's webhook "fields"):
//   messages             a customer wrote to the brand                        -> role customer
//   smb_message_echoes   the team replied from the phone or a linked device   -> role staff
//   history              the past 1:1 chats (up to ~6 months), sent once after onboarding when the business agreed to share them
//   (statuses, smb_app_state_sync contacts and anything else are acknowledged and ignored)
//
// How it runs:
//   1. the route stores the raw call in wa_inbound (status pending) and answers 200 at once, so Meta never times out or retries
//      because we were slow, and nothing is lost if step 2 fails
//   2. drainInbound() processes the pending calls ONE AT A TIME, oldest first (so message numbers in a chat never clash)
//   3. a number that is not a WhatsApp account in Stitch is marked unmatched (kept, not dropped): add the number to the brand,
//      then reprocess (POST /whatsapp/inbound/:id/retry)
//
// Repeats are harmless: a message is stored once per WhatsApp message id (wamid), however often Meta sends it.
// The payload shapes follow Meta's Cloud API webhook reference; the raw payloads are kept so the first real ones from the pilot
// can be checked against this code.
import crypto from 'node:crypto';
import { Brand, Client, Conversation, Extraction, Lead, Message, User, WaInbound, WhatsappAccount } from '../models/index.js';
import { decide, extractFromChat } from './extraction.js';
import { llmReady } from './llm.js';
import { verify } from '../lib/auditVerify.js';
import { alertAdmins } from './alerts.js';
import { loadScope } from './scope.js';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const digits = (v) => String(v ?? '').replace(/\D/g, '');
const e164 = (v) => (digits(v) ? `+${digits(v)}` : null);

// ---------------------------------------------------------------- reading one WhatsApp message

/**
 * A WhatsApp message object -> { text, media } or null when there is nothing worth keeping (reactions, system notices,
 * unsupported types). Media itself is not downloaded: the message says which kind it was, plus its caption.
 */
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
    default: return null;                                    // reaction, system, unsupported, edit, revoke ...
  }
}

/**
 * One webhook call -> a flat list of messages to store:
 *   { business: '+91...', phoneNumberId, customer: '+91...', customerName, wamid, ts, role, text, media, history }
 * plus `ignored` (how many entries were skipped and why). Pure, so it is unit tested without a database.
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

// ISO text (their timestamps), or a number read as seconds or milliseconds; the first usable value wins, else now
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
 * PayPerWA's webhook, { event, timestamp, data } (https://payperwa.com/docs#webhooks), in the same flat shape flatten() gives, plus
 * channelId (which of our numbers it is). Pure, so it is unit tested without a database.
 *   message.received                     -> the customer's message
 *   message.sent with sentFrom whatsapp_app -> the team's reply typed on the phone (customer = contactPhone)
 *   status events (delivered, read, failed ...) and everything else -> ignored, counted in `ignored`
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
    // a photo, video or voice note arrives with its WhatsApp media id as the "content" (a bare 15-16 digit number): that is not words, and
    // must never be shown as a message or read by the AI as an amount. The message stays, as ‹image› / ‹video› ...
    const raw = bodyText(d.content), text = media && /^\d{10,}$/.test(raw.trim()) ? '' : raw;
    if (!text && !media) return { messages: out, ignored: { ...ignored, 'empty': 1 } };
    push(e164(d.from), d.contactName, 'customer', text, media, firstDate(d.timestamp, d.receivedAt, payload.timestamp));
  } else if (event === 'message.sent' && d.sentFrom === 'whatsapp_app') {
    push(e164(d.contactPhone), null, 'staff', bodyText(d.text ?? d.caption ?? d.content) || PHONE_REPLY, null, firstDate(d.sentAt, d.timestamp, payload.timestamp));
  } else skip(`event:${event ?? 'none'}`);
  return { messages: out, ignored };
}

/**
 * Is this call really from PayPerWA? X-PayPerWA-Signature = "sha256=" + hex HMAC-SHA256 of the RAW body, keyed with the whole
 * secret (the "whsec_" prefix included). PAYPERWA_WEBHOOK_SECRET must be set, or the route refuses everything.
 * Returns null when the call is allowed, else the reason.
 */
export function checkPayPerWA({ rawBody, signature }, env = process.env) {
  // comma separated when brands sit on separate PayPerWA accounts (each account's endpoint has its own secret)
  const secrets = String(env.PAYPERWA_WEBHOOK_SECRET ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!secrets.length) return 'not_configured';
  return secrets.some((x) => signatureOk(rawBody, signature, x)) ? null : 'bad_signature';
}

/** Does this signature belong to this secret? ("sha256=" + hex HMAC-SHA256 of the raw body) */
export const signatureOk = (rawBody, signature, secret) => safeEqual(signature, `sha256=${crypto.createHmac('sha256', secret).update(rawBody ?? Buffer.alloc(0)).digest('hex')}`);

// ---------------------------------------------------------------- storing

// The webhook knows no tenant, so a key matching more than one account (two tenants with the same number) matches NONE:
// the call stays unmatched instead of landing in the wrong company's CRM.
async function only(filter) {
  const found = await WhatsappAccount.find({ ...filter, active: true }).limit(2).lean();
  return found.length === 1 ? found[0] : null;
}

// PayPerWA's message.sent (a reply typed on the phone) names no channel, only the customer (seen in the pilot, 27 Nov 2026).
// So it goes to the PayPerWA number this customer last chatted with. Customers spread over more than one tenant match nothing.
// A customer the team wrote to FIRST (order updates, "greetings") has no chat yet: then, if exactly ONE PayPerWA number is linked in
// the whole database, the reply can only be from it, and it is placed there (the customer and their chat are created). With two or more
// linked numbers it would be a guess, so it waits instead (Live feed, "Waiting").
// ponytail: a customer talking to two of our brands at once gets the reply on the most recent chat; fine until that happens.
async function findAccountByCustomer(customer) {
  const clients = await Client.find({ phone_e164: customer }).select('_id tenant_id').lean();
  if (new Set(clients.map((c) => String(c.tenant_id))).size > 1) return null;
  if (clients.length) {
    const accIds = (await WhatsappAccount.find({ tenant_id: clients[0].tenant_id, payperwa_channel_id: { $type: 'string' }, active: true }).select('_id').lean()).map((a) => a._id);
    const conv = await Conversation.findOne({ client_id: { $in: clients.map((c) => c._id) }, whatsapp_account_id: { $in: accIds }, status: { $ne: 'archived' } })
      .sort({ last_msg_at: -1 }).select('whatsapp_account_id').lean();
    if (conv) return WhatsappAccount.findById(conv.whatsapp_account_id).lean();
  }
  return only({ payperwa_channel_id: { $type: 'string' } });                  // exactly one linked number in total, else null
}

// PayPerWA's channelId; else Meta's phone_number_id first (it never changes), then the display number; the id is remembered on the account for next time.
// A PayPerWA phone reply has none of these: it is matched by its customer.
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

// The customer, found by number or created. A WhatsApp profile name only fills an empty name, never replaces one a person typed.
async function findClient(tenantId, phone, name) {
  const c = await Client.findOne({ tenant_id: tenantId, phone_e164: phone });
  if (c) {
    if (!c.name && name) { c.name = name; await c.save(); }
    return c;
  }
  try {
    return await Client.create({ tenant_id: tenantId, phone_e164: phone, ...(name ? { name } : {}) });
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
 * Message numbers (idx) follow time. Old chats from `history` arrive after newer live messages, so when anything older than the
 * newest stored message was added, the whole chat is renumbered by time. Two passes (negative first) keep the unique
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
    { $group: { _id: null, n: { $sum: 1 }, c: { $sum: { $cond: [{ $eq: ['$role', 'customer'] }, 1, 0] } }, first: { $min: '$ts' }, last: { $max: '$ts' } } },
  ]);
  await Conversation.updateOne({ _id: conversationId }, { $set: { message_count: a?.n ?? 0, customer_message_count: a?.c ?? 0, first_msg_at: a?.first ?? null, last_msg_at: a?.last ?? null } });
}

// which chats a call ended up in (the Live feed page links to them)
const pushConv = (summary, conv) => { const id = String(conv._id); if (!summary.conversations.includes(id)) summary.conversations.push(id); };

/** One stored webhook call -> messages in Stitch. Returns { status, tenant_id, summary } for its wa_inbound row. */
export async function processPayload(payload, placeOn = null) {
  const { messages, ignored } = typeof payload?.event === 'string' ? flattenPayPerWA(payload) : flatten(payload);   // PayPerWA's calls have an event name, Meta's do not
  const summary = { stored: 0, repeats: 0, ignored, unmatched_numbers: [], unmatched_channels: [], conversations: [] };
  if (!messages.length) return { status: 'processed', tenant_id: null, summary };

  let tenantId = null, matched = 0;
  const touched = new Map();                                // conversation id -> needs renumbering
  const toRead = new Set();                                 // chats with a new customer message: the AI reads them soon
  for (const m of messages) {
    const acc = placeOn && !m.channelId ? placeOn : await findAccount(m.phoneNumberId, m.business, m.channelId, m.byCustomer ? m.customer : null);   // placeOn: put here by an admin
    if (!acc) {
      if (m.channelId) { if (!summary.unmatched_channels.includes(m.channelId)) summary.unmatched_channels.push(m.channelId); }
      else if (!summary.unmatched_numbers.includes(m.business ?? m.customer)) summary.unmatched_numbers.push(m.business ?? m.customer);
      continue;
    }
    matched++; tenantId = acc.tenant_id;
    const client = await findClient(acc.tenant_id, m.customer, m.role === 'customer' ? m.customerName : null);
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
    if (m.role === 'customer' && !m.history && m.media !== 'unsupported') toRead.add(String(conv._id));   // an unreadable message ("type unknown") says nothing to read
    const needs = touched.get(String(conv._id)) ?? { id: conv._id, renumber: false };
    if (last && m.ts < last.ts) needs.renumber = true;      // older than what we had: an old chat arriving late
    touched.set(String(conv._id), needs);
  }
  for (const t of touched.values()) {
    if (t.renumber) await renumber(t.id);
    await refreshCounts(t.id);
  }
  for (const id of toRead) readSoon(id);                    // only now: the chat's last-message time is up to date, which the read checks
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
        // A customer's message may have just created the chat that waiting phone replies were missing: try those again now, not at the next sweep.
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

/** Fire and forget, used by the route after storing a call (and at start-up for calls left from before a restart) */
export function kickInbound() { drainInbound().catch((e) => console.error('whatsapp inbound:', e?.message ?? e)); }

// ---------------------------------------------------------------- reading new chats automatically

// A customer sends bursts ("hi" / "need a lehenga" / photo / "budget 2L"), so a chat is read once it has been quiet for
// AUTO_READ_DELAY_MS (default 2 minutes). Reads run one at a time: Groq's on-demand tier allows 8,000 tokens a minute.
// A read (services/extraction.js) gives the customer's open lead on that brand suggestions to accept; with no open lead it
// starts a new lead, but only when the chat named a product or a value ("hi" alone starts nothing).
// Off with AUTO_READ=off or without GROQ_API_KEY. Old chats from `history` are not read automatically (use "Read chat").
// ponytail: timers live in memory, so a restart drops reads still waiting; the next message schedules the chat again, or
// "Read chat" does it by hand. Move to a stored queue if that ever matters.
const timers = new Map();
let reads = Promise.resolve();

function readSoon(conversationId) {
  if (process.env.AUTO_READ === 'off' || !llmReady()) return;
  const key = String(conversationId);
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => {
    timers.delete(key);
    reads = reads.then(() => autoRead(conversationId)).catch((e) => console.error('auto read:', e?.message ?? e));
  }, Number(process.env.AUTO_READ_DELAY_MS ?? 120_000)).unref());
}

/** Waits until every scheduled read has run (tests) */
export async function drainReads() {
  while (timers.size) await new Promise((ok) => setTimeout(ok, 10));
  await reads;
}

/** Reads one chat as the tenant's first admin (shown as the actor in History; an admin or pod lead then hands the lead to sales) */
export async function autoRead(conversationId) {
  const conv = await Conversation.findById(conversationId).lean();
  if (!conv || conv.status === 'archived') return null;
  if (conv.ai_read_at && conv.last_msg_at && conv.ai_read_at > conv.last_msg_at) return null;     // nothing newer since the last read (a sweep may have just done it)
  const admin = await User.findOne({ tenant_id: conv.tenant_id, role: 'admin', active: true }).sort({ created_at: 1 });
  if (!admin) return null;
  const linked = (conv.lead_links ?? []).map((l) => l.lead_id);
  const open = await Lead.findOne({ tenant_id: conv.tenant_id, brand_id: conv.brand_id, stage_type: 'open', $or: [{ _id: { $in: linked } }, { client_id: conv.client_id }] })
    .sort({ updated_at: -1 }).select('_id').lean();
  try { return await extractFromChat(await loadScope(admin), conv._id, open ? { lead_id: String(open._id) } : { create_lead: true }, { onlyIfFound: true }); }
  catch (e) {
    // the model side failed (limit reached, key or model wrong, Groq down): the admins hear about it, since nobody is watching an automatic read
    if (String(e?.extra?.code).startsWith('llm_')) await alertAdmins({ kind: 'ai', tenantId: conv.tenant_id, title: /429|rate|limit|quota/i.test(e.message) ? 'The AI agent hit its limit' : 'The AI agent is failing', detail: e.message.slice(0, 250), link: '/chats' });
    throw e;
  }
}

// ---------------------------------------------------------------- the catch-up sweep (every 4 hours)

// The 2-minute read above only sees NEW messages and lives in memory. The sweep is the safety net that makes reading automatic
// whatever happened: a key added later, a restart or deploy that dropped a waiting read, chats replayed after a brand was set
// up, a Groq outage. It needs no state of its own: a chat is "unread" when it has a message newer than its ai_read_at.
//   1. waiting calls (a phone reply whose customer had no chat yet, a failed call) are tried again: the customer's chat may exist now
//   2. every unread chat is read, oldest first, one at a time with a pause between (Groq's free tier allows 8,000 tokens a minute; one read a minute fits)
// AUTO_READ_EVERY_HOURS (default 4), AUTO_READ_GAP_MS (60000 between reads), AUTO_READ_MAX (50 chats per sweep, the rest next time).
// ponytail: a late-arriving OLD message (history sync) is not newer than ai_read_at, so it does not trigger a read by itself.
// Chats the AI has not read up to their last message (one company's when tenantId is given, else all)
const unreadFilter = (tenantId) => ({
  ...(tenantId ? { tenant_id: tenantId } : {}),
  status: { $ne: 'archived' }, customer_message_count: { $gt: 0 },
  $or: [{ ai_read_at: null }, { $expr: { $gt: ['$last_msg_at', '$ai_read_at'] } }],
});

let sweeping = false;
// manual: the "Read all unread chats" button. It still needs a key, but works with AUTO_READ=off (that only stops the automatic reads).
export async function sweepUnread({ gapMs = Number(process.env.AUTO_READ_GAP_MS ?? 60_000), max = Number(process.env.AUTO_READ_MAX ?? 50), tenantId = null, manual = false } = {}) {
  const out = { replayed: 0, read: 0, failed: 0, left: 0 };
  if (sweeping) return { ...out, skipped: 'a sweep is already running' };
  sweeping = true;
  try {
    out.replayed = (await WaInbound.updateMany({ status: { $in: ['unmatched', 'failed'] } }, { $set: { status: 'pending', attempts: 0, error: null } })).modifiedCount;
    if (out.replayed) await drainInbound();
    if ((!manual && process.env.AUTO_READ === 'off') || !llmReady()) return { ...out, skipped: 'the AI is off or has no key' };

    const unread = unreadFilter(tenantId);
    const chats = await Conversation.find(unread).sort({ last_msg_at: 1 }).limit(max).select('_id').lean();
    out.left = Math.max(0, (await Conversation.countDocuments(unread)) - chats.length);
    for (const [i, c] of chats.entries()) {
      try { await autoRead(c._id); out.read++; }
      catch (e) { out.failed++; console.error('sweep read:', e?.message ?? e); if (['llm_not_configured', 'llm_rate_limited'].includes(e?.extra?.code)) break; }   // no key, or Groq's limit is out: the rest wait for the next sweep
      if (gapMs && i < chats.length - 1) await new Promise((ok) => setTimeout(ok, gapMs));
    }
    return out;
  } finally { sweeping = false; }
}

/**
 * The "Read all unread chats" button: answers at once with how many chats are waiting, and reads them in the background
 * (a read takes seconds and there can be dozens, so the request must not wait for them). One company's chats only.
 */
export async function readUnreadNow(tenantId) {
  if (!llmReady()) return { started: false, unread: 0, reason: 'GROQ_API_KEY (or GEMINI_API_KEY) is not set, so chats cannot be read yet' };
  if (sweeping) return { started: false, unread: await Conversation.countDocuments(unreadFilter(tenantId)), reason: 'A read of all chats is already running' };
  const unread = await Conversation.countDocuments(unreadFilter(tenantId));
  if (unread) sweepUnread({ tenantId, manual: true }).then((r) => console.log('manual read of unread chats:', JSON.stringify(r))).catch((e) => console.error('manual read:', e?.message ?? e));
  return { started: unread > 0, unread, reason: unread ? null : 'Every chat has been read already' };
}

/** Starts the sweep: once a minute after start-up (so a deploy never leaves chats unread for hours), then every AUTO_READ_EVERY_HOURS */
export function startAutoReadSweep() {
  if (process.env.AUTO_READ === 'off') return;
  const run = () => sweepUnread().then((r) => console.log('auto read sweep:', JSON.stringify(r))).catch((e) => console.error('auto read sweep:', e?.message ?? e));
  setTimeout(run, 60_000).unref();
  setInterval(run, (Number(process.env.AUTO_READ_EVERY_HOURS) || 4) * 3_600_000).unref();
}

// ---------------------------------------------------------------- checking who is calling

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Is this call really from Meta / our provider? One of these must be set in api/.env, or the webhook refuses everything:
 *   WA_APP_SECRET    Meta's app secret: every call carries X-Hub-Signature-256 = HMAC-SHA256 of the raw body (direct Cloud API)
 *   WA_WEBHOOK_KEY   a long random key put in the webhook URL as ?key=... (for providers that forward without Meta's signature)
 * Returns null when the call is allowed, else the reason.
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

/**
 * Accepts every pending AI suggestion (the "Accept all" button), or only those of runs older than olderThanHours (the automatic
 * pass: a person has had that long to review, after that the AI's values are saved). Goes through decide(), so each value is an
 * ordinary lead edit with the chat as its source, and ones that no longer fit are marked failed. One company's when tenantId is given.
 */
export async function acceptPending({ tenantId = null, olderThanHours = 0, minConfidence = 0 } = {}) {
  const out = { runs: 0, applied: 0, failed: 0 };
  const runs = await Extraction.find({
    ...(tenantId ? { tenant_id: tenantId } : {}),
    'suggestions.status': 'pending',
    ...(olderThanHours ? { created_at: { $lte: new Date(Date.now() - olderThanHours * 3_600_000) } } : {}),
  }).select('_id tenant_id conversation_id suggestions').lean();
  const scopes = new Map();                                                                  // one admin scope per company
  for (const r of runs) {
    try {
      const key = String(r.tenant_id);
      if (!scopes.has(key)) { const a = await User.findOne({ tenant_id: r.tenant_id, role: 'admin', active: true }).sort({ created_at: 1 }); scopes.set(key, a ? await loadScope(a) : null); }
      if (!scopes.get(key)) continue;
      // with a confidence bar (the automatic pass) only values the model was sure of AND whose quote really is in the chat are saved;
      // the rest stay pending for a person. ponytail: such runs are looked at again every pass, cheap while there are few of them.
      let want = {};
      if (minConfidence > 0) {
        const msgs = await Message.find({ conversation_id: r.conversation_id }).select('text').lean();
        const ok = r.suggestions.filter((s) => s.status === 'pending' && (s.confidence ?? 0) >= minConfidence && verify(s, msgs).ok).map((s) => String(s._id));
        if (!ok.length) continue;
        want = { suggestion_ids: ok };
      }
      const d = await decide(scopes.get(key), r._id, want, 'accept');
      out.runs++; out.applied += d.applied; out.failed += d.failed;
    } catch (e) { if (e.status !== 400) console.error('accept pending:', e?.message ?? e); }     // 400 = nothing left pending (someone just decided it)
  }
  return out;
}

/**
 * Every 15 minutes: save the AI's suggestions nobody reviewed within AUTO_ACCEPT_AFTER_HOURS (default 3), but only the ones the model
 * was at least AUTO_ACCEPT_MIN_CONFIDENCE (default 0.8) sure of and whose quote is really in the chat. AUTO_ACCEPT=off stops it.
 * The "Accept all AI changes" button is a person's decision and takes everything.
 */
export function startAutoAccept() {
  if (process.env.AUTO_ACCEPT === 'off') return;
  const hours = Number(process.env.AUTO_ACCEPT_AFTER_HOURS) || 3;
  const minConfidence = Number(process.env.AUTO_ACCEPT_MIN_CONFIDENCE ?? 0.8);
  const run = () => acceptPending({ olderThanHours: hours, minConfidence }).then((r) => { if (r.runs) console.log('auto accept:', JSON.stringify(r)); }).catch((e) => console.error('auto accept:', e?.message ?? e));
  setInterval(run, 15 * 60_000).unref();
}
