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

test('a long 429 with no fallback fails at once as llm_rate_limited', async () => {
  process.env.GROQ_API_KEY = 'x'; process.env.GROQ_FALLBACK_MODELS = '';
  let calls = 0;
  globalThis.fetch = async () => { calls++; return reply(429, 'Rate limit reached for tokens per day. Please try again in 2h3m1s'); };
  await assert.rejects(complete({ system: 's', user: 'u' }), (e) => e.extra.code === 'llm_rate_limited');
  delete process.env.GROQ_FALLBACK_MODELS;
  assert.equal(calls, 1);
});

test('a model that is out for the day hands over to the fallback model', async () => {
  process.env.GROQ_API_KEY = 'x'; process.env.GROQ_MODEL = 'big';
  const tried = [];
  globalThis.fetch = async (_u, o) => { const m = JSON.parse(o.body).model; tried.push(m); return m === 'big' ? reply(429, { error: { message: 'tokens per day (TPD): Limit 200000. Please try again in 2h3m1s' } }) : reply(200, OK); };
  const r = await complete({ system: 's', user: 'u' });
  delete process.env.GROQ_MODEL;
  assert.deepEqual(tried, ['big', 'openai/gpt-oss-20b']);
  assert.equal(r.model, 'openai/gpt-oss-20b');
});

test('with a Gemini key, Gemini goes first and the Groq models are the backups', async () => {
  process.env.GROQ_API_KEY = 'x'; process.env.GROQ_MODEL = 'big'; process.env.GROQ_FALLBACK_MODELS = 'small'; process.env.GEMINI_API_KEY = 'g';
  const tried = [];
  globalThis.fetch = async (u, o) => { tried.push(new URL(u).host + ' ' + JSON.parse(o.body).model); return new URL(u).host.includes('groq') || tried.length > 1 ? reply(200, OK) : reply(429, 'try again in 5h'); };
  const r = await complete({ system: 's', user: 'u' });
  for (const k of ['GROQ_MODEL', 'GROQ_FALLBACK_MODELS', 'GEMINI_API_KEY']) delete process.env[k];
  assert.deepEqual(tried, ['generativelanguage.googleapis.com gemini-3.5-flash-lite', 'api.groq.com big']);
  assert.equal(r.model, 'big');
});

test('a 404 from Gemini (model no longer offered) moves on to Groq', async () => {
  process.env.GROQ_API_KEY = 'x'; process.env.GROQ_MODEL = 'big'; process.env.GEMINI_API_KEY = 'g';
  globalThis.fetch = async (u) => (new URL(u).host.includes('google') ? reply(404, '[{"error":{"code":404,"message":"This model is no longer available to new users"}}]') : reply(200, OK));
  const r = await complete({ system: 's', user: 'u' });
  for (const k of ['GROQ_MODEL', 'GEMINI_API_KEY']) delete process.env[k];
  assert.equal(r.model, 'big');
});

test('three fallbacks are tried in order, then it gives up as llm_rate_limited', async () => {
  process.env.GROQ_API_KEY = 'x'; process.env.GROQ_MODEL = 'big';
  const tried = [];
  globalThis.fetch = async (_u, o) => { tried.push(JSON.parse(o.body).model); return reply(429, 'try again in 5h'); };
  await assert.rejects(complete({ system: 's', user: 'u' }), (e) => e.extra.code === 'llm_rate_limited');
  delete process.env.GROQ_MODEL;
  assert.deepEqual(tried, ['big', 'openai/gpt-oss-20b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant']);
});
