// Groq's 429 handling in services/llm.js: wait the time Groq names and retry; give up at once on a long wait.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { complete, retryAfterMs } from '../src/services/llm.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; delete process.env.GROQ_API_KEY; });
const reply = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
const OK = { choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] };

test('reads the wait from the header or the message', () => {
  assert.equal(retryAfterMs(reply(429, '', { 'retry-after': '3' }), ''), 3250);
  assert.equal(retryAfterMs(reply(429, ''), 'Please try again in 7.5s.'), 7750);
  assert.equal(retryAfterMs(reply(429, ''), 'try again in 1m7.5s'), 67750);
});

test('a short 429 is waited out and retried', async () => {
  process.env.GROQ_API_KEY = 'x';
  let calls = 0;
  globalThis.fetch = async () => (++calls === 1 ? reply(429, 'try again in 0.1s') : reply(200, OK));
  assert.equal((await complete({ system: 's', user: 'u' })).text, '{}');
  assert.equal(calls, 2);
});

test('a long 429 fails at once as llm_rate_limited', async () => {
  process.env.GROQ_API_KEY = 'x';
  let calls = 0;
  globalThis.fetch = async () => { calls++; return reply(429, 'Rate limit reached for tokens per day. Please try again in 2h3m1s'); };
  await assert.rejects(complete({ system: 's', user: 'u' }), (e) => e.extra.code === 'llm_rate_limited');
  assert.equal(calls, 1);
});
