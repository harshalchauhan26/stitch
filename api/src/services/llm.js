// The one place that talks to the LLM (Groq's OpenAI-compatible chat API). Everything else in the app asks this file for a
// completion, so changing provider or model later means changing only this file. Tests swap it with setLlm(), which is how
// the extraction tests run without a key or a network.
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
 * { system, user } -> { text, model, cutOff }. The model must answer with a JSON object.
 * Settings come from the environment (api/.env), see .env.example:
 *   GROQ_API_KEY        required; without it a read fails with 503 llm_not_configured (uploading chats still works)
 *   GROQ_MODEL          which Groq model to use (a key only sees the models its organisation has access to)
 *   EXTRACT_MAX_TOKENS  size cap for the answer
 * Problems are turned into plain HttpErrors so the screen shows a readable message: 503 not configured, 502 for anything the
 * model or the network did (including Groq's "too many tokens per minute" answer, passed through as written).
 */
export async function complete({ system, user }) {
  if (override) { const r = await override({ system, user }); return typeof r === 'string' ? { text: r, model: 'mock' } : r; }
  const key = process.env.GROQ_API_KEY;
  if (!key && !process.env.GEMINI_API_KEY) throw new HttpError(503, 'GROQ_API_KEY (or GEMINI_API_KEY) is not set, so chats cannot be read yet', { code: 'llm_not_configured' });
  const primary = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
  // Groq's daily token limit is per model: when the main model is out for the day, the next one in GROQ_FALLBACK_MODELS (comma list) takes over.
  // ponytail: the first model is tried again on every call; a cache of "out until X" would save one rejected call each time.
  const models = [primary, ...(process.env.GROQ_FALLBACK_MODELS ?? 'openai/gpt-oss-20b,llama-3.3-70b-versatile,llama-3.1-8b-instant').split(',').map((m) => m.trim()).filter((m) => m && m !== primary)];
  // Google's Gemini through its OpenAI-compatible endpoint (a free key from Google AI Studio works). When GEMINI_API_KEY is set it is the
  // FIRST choice and the Groq models above are the backups; without it, Groq alone as before.
  const gemini = process.env.GEMINI_API_KEY ? { url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', key: process.env.GEMINI_API_KEY } : null;
  const targets = [...(gemini ? [{ ...gemini, model: process.env.GEMINI_MODEL || 'gemini-2.5-flash' }] : []), ...(key ? models.map((m) => ({ model: m, url: 'https://api.groq.com/openai/v1/chat/completions', key })) : [])];
  let model = targets[0].model, target = targets[0];
  const request = () => fetch(target.url, {
    method: 'POST', signal: AbortSignal.timeout(60_000),
    headers: { authorization: `Bearer ${target.key}`, 'content-type': 'application/json' },
    // temperature 0: the same chat should give the same answer. response_format json_object: Groq only answers with JSON.
    // The answer counts against Groq's tokens-per-minute limit too, so it is capped (EXTRACT_MAX_TOKENS to change).
    // gpt-oss models "think" before answering; low effort keeps that thinking from eating the answer's token budget.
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
    // 429 = Groq's per-minute limit. It says how long to wait ("try again in 7.5s"): wait that long and retry, up to twice.
    // A long wait (the daily limit, minutes or hours) is not waited for: it fails at once with llm_rate_limited.
    for (let i = 0; i < 2 && res.status === 429; i++) {
      const body = await res.clone().text().catch(() => '');
      const wait = retryAfterMs(res, body);
      if (wait > MAX_WAIT_MS) break;
      await new Promise((ok) => setTimeout(ok, wait));
      res = await request();
    }
    if (res.status !== 429 && res.status !== 404) break;               // worked, or failed for another reason: do not switch model
    if (res.status === 404 && !/model_not_found/.test(await res.clone().text().catch(() => ''))) break;   // 404 only means "this account cannot use that model" when it says so
   }
  } catch (e) { throw new HttpError(502, `Could not reach Groq: ${e.message}`, { code: 'llm_error' }); }
  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    const body = (res.status === 429 ? (() => { try { return JSON.parse(raw).error.message; } catch { return raw; } })() : raw).slice(0, 300);   // 429: just Groq's sentence, not the JSON around it
    // 404 model_not_found: the key is fine but its Groq organisation cannot use this model. The fix is a setting, so say so.
    const hint = /model_not_found/.test(body) ? ` To fix it, set GROQ_MODEL to a model your Groq account can use (for example openai/gpt-oss-120b; the list is in the Groq console, Playground).` : '';
    throw new HttpError(502, `Groq answered ${res.status}: ${body}${hint}`, { code: res.status === 429 ? 'llm_rate_limited' : /model_not_found/.test(body) ? 'llm_model_not_found' : 'llm_error' });
  }
  const j = await res.json();
  // finish_reason 'length' means the answer hit max_tokens and the JSON is incomplete: reported as cutOff by the caller
  return { text: j.choices?.[0]?.message?.content ?? '', model, cutOff: j.choices?.[0]?.finish_reason === 'length' };
}
