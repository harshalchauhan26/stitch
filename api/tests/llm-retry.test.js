// services/llm.js: provider order (OpenAI, Gemini, Groq), fallback on failure, and 429 waits.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { complete, retryAfterMs } from '../src/services/llm.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; for (const k of ['GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'OPENAI_MODEL']) delete process.env[k]; });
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
  assert.deepEqual(tried, ['big', 'openai/gpt-oss-120b']);
  assert.equal(r.model, 'openai/gpt-oss-120b');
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

test('the fallbacks are tried in order, then it gives up as llm_rate_limited', async () => {
  process.env.GROQ_API_KEY = 'x'; process.env.GROQ_MODEL = 'big';
  const tried = [];
  globalThis.fetch = async (_u, o) => { tried.push(JSON.parse(o.body).model); return reply(429, 'try again in 5h'); };
  await assert.rejects(complete({ system: 's', user: 'u' }), (e) => e.extra.code === 'llm_rate_limited');
  delete process.env.GROQ_MODEL;
  assert.deepEqual(tried, ['big', 'openai/gpt-oss-120b']);
});

test('order is OpenAI, then Gemini, then Groq; any failure (bad key, no credit) moves on', async () => {
  process.env.OPENAI_API_KEY = 'o'; process.env.GEMINI_API_KEY = 'g'; process.env.GROQ_API_KEY = 'x'; process.env.GROQ_MODEL = 'big';
  const tried = [];
  globalThis.fetch = async (u, o) => {
    const host = new URL(u).host; tried.push(host);
    if (host.includes('openai.com')) return reply(401, { error: { message: 'Incorrect API key provided' } });
    if (host.includes('google')) return reply(429, { error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } });
    return reply(200, OK);
  };
  const r = await complete({ system: 's', user: 'u' });
  delete process.env.GROQ_MODEL;
  assert.deepEqual(tried, ['api.openai.com', 'generativelanguage.googleapis.com', 'api.groq.com'], 'no waiting on an out-of-credit 429');
  assert.equal(r.model, 'big');
});

test('OpenAI answers first when it works, with the parameters its model accepts', async () => {
  process.env.OPENAI_API_KEY = 'o'; process.env.GROQ_API_KEY = 'x';
  const bodies = [];
  globalThis.fetch = async (_u, o) => { bodies.push(JSON.parse(o.body)); return reply(200, OK); };
  assert.equal((await complete({ system: 's', user: 'u' })).model, 'gpt-6.1-terra');
  assert.equal(bodies.length, 1, 'Groq is not called');
  const b = bodies[0];
  assert.deepEqual([b.temperature, b.max_tokens, b.reasoning_effort, b.max_completion_tokens > 0], [undefined, undefined, 'low', true], 'gpt-5 and later refuse temperature and max_tokens');
  process.env.OPENAI_MODEL = 'gpt-4.1-mini';
  await complete({ system: 's', user: 'u' });
  assert.deepEqual([bodies[1].temperature, bodies[1].reasoning_effort], [0, undefined], 'a non-reasoning model keeps temperature 0');
});

test('when every provider fails, the error names each one', async () => {
  process.env.OPENAI_API_KEY = 'o'; process.env.GROQ_API_KEY = 'x'; process.env.GROQ_FALLBACK_MODELS = '';
  globalThis.fetch = async (u) => (new URL(u).host.includes('openai.com') ? reply(500, 'boom') : reply(429, 'try again in 5h'));
  await assert.rejects(complete({ system: 's', user: 'u' }), (e) => /OpenAI \(gpt-6.1-terra\) answered 500/.test(e.message) && /Groq/.test(e.message) && e.extra.code === 'llm_rate_limited');
  delete process.env.GROQ_FALLBACK_MODELS;
});

test('a shut-down model is named, so the alert does not blame a rate limit', async () => {
  process.env.OPENAI_API_KEY = 'o'; process.env.GROQ_API_KEY = 'x'; process.env.GROQ_FALLBACK_MODELS = '';
  globalThis.fetch = async (u) => (new URL(u).host.includes('openai.com')
    ? reply(404, JSON.stringify({ error: { message: 'The model `gpt-6.1-terra` has been deprecated', code: 'model_not_found' } })) : reply(429, 'try again in 5h'));
  await assert.rejects(complete({ system: 's', user: 'u' }), (e) => e.extra.code === 'llm_rate_limited' && e.extra.retired.join() === 'OpenAI gpt-6.1-terra');
  delete process.env.GROQ_FALLBACK_MODELS;
});
