// Audit of the AI chat reading, through the API (the §6 checks of the Dec 2026 audit). Read-only unless --rerun.
//
//   STITCH_TOKEN=<admin token> [STITCH_URL=https://stitch-lgh2.onrender.com] node scripts/audit-api.js [--out report.json] [--rerun]
//
// The token is the logged-in app's localStorage "stitch.token". --rerun asks the AI to read again every stale chat and every
// chat with a bad_item exception (POST /conversations/:id/extract on its open lead), then audits again.
// Pass: stale = 0, no accepted or 0.8+ derived money, bad_item = 0, invalid_value = 0, evidence mismatch under 5 %,
// evidence_type filled on every suggestion.
import { writeFileSync } from 'node:fs';
import { numbersIn } from '../src/services/extraction.js';
import { acceptThresholds, autoAcceptable } from '../src/services/whatsappInbound.js';

const STALE_MS = 4.25 * 3_600_000;
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, ' ').trim();

/** get(path) -> parsed JSON. Returns the report for the chats linked to a lead (the latest read of each). */
export async function audit(get, { now = Date.now() } = {}) {
  const list = await get('/conversations?limit=200');
  const r = { chats: 0, suggestions: 0, stale: [], derivedMoney: [], unflagged: 0, quotes: 0, derived: 0, autoCandidates: [], evidenceMiss: 0, exceptions: {}, emptyLong: [], badItemChats: [] };
  for (const c of list.filter((x) => x.lead_ids?.length)) {
    const [conv, runs] = await Promise.all([get(`/conversations/${c.id}?limit=1000`), get(`/conversations/${c.id}/extractions`)]);
    const x = [...runs].sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
    if (!x) continue;
    r.chats++;
    const msgs = conv.messages ?? [];
    const textN = norm(msgs.map((m) => m.text).join(' '));
    const chatNumbers = numbersIn(msgs.map((m) => m.text).join(' \n '));

    // 1. freshness: a customer message more than 4h15m newer than the latest read (a read that found nothing to add, e.g.
    // on a closed lead, counts: ai_read_at)
    const readAt = Math.max(+new Date(x.created_at), conv.ai_read_at ? +new Date(conv.ai_read_at) : 0);
    const late = msgs.filter((m) => m.role === 'customer' && +new Date(m.ts) > readAt);
    if (late.length && now - Math.min(...late.map((m) => +new Date(m.ts))) > STALE_MS) {
      r.stale.push({ id: c.id, new_customer_msgs: late.length, read_at: x.created_at, ai_read_at: conv.ai_read_at ?? null, ai_read_error: conv.ai_read_error ?? null });
    }
    // 2. nothing found in a long chat
    if (!x.suggestions.length && msgs.length >= 20) r.emptyLong.push(c.id);
    for (const s of x.suggestions) {
      r.suggestions++;
      if (!s.evidence_type) r.unflagged++;
      if (s.evidence_type === 'quote') r.quotes++;
      if (s.derived) r.derived++;
      if (s.status === 'pending' && autoAcceptable(s, acceptThresholds())) r.autoCandidates.push({ id: c.id, field: s.field, value: s.value, evidence: s.evidence });
      // 3. money that is not a number in the chat = worked out
      if (s.type === 'currency' && !chatNumbers.some((n) => Math.abs(n - Number(s.value) / 100) < 0.5)) {
        r.derivedMoney.push({ id: c.id, field: s.field, value: s.value / 100, confidence: s.confidence, status: s.status, flagged: !!s.derived });
      }
      // 4. the evidence must be the chat's own words
      const parts = String(s.evidence ?? '').split(/\.\.\.|…|;/).map(norm).filter((p) => p.length >= 4);
      if (parts.some((p) => !textN.includes(p))) r.evidenceMiss++;
    }
    for (const e of x.exceptions ?? []) r.exceptions[e.code] = (r.exceptions[e.code] ?? 0) + 1;
    if ((x.exceptions ?? []).some((e) => e.code === 'bad_item')) r.badItemChats.push(c.id);
  }
  r.evidenceMissRate = r.suggestions ? r.evidenceMiss / r.suggestions : 0;
  r.pass = {
    stale: r.stale.length === 0,
    derived_money: !r.derivedMoney.some((d) => d.status === 'accepted' || (d.confidence ?? 0) >= 0.8),
    bad_item: !r.exceptions.bad_item,
    invalid_value: !r.exceptions.invalid_value,
    evidence: r.evidenceMissRate < 0.05,
    flags_filled: r.unflagged === 0,
  };
  return r;
}

/** Reads again the stale chats and the chats with bad_item exceptions, on the customer's open lead (closed leads are skipped). */
export async function rerun(get, post, report) {
  const out = { read: 0, skipped: [], failed: [] };
  for (const id of [...new Set([...report.stale.map((s) => s.id), ...report.badItemChats])]) {
    const open = (await get(`/conversations/${id}/suggestions`).catch(() => []))[0];             // the customer's open leads on this brand
    if (!open) { out.skipped.push({ id, why: 'no open lead (won or lost): nothing to fill' }); continue; }
    try { await post(`/conversations/${id}/extract`, { lead_id: open.id }); out.read++; }
    catch (e) { out.failed.push({ id, error: e.message }); }
  }
  return out;
}

const summary = (r) => `chats ${r.chats} · suggestions ${r.suggestions} · stale ${r.stale.length} · derived money ${r.derivedMoney.length} (accepted ${r.derivedMoney.filter((d) => d.status === 'accepted').length}) · bad_item ${r.exceptions.bad_item ?? 0} · invalid_value ${r.exceptions.invalid_value ?? 0} · evidence mismatch ${(r.evidenceMissRate * 100).toFixed(1)}% · quotes ${r.quotes} · derived ${r.derived} · flags missing ${r.unflagged} · auto-accept candidates ${r.autoCandidates.length} · empty long chats ${r.emptyLong.length}`;

if (process.argv[1]?.endsWith('audit-api.js')) {
  const base = (process.env.STITCH_URL || 'https://stitch-lgh2.onrender.com').replace(/\/$/, '') + '/api';
  const token = process.env.STITCH_TOKEN;
  if (!token) { console.error('Set STITCH_TOKEN (the app\'s localStorage "stitch.token" of an admin).'); process.exit(1); }
  const call = (method) => async (path, body) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${method} ${path} ${res.status}: ${j?.error ?? ''}`);
    return j;
  };
  const get = call('GET'), post = call('POST');
  const before = await audit(get);
  console.log('before:', summary(before));
  let after = null, reran = null;
  if (process.argv.includes('--rerun')) {
    reran = await rerun(get, post, before);
    console.log(`read again: ${reran.read}, skipped (lead closed): ${reran.skipped.length}, failed: ${reran.failed.length}`);
    after = await audit(get);
    console.log('after: ', summary(after));
  }
  const out = process.argv[process.argv.indexOf('--out') + 1];
  if (process.argv.includes('--out') && out) writeFileSync(out, JSON.stringify({ before, reran, after }, null, 2));
  console.log('pass:', JSON.stringify((after ?? before).pass));
}
