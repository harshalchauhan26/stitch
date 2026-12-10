// The golden set (tests/golden/chats.js) through the whole read: upload, model answer, mapping, checks. Field accuracy must be
// 95 % or more and no value may be dropped silently. By default each chat gets its recorded answer (tests Stitch's handling);
// GOLDEN_LIVE=1 with an AI key asks the real model instead (tests the model and the prompt):
//   GOLDEN_LIVE=1 OPENAI_API_KEY=... node --test tests/golden.test.js
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setLlm } from '../src/services/llm.js';
import { GOLDEN } from './golden/chats.js';
import { seedOrg, startApp } from './helpers.js';

const LIVE = process.env.GOLDEN_LIVE === '1';
let t, o, account;
before(async () => {
  t = await startApp(); o = await seedOrg(t);
  if (!LIVE) for (const k of ['GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];
  account = (await t.api('GET', `/brands/${o.na.id}/whatsapp-accounts`, undefined, o.admin)).body[0];
});
after(async () => { setLlm(null); await t.close(); });

const shown = (x) => (x?.type === 'currency' ? Number(x.value) / 100 : x?.value);
const same = (a, b) => (typeof b === 'number' ? Number(a) === b : String(a ?? '').toLowerCase() === String(b).toLowerCase());

test(`golden set (${LIVE ? 'live model' : 'recorded answers'}): field accuracy ≥ 95 %, nothing dropped`, async () => {
  let checks = 0;
  const misses = [];
  const check = (c, ok, what) => { checks++; if (!ok) misses.push(`${c.name}: ${what}`); };
  for (const [i, c] of GOLDEN.entries()) {
    const phone = `+91 98222 ${40000 + i}`;
    const text = c.lines.map((l, j) => `[01/12/26, 10:${String(j).padStart(2, '0')}:00 AM] ${l.startsWith('S: ') ? `Noor Atelier: ${l.slice(3)}` : `${phone}: ${l}`}`).join('\n');
    const up = await t.api('POST', '/conversations', { whatsapp_account_id: account.id, file_name: `WhatsApp Chat with ${phone}.txt`, text }, o.tokens.priya);
    assert.equal(up.status, 201, JSON.stringify(up.body));
    if (!LIVE) setLlm(async () => JSON.stringify(c.answer));
    const r = await t.api('POST', `/conversations/${up.body.id}/extract`, { create_lead: true, confirm_new_purchase: true }, o.tokens.priya);
    assert.equal(r.status, 201, `${c.name}: ${JSON.stringify(r.body)}`);
    const run = r.body;
    const sug = (f) => run.suggestions.find((x) => x.field === f);
    check(c, run.stats.dropped === 0, `${run.stats.dropped} value(s) dropped without a trace`);
    for (const [f, want] of Object.entries(c.expect ?? {})) {
      const got = sug(f) ?? run.exceptions.find((e) => e.field === f && e.code !== 'conflict');
      check(c, got && same(shown(got), want), `${f} should be ${want}, got ${got ? shown(got) : 'nothing'}`);
    }
    for (const f of c.absent ?? []) check(c, !sug(f), `${f} should not be suggested (got ${shown(sug(f))})`);
    for (const q of c.queued ?? []) {
      const [code, field] = q.split(':');
      check(c, run.exceptions.some((e) => e.code === code && (!field || e.field === field)), `exception ${q} expected, got [${run.exceptions.map((e) => `${e.code}:${e.field}`).join(', ')}]`);
    }
    for (const f of c.derived ?? []) check(c, sug(f)?.derived === true, `${f} should be flagged worked out`);
    for (const f of c.paraphrase ?? []) check(c, sug(f)?.evidence_type === 'paraphrase', `${f} should be marked a paraphrase`);
    if (c.unmapped != null) check(c, run.exceptions.filter((e) => e.code === 'unmapped').length === c.unmapped, `${c.unmapped} unmapped entry(ies) expected, got ${run.exceptions.filter((e) => e.code === 'unmapped').length}`);
  }
  const accuracy = (checks - misses.length) / checks;
  console.log(`golden set: ${GOLDEN.length} chats, ${checks} checks, accuracy ${(accuracy * 100).toFixed(1)} %${misses.length ? `\n  ${misses.join('\n  ')}` : ''}`);
  assert.ok(GOLDEN.length >= 30);
  assert.ok(accuracy >= 0.95, `accuracy ${(accuracy * 100).toFixed(1)} % is under 95 %:\n${misses.join('\n')}`);
  if (!LIVE) assert.deepEqual(misses, [], 'recorded answers must all pass: a miss here is a change in how Stitch handles the model\'s answer');
});
