// How Stitch reads chats, per tenant (Settings → Reading chats). The server-wide switches still win: AUTO_READ=off and
// AUTO_ACCEPT=off turn reading and auto-adding off for everyone, and without an AI key nothing is read.
import { badRequest } from '../lib/errors.js';
import { Tenant } from '../models/index.js';
import { llmReady, modelDefaults, modelKeys, setModels } from './llm.js';
import { requireRole } from './scope.js';

const WAIT_HOURS = [0, 1, 3, 6, 24];                     // 0 = right away

const PROVIDERS = ['openai', 'gemini', 'groq'];
const MODEL = /^[\w.:/-]{1,80}$/;

/** { auto_read, read_unlinked, auto_accept, accept_after_hours, models }, with the defaults for a tenant that never saved them */
export async function chatSettings(tenantId) {
  const s = (await Tenant.findById(tenantId).select('chat_reading').lean())?.chat_reading ?? {};
  return {
    auto_read: s.auto_read ?? true, read_unlinked: s.read_unlinked ?? true, auto_accept: s.auto_accept ?? true,
    accept_after_hours: s.accept_after_hours ?? (process.env.AUTO_ACCEPT_AFTER_HOURS ? Number(process.env.AUTO_ACCEPT_AFTER_HOURS) : 0),
    models: Object.fromEntries(PROVIDERS.map((p) => [p, s.models?.[p] ?? null])),
  };
}

/** What the Settings page shows: the settings, and whether the server has reading or auto-adding off for everyone */
export async function chatSettingsView(tenantId) {
  return { ...(await chatSettings(tenantId)), model_defaults: modelDefaults(), model_keys: modelKeys(), server_off: { read: process.env.AUTO_READ === 'off' || !llmReady(), accept: process.env.AUTO_ACCEPT === 'off' } };
}

/** Admins only. body: any of the settings; the rest are kept. models: { openai, gemini, groq }, '' or null = the default */
export async function saveChatSettings(scope, body = {}) {
  requireRole(scope, 'admin');
  const set = {};
  for (const k of ['auto_read', 'read_unlinked', 'auto_accept']) {
    if (body[k] === undefined) continue;
    if (typeof body[k] !== 'boolean') throw badRequest(`${k} must be true or false`);
    set[`chat_reading.${k}`] = body[k];
  }
  if (body.accept_after_hours !== undefined) {
    if (!WAIT_HOURS.includes(body.accept_after_hours)) throw badRequest(`accept_after_hours must be one of ${WAIT_HOURS.join(', ')}`);
    set['chat_reading.accept_after_hours'] = body.accept_after_hours;
  }
  for (const p of PROVIDERS) {
    const v = body.models?.[p];
    if (v === undefined) continue;
    const name = typeof v === 'string' ? v.trim() : v;
    if (name && (typeof name !== 'string' || !MODEL.test(name))) throw badRequest(`${p} model must be a model name like gpt-6.1-terra`);
    set[`chat_reading.models.${p}`] = name || null;
  }
  if (Object.keys(set).length) await Tenant.updateOne({ _id: scope.tenantId }, { $set: set });
  const view = await chatSettingsView(scope.tenantId);
  if (body.models) setModels(view.models);                    // the next read uses them; no restart
  return view;
}
