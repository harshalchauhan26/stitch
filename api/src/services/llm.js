// The only place that calls an LLM (Gemini and/or Groq, both via OpenAI-compatible APIs). Tests swap it with setLlm().
import { HttpError } from '../lib/errors.js';

let override = null;
export const setLlm = (fn) => { override = fn; };
export const llmReady = () => Boolean(override || process.env.GROQ_API_KEY || process.env.GEMINI_API_KEY);

const MAX_WAIT_MS = Number(process.env.LLM_MAX_WAIT_MS ?? 20_000);
/** How long Groq asks us to wait: the retry-after header (seconds), else "try again in 1m7.5s" / "7.5s" in the message. Default 5 s. */
export function retryAfterMs(res, body) {
  const h = Number(res.headers?.get?.('retry-after'));
  if (h > 0) return Math.ceil(h * 1000) + 250;
  const m = /try again in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i.exec(body);
  if (m && (m[1] || m[2] || m[3])) return Math.ceil(((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000) + 250;
  return 5000;
}

/**
 * { system, user } -> { text, model, cutOff }; the model must answer with a JSON object.
 * Env: GROQ_API_KEY / GEMINI_API_KEY (one required, else 503 llm_not_configured), GROQ_MODEL, GROQ_FALLBACK_MODELS,
 * GEMINI_MODEL, EXTRACT_MAX_TOKENS. Provider or network failures become 502 HttpErrors.
 */
export async function complete({ system, user }) {
  if (override) { const r = await override({ system, user }); return typeof r === 'string' ? { text: r, model: 'mock' } : r; }
  const key = process.env.GROQ_API_KEY;
  if (!key && !process.env.GEMINI_API_KEY) throw new HttpError(503, 'GROQ_API_KEY (or GEMINI_API_KEY) is not set, so chats cannot be read yet', { code: 'llm_not_configured' });
  const primary = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
  // Groq's daily token limit is per model: when the main model is out, the next in GROQ_FALLBACK_MODELS (comma list) takes over.
  // Limitation: the first model is retried on every call; caching "out until X" would save one rejected call each time.
  const models = [primary, ...(process.env.GROQ_FALLBACK_MODELS ?? 'openai/gpt-oss-20b,llama-3.3-70b-versatile,llama-3.1-8b-instant').split(',').map((m) => m.trim()).filter((m) => m && m !== primary)];
  // with GEMINI_API_KEY set, Gemini is tried first and the Groq models are the backups
  const gemini = process.env.GEMINI_API_KEY ? { url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', key: process.env.GEMINI_API_KEY } : null;
  const targets = [...(gemini ? [{ ...gemini, model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite' }] : []), ...(key ? models.map((m) => ({ model: m, url: 'https://api.groq.com/openai/v1/chat/completions', key })) : [])];
  let model = targets[0].model, target = targets[0];
  const request = () => fetch(target.url, {
    method: 'POST', signal: AbortSignal.timeout(60_000),
    headers: { authorization: `Bearer ${target.key}`, 'content-type': 'application/json' },
    // The answer counts against Groq's tokens-per-minute limit, so it is capped. gpt-oss models "think" first; low effort
    // keeps that from eating the answer's token budget.
    body: JSON.stringify({
      model, temperature: 0, response_format: { type: 'json_object' }, max_tokens: Number(process.env.EXTRACT_MAX_TOKENS) || 2500,
      ...(/gpt-oss/.test(model) ? { reasoning_effort: 'low' } : {}),
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    }),
  });
  let res;
  try {
   for (target of targets) {
    model = target.model;
    res = await request();
    // 429: wait as long as Groq asks and retry, up to twice; a wait over MAX_WAIT_MS (the daily limit) is not waited for
    for (let i = 0; i < 2 && res.status === 429; i++) {
      const body = await res.clone().text().catch(() => '');
      const wait = retryAfterMs(res, body);
      if (wait > MAX_WAIT_MS) break;
      await new Promise((ok) => setTimeout(ok, wait));
      res = await request();
    }
    if (res.status !== 429 && res.status !== 404) break;               // only 429 and 404 (model not available to this account) try the next model
   }
  } catch (e) { throw new HttpError(502, `Could not reach Groq: ${e.message}`, { code: 'llm_error' }); }
  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    const body = (res.status === 429 ? (() => { try { return JSON.parse(raw).error.message; } catch { return raw; } })() : raw).slice(0, 300);   // 429: just Groq's sentence, not the JSON around it
    const hint = /model_not_found/.test(body) ? ` To fix it, set GROQ_MODEL to a model your Groq account can use (for example openai/gpt-oss-120b; the list is in the Groq console, Playground).` : '';
    throw new HttpError(502, `${/google/.test(target.url) ? 'Gemini' : 'Groq'} (${model}) answered ${res.status}: ${body}${hint}`, { code: res.status === 429 ? 'llm_rate_limited' : /model_not_found/.test(body) ? 'llm_model_not_found' : 'llm_error' });
  }
  const j = await res.json();
  // finish_reason 'length': the answer hit max_tokens and the JSON is incomplete
  return { text: j.choices?.[0]?.message?.content ?? '', model, cutOff: j.choices?.[0]?.finish_reason === 'length' };
}
