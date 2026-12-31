// API client. In development Vite proxies /api to :4000.
const KEY = 'stitch.token';
export const getToken = () => localStorage.getItem(KEY);
const setToken = (t) => (t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY));

const BASE = import.meta.env.VITE_API_URL || '/api';

async function req(method, url, body) {
  const token = getToken();
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, ...data });
  return data;
}
const qs = (o = {}) => { const p = new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '' && v !== 'ALL')); return p.toString() ? `?${p}` : ''; };

export default {
  login: async (email, password) => { const r = await req('POST', '/auth/login', { email, password }); setToken(r.token); },
  logout: async () => setToken(null),
  me: () => req('GET', '/me'),

  // org + settings
  brands: () => req('GET', '/brands'),
  checkBrand: (q) => req('GET', `/brands/check${qs(q)}`),
  createBrand: (body) => req('POST', '/brands', body),
  updateBrand: (id, body) => req('PATCH', `/brands/${id}`, body),
  loopBrands: () => req('GET', '/loop/brands'),
  whatsappAccounts: (brandId) => req('GET', `/brands/${brandId}/whatsapp-accounts`),
  addWhatsappAccount: (brandId, phone, displayName) => req('POST', `/brands/${brandId}/whatsapp-accounts`, { phone, ...(displayName ? { display_name: displayName } : {}) }),
  renameWhatsappAccount: (accountId, displayName) => req('PATCH', `/whatsapp-accounts/${accountId}`, { display_name: displayName }),
  apiKeys: () => req('GET', '/api-keys'),
  addApiKey: (body) => req('POST', '/api-keys', body),
  revokeApiKey: (id) => req('POST', `/api-keys/${id}/revoke`, {}),
  payperwaEndpoints: () => req('GET', '/whatsapp/payperwa-endpoints'),
  addPayperwaEndpoint: (name, secret) => req('POST', '/whatsapp/payperwa-endpoints', { name, secret }),
  updatePayperwaEndpoint: (id, body) => req('PATCH', `/whatsapp/payperwa-endpoints/${id}`, body),
  deletePayperwaEndpoint: (id) => req('DELETE', `/whatsapp/payperwa-endpoints/${id}`),
  setPayperwaChannel: (accountId, channelId) => req('PUT', `/whatsapp-accounts/${accountId}/payperwa-channel`, { channel_id: channelId }),
  templates: () => req('GET', '/templates'),
  brandFields: (id) => req('GET', `/brands/${id}/fields`),
  addBrandField: (id, body) => req('POST', `/brands/${id}/fields`, body),
  updateBrandField: (id, key, body) => req('PATCH', `/brands/${id}/fields/${key}`, body),
  // moveLeadsTo: where a removed stage's leads go; without it, removing a stage that has leads is refused.
  savePipeline: (id, stages, moveLeadsTo) => req('PUT', `/brands/${id}/pipeline`, { stages, move_leads_to: moveLeadsTo }),
  teams: () => req('GET', '/teams'),
  createTeam: (body) => req('POST', '/teams', body),
  updateTeam: (id, body) => req('PATCH', `/teams/${id}`, body),
  users: () => req('GET', '/users'),
  createUser: (body) => req('POST', '/users', body),
  updateUser: (id, body) => req('PATCH', `/users/${id}`, body),
  products: (brand) => req('GET', `/products${qs({ brand })}`),                  // active products only, for the pickers
  productList: (q) => req('GET', `/products${qs(q)}`),                           // q.active = 'all' includes switched-off ones
  createProduct: (body) => req('POST', '/products', body),
  updateProduct: (id, body) => req('PATCH', `/products/${id}`, body),
  productChats: (id) => req('GET', `/products/${id}/chats`),
  syncProducts: (brandId) => req('POST', `/brands/${brandId}/products/sync`, {}), // from the brand's Shopify store

  // leads
  leads: (q) => req('GET', `/leads${qs(q)}`),
  leadGroups: (q) => req('GET', `/leads/groups${qs(q)}`),
  setLeadGroup: (id, group) => req('POST', `/leads/${id}/group`, { group }),
  lead: (id) => req('GET', `/leads/${id}`),
  createLead: (body) => req('POST', '/leads', body),
  readChat: (body) => req('POST', '/leads/read-chat', body),
  updateLead: (id, body) => req('PATCH', `/leads/${id}`, body),
  moveLead: (id, body) => req('POST', `/leads/${id}/stage`, body),
  loseLead: (id, body) => req('POST', `/leads/${id}/lost`, body),
  reopenLead: (id, body) => req('POST', `/leads/${id}/reopen`, body),
  leadEvents: (id) => req('GET', `/leads/${id}/events`),
  leadChats: (id, messages) => req('GET', `/leads/${id}/conversations${qs({ messages })}`),   // its chats, newest first, with the last N messages
  leadPayments: (id) => req('GET', `/leads/${id}/payments`),
  addLeadPayment: (id, body) => req('POST', `/leads/${id}/payments`, body),
  updatePayment: (id, body) => req('PATCH', `/payments/${id}`, body),
  leadIssues: (id) => req('GET', `/leads/${id}/issues`),
  addIssue: (id, body) => req('POST', `/leads/${id}/issues`, body),
  updateIssue: (id, body) => req('PATCH', `/issues/${id}`, body),
  gaps: (q) => req('GET', `/gaps${qs(q)}`),

  // orders
  orders: (q) => req('GET', `/orders${qs(q)}`),
  order: (id) => req('GET', `/orders/${id}`),
  updateOrder: (id, body) => req('PATCH', `/orders/${id}`, body),
  moveOrder: (id, body) => req('POST', `/orders/${id}/stage`, body),
  orderEvents: (id) => req('GET', `/orders/${id}/events`),
  addOrderPayment: (id, body) => req('POST', `/orders/${id}/payments`, body),
  correct: (orderId, itemId, body) => req('POST', `/orders/${orderId}/items/${itemId}/customisations`, body),
  versions: (orderId, itemId, kind) => req('GET', `/orders/${orderId}/items/${itemId}/customisations${qs({ kind })}`),
  signOff: (id) => req('POST', `/customisations/${id}/sign-off`, {}),
  approve: (id) => req('POST', `/customisations/${id}/approve`, {}),
  orderDispatches: (id) => req('GET', `/orders/${id}/dispatches`),
  dispatches: (q) => req('GET', `/dispatches${qs(q)}`),
  dispatchCheck: (id, body) => req('PATCH', `/orders/${id}/dispatch-check`, body),
  addDispatch: (id, body) => req('POST', `/orders/${id}/dispatches`, body),
  updateDispatch: (id, body) => req('PATCH', `/dispatches/${id}`, body),
  weekly: (q) => req('GET', `/dispatches/weekly${qs(q)}`),

  // chats -> leads: upload an export, let the model read it, accept or dismiss what it proposed
  clients: (q) => req('GET', `/clients${qs(q)}`),
  conversations: (q) => req('GET', `/conversations${qs(q)}`),
  conversation: (id, q) => req('GET', `/conversations/${id}${qs(q)}`),
  inbound: () => req('GET', '/whatsapp/inbound'),                                 // admin: latest webhook calls
  inboundStats: () => req('GET', '/whatsapp/inbound-stats'),                       // admin: totals over every stored call
  retryInbound: (id) => req('POST', `/whatsapp/inbound/${id}/retry`, {}),
  placeInbound: (id, account_id) => req('POST', `/whatsapp/inbound/${id}/place`, { account_id }),   // put a waiting phone reply on a brand number
  deleteInbound: (id) => req('DELETE', `/whatsapp/inbound/${id}`),
  unreadCount: () => req('GET', '/unread-chats'),                                   // admin: { unread }
  readUnread: () => req('POST', '/conversations/read-unread', {}),                // admin: runs in the background
  chatReading: () => req('GET', '/settings/chat-reading'),                        // Settings → Reading chats
  saveChatReading: (body) => req('PUT', '/settings/chat-reading', body),          // admin
  testModels: () => req('POST', '/settings/chat-reading/test'),                     // admin: one tiny request to each AI model
  uploadChat: (body) => req('POST', '/conversations', body),
  chatLeads: (id) => req('GET', `/conversations/${id}/suggestions`),              // the customer's open leads with this brand
  extract: (id, body) => req('POST', `/conversations/${id}/extract`, body),       // { lead_id } or { create_lead: true, owner_id?, confirm_new_purchase? }
  chatExtractions: (id) => req('GET', `/conversations/${id}/extractions`),        // latest first
  leadExtractions: (id) => req('GET', `/leads/${id}/extractions`),
  leadAttention: (id) => req('GET', `/leads/${id}/attention`),
  resolveAttention: (id, entry, body) => req('POST', `/leads/${id}/attention/${entry}`, body),   // { action: 'apply', field, item_id?, value } | { action: 'dismiss' }
  acceptAll: () => req('POST', '/extractions/accept-all', {}),                      // admin
  qa: () => req('GET', '/qa'),                                                     // admin: latest daily AI audit + history
  runQa: () => req('POST', '/qa/run', {}),
  moveQa: (body) => req('POST', '/qa/move', body),                                 // admin: { lead_id, item_id, from, to (none = clear), value }
  keepQa: (body) => req('POST', '/qa/keep', body),                                 // admin: { run_id, suggestion_id, new_run_id, new_suggestion_id }
  addQaWord: (field, word) => req('POST', '/qa/add-word', { field, word }),        // admin: a learned word becomes a rule
  acceptExtraction: (id, ids) => req('POST', `/extractions/${id}/accept`, { suggestion_ids: ids }),    // ids omitted = all pending
  dismissExtraction: (id, ids) => req('POST', `/extractions/${id}/dismiss`, { suggestion_ids: ids }),
  revertExtraction: (id, ids) => req('POST', `/extractions/${id}/revert`, { suggestion_ids: ids }),     // Undo: back to pending, earlier values restored
  inbox: (q) => req('GET', `/inbox${qs(q)}`),                                     // chats with last message, lead and status
  analytics: (days) => req('GET', `/overview/analytics${qs({ days })}`),               // Overview, admins
  followUps: (q) => req('GET', `/overview/follow-ups${qs(q)}`),
  home: (q) => req('GET', `/home${qs(q)}`),                                       // Home: counts, needs-you list, due this week

  // e-mails to the team (docs/MAILER.md), admins only
  mails: (q) => req('GET', `/mail${qs(q)}`),                                      // the last 100
  retryMail: (id) => req('POST', `/mail/${id}/retry`, {}),

  notifications: (q) => req('GET', `/notifications${qs(q)}`),
  readAll: () => req('POST', '/notifications/read-all', {}),
};
