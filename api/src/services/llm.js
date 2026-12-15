// The only place that calls an LLM. Order: OpenAI, then Gemini, then Groq models — each used only when its key is set,
// each via the OpenAI-compatible chat API. Tests swap it with setLlm().
import { HttpError } from '../lib/errors.js';

let override = null;
export const setLlm = (fn) => { override = fn; };
const KEYS = ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY'];
export const llmReady = () => Boolean(override || KEYS.some((k) => process.env[k]));
/** The model a read uses when nothing fails: older reads by another model are read again (whatsappInbound.backfillReads) */
export const primaryModel = () => targets()[0]?.model ?? null;
export const NO_KEY = 'OPENAI_API_KEY, GEMINI_API_KEY or GROQ_API_KEY must be set before chats can be read';

// Model names typed in Settings → Reading chats win over OPENAI_MODEL / GEMINI_MODEL / GROQ_MODEL; the keys stay in the env.
// ponytail: one set per server (the keys are per server too); per-tenant models would need the tenant passed into complete()
let saved = {};
export const setModels = (m) => { saved = m ?? {}; };
const DEFAULTS = { openai: 'gpt-6.1-terra', gemini: 'gemini-3.5-flash-lite', groq: 'llama-3.3-70b-versatile' };
/** What an empty box in Settings means: the env name, else the built-in one; and which services have a key */
export const modelDefaults = () => ({
  openai: process.env.OPENAI_MODEL || DEFAULTS.openai, gemini: process.env.GEMINI_MODEL || DEFAULTS.gemini, groq: process.env.GROQ_MODEL || DEFAULTS.groq,
});
export const modelKeys = () => ({ openai: Boolean(process.env.OPENAI_API_KEY), gemini: Boolean(process.env.GEMINI_API_KEY), groq: Boolean(process.env.GROQ_API_KEY) });

const MAX_WAIT_MS = Number(process.env.LLM_MAX_WAIT_MS ?? 20_000);
/** How long a 429 asks us to wait: the retry-after header (seconds), else "try again in 1m7.5s" / "7.5s" in the message. Default 5 s. */
export function retryAfterMs(res, body) {
  const h = Number(res.headers?.get?.('retry-after'));
  if (h > 0) return Math.ceil(h * 1000) + 250;
  const m = /try again in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i.exec(body);
  if (m && (m[1] || m[2] || m[3])) return Math.ceil(((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000) + 250;
  return 5000;
}

/** Every model to try, in order. Groq's daily token limit is per model, so it has several (GROQ_FALLBACK_MODELS, comma list). */
function targets() {
  const env = process.env, out = [];
  const def = modelDefaults();
  // gpt-5-mini was shut down on 11 Dec 2026: gpt-6.1-terra is OpenAI's listed replacement
  if (env.OPENAI_API_KEY) out.push({ name: 'OpenAI', model: saved.openai || def.openai, key: env.OPENAI_API_KEY, url: 'https://api.openai.com/v1/chat/completions' });
  if (env.GEMINI_API_KEY) out.push({ name: 'Gemini', model: saved.gemini || def.gemini, key: env.GEMINI_API_KEY, url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions' });
  if (env.GROQ_API_KEY) {
    const primary = saved.groq || def.groq;   // backups only: the small gpt-oss-20b / llama-8b misread chats (Dec 2026 audit)
    const rest = (env.GROQ_FALLBACK_MODELS ?? 'openai/gpt-oss-120b').split(',').map((m) => m.trim()).filter((m) => m && m !== primary);
    for (const model of [primary, ...rest]) out.push({ name: 'Groq', model, key: env.GROQ_API_KEY, url: 'https://api.groq.com/openai/v1/chat/completions' });
  }
  return out;
}

// OpenAI's reasoning models (gpt-5 and later, o-series) refuse temperature and max_tokens; gpt-oss on Groq also "thinks" first.
// Low effort keeps the thinking from eating the answer's token budget.
function body(t, system, user) {
  const maxTokens = Number(process.env.EXTRACT_MAX_TOKENS) || 4000;
  const reasoning = t.name === 'OpenAI' ? /^(gpt-([5-9]|\d{2})|o\d)/.test(t.model) : /gpt-oss/.test(t.model);
  return JSON.stringify({
    model: t.model, response_format: { type: 'json_object' },
    ...(t.name === 'OpenAI' ? { max_completion_tokens: reasoning ? maxTokens * 2 : maxTokens } : { max_tokens: maxTokens }),
    ...(reasoning ? { reasoning_effort: 'low' } : { temperature: 0 }),
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  });
}

const errorText = (raw) => ((() => { try { return JSON.parse(raw).error.message; } catch { return raw; } })() || raw).slice(0, 300);
const send = (t, system, user, ms = 60_000) => fetch(t.url, { method: 'POST', signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${t.key}`, 'content-type': 'application/json' }, body: body(t, system, user) });

/** Settings → Test: one tiny request to every model in the chain, in parallel. [{ name, model, ok, error }] */
export async function testModels() {
  return Promise.all(targets().map(async (t) => {
    try {
      const res = await send(t, 'Answer with the JSON object {"ok": true}.', 'Are you there?', 30_000);
      return { name: t.name, model: t.model, ok: res.ok, error: res.ok ? null : `${res.status}: ${errorText(await res.text().catch(() => ''))}` };
    } catch (e) { return { name: t.name, model: t.model, ok: false, error: e.message }; }
  }));
}

/**
 * { system, user } -> { text, model, cutOff }; the model must answer with a JSON object.
 * Any failure (limit, bad key, outage, model gone) moves on to the next model; when all fail, a 502 names each one.
 * A short 429 is waited out and retried up to twice; a long one (a daily limit, over LLM_MAX_WAIT_MS) is not.
 */
export async function complete({ system, user }) {
  if (override) { const r = await override({ system, user }); return typeof r === 'string' ? { text: r, model: 'mock' } : r; }
  // LLM_FALLBACK=off: one model for every read (the first configured); a failed read is retried later instead
  const list = process.env.LLM_FALLBACK === 'off' ? targets().slice(0, 1) : targets();
  if (!list.length) throw new HttpError(503, NO_KEY, { code: 'llm_not_configured' });
  const fails = [], retired = [];
  let last = null;
  for (const t of list) {
    let res;
    try {
      res = await send(t, system, user);
      for (let i = 0; i < 2 && res.status === 429; i++) {
        const text = await res.clone().text().catch(() => '');
        const wait = retryAfterMs(res, text);
        if (wait > MAX_WAIT_MS || /insufficient_quota/.test(text)) break;   // out of credit: waiting will not help
        await new Promise((ok) => setTimeout(ok, wait));
        res = await send(t, system, user);
      }
    } catch (e) { fails.push(`${t.name} (${t.model}) unreachable: ${e.message}`); last = { status: 0, body: '' }; continue; }
    if (res.ok) {
      const j = await res.json();
      // finish_reason 'length': the answer hit the token cap and the JSON is incomplete
      return { text: j.choices?.[0]?.message?.content ?? '', model: t.model, cutOff: j.choices?.[0]?.finish_reason === 'length' };
    }
    const raw = await res.text().catch(() => '');
    const msg = errorText(raw);
    fails.push(`${t.name} (${t.model}) answered ${res.status}: ${msg}`);
    // a shut-down or unknown model never comes back on its own: someone has to set a new model name
    if (res.status === 404 || /model_not_found|deprecated|no longer available|does not exist/i.test(msg)) retired.push(`${t.name} ${t.model}`);
    last = { status: res.status, body: raw };
  }
  const code = last.status === 429 ? 'llm_rate_limited' : /model_not_found/.test(last.body) ? 'llm_model_not_found' : 'llm_error';
  throw new HttpError(502, fails.join(' | '), { code, retired });
}
