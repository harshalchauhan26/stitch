// How long customers wait for a reply. The clock runs only in working hours, so a message at midnight is not "late" at 9 am.
const MIN = 60_000, DAY = 86_400_000, IST = 330 * MIN;                 // ponytail: one time zone and one set of hours; per-brand hours if a brand needs them
export const WORK = { from: 9, to: 21 };                               // 9 am to 9 pm India time, every day
export const LATE_MIN = 90;                                            // more than 1.5 working hours is a slow reply

/** Working minutes between two times */
export function workMinutes(from, to) {
  const a = +from + IST, b = +to + IST;
  let ms = 0;
  for (let d = Math.floor(a / DAY) * DAY; d < b; d += DAY) ms += Math.max(0, Math.min(b, d + WORK.to * 60 * MIN) - Math.max(a, d + WORK.from * 60 * MIN));
  return ms / MIN;
}

const SILENT = ['reaction', 'edit', 'revoke', 'sticker', 'unsupported', 'errors'];
// "ok", "thank you so much", "sure thanks", a thumbs up: the customer is closing, not asking
const CLOSER = /^(?:(?:ok|okay|okie|kk?|sure|thanks?|thank you|thank u|thankyou|thx|ty|tq|so much|very much|a lot|great|perfect|noted|done|fine|cool|alright|no worries|no problem|welcome|got it|will do|ma'?am|sir|dear|ji|yes|yeah|for the help|for your help)[\s,.!]*)+$/i;
const NO_WORDS = /^[^\p{L}\p{N}?]*$/u;
/** Does this customer message need an answer? Not a reaction, a closing "ok, thanks" or an emoji. A photo or a voice note does. */
export function needsAnswer(m) {
  if (!m || SILENT.includes(m.media)) return false;
  const text = (m.text ?? '').trim();
  if (!text) return !!m.media;
  if (/^(message type unknown|this message is unavailable\.?|\[(edit|revoke) message\])$/i.test(text)) return false;
  return !NO_WORDS.test(text) && !CLOSER.test(text);
}

/** One chat's waits, oldest first: { at, minutes, answered }. A burst of customer messages is one wait, from its first message. */
export function waits(messages, now = new Date()) {
  const out = [];
  let since = null;
  for (const m of messages) {
    if (m.role === 'customer') { if (!since && needsAnswer(m)) since = m.ts; }
    else if (since) { out.push({ at: since, minutes: workMinutes(since, m.ts), answered: true }); since = null; }
  }
  if (since) out.push({ at: since, minutes: workMinutes(since, now), answered: false });
  return out;
}
