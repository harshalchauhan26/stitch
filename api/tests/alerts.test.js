// Admins are told (bell + e-mail) when the AI fails or hits its limit during an automatic read; the same alert within 24
// hours is counted on the one e-mail, and a later good read marks it resolved.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { HttpError } from '../src/lib/errors.js';
import { Conversation, MailOutbox, Notification } from '../src/models/index.js';
import { setLlm } from '../src/services/llm.js';
import { autoRead } from '../src/services/whatsappInbound.js';
import { seedOrg, startApp } from './helpers.js';

let t, o, conv;
before(async () => {
  t = await startApp(); o = await seedOrg(t);
  const account = (await t.api('GET', `/brands/${o.na.id}/whatsapp-accounts`, undefined, o.tokens.priya)).body[0];
  const up = await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: 'WhatsApp Chat with +91 98111 22222.txt', text: '[12/10/26, 10:02:00 AM] +91 98111 22222: Hi, I need a lehenga' }, o.tokens.priya);
  conv = up.body.id;
});
after(async () => { setLlm(null); await t.close(); });

test('a limit error alerts the admin once, even across several failing reads', async () => {
  setLlm(async () => { throw new HttpError(502, 'Groq answered 429: rate limit reached', { code: 'llm_error' }); });
  await assert.rejects(autoRead(conv));
  await Conversation.updateOne({ _id: conv }, { $set: { ai_read_at: null } });
  await assert.rejects(autoRead(conv));
  const n = await Notification.find({ type: 'alert.ai' }).lean();
  assert.equal(n.length, 1);
  assert.match(n[0].title, /hit its limit/);
  assert.equal(await MailOutbox.countDocuments({ type: 'alert.ai' }), 1);

  let [m] = (await t.api('GET', '/mail?type=alert.ai', undefined, o.admin)).body;
  assert.equal(m.alert.count, 2, 'the repeat is counted on the one e-mail');
  assert.match(m.alert.detail, /429/);
  assert.equal(m.alert.resolved_at, null);
  setLlm(async () => JSON.stringify({ new_items: [], suggestions: [] }));
  await Conversation.updateOne({ _id: conv }, { $set: { ai_read_at: null } });
  await autoRead(conv);
  [m] = (await t.api('GET', '/mail?type=alert.ai', undefined, o.admin)).body;
  assert.ok(m.alert.resolved_at, 'a good read resolves it');
});
