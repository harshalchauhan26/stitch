// The one API client for the Stitch API (api/). Vite proxies /api to :4000 in development.
const KEY = 'stitch.token';
export const getToken = () => localStorage.getItem(KEY);
export const setToken = (t) => (t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY));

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
  whatsappAccounts: (brandId) => req('GET', `/brands/${brandId}/whatsapp-accounts`),
  addWhatsappAccount: (brandId, phone, displayName) => req('POST', `/brands/${brandId}/whatsapp-accounts`, { phone, ...(displayName ? { display_name: displayName } : {}) }),
  renameWhatsappAccount: (accountId, displayName) => req('PATCH', `/whatsapp-accounts/${accountId}`, { display_name: displayName }),
  payperwaEndpoints: () => req('GET', '/whatsapp/payperwa-endpoints'),                // admin: the PayPerWA webhooks added in Settings
  addPayperwaEndpoint: (name, secret) => req('POST', '/whatsapp/payperwa-endpoints', { name, secret }),
  updatePayperwaEndpoint: (id, body) => req('PATCH', `/whatsapp/payperwa-endpoints/${id}`, body),
  deletePayperwaEndpoint: (id) => req('DELETE', `/whatsapp/payperwa-endpoints/${id}`),
  setPayperwaChannel: (accountId, channelId) => req('PUT', `/whatsapp-accounts/${accountId}/payperwa-channel`, { channel_id: channelId }),
  templates: () => req('GET', '/templates'),
  brandFields: (id) => req('GET', `/brands/${id}/fields`),
  addBrandField: (id, body) => req('POST', `/brands/${id}/fields`, body),
  updateBrandField: (id, key, body) => req('PATCH', `/brands/${id}/fields/${key}`, body),
  // moveLeadsTo (optional): where the leads of a removed stage go. Left out, a removed stage that still has leads is refused.
  savePipeline: (id, stages, moveLeadsTo) => req('PUT', `/brands/${id}/pipeline`, { stages, move_leads_to: moveLeadsTo }),
  teams: () => req('GET', '/teams'),
  createTeam: (body) => req('POST', '/teams', body),
  updateTeam: (id, body) => req('PATCH', `/teams/${id}`, body),
  users: () => req('GET', '/users'),
  createUser: (body) => req('POST', '/users', body),
  updateUser: (id, body) => req('PATCH', `/users/${id}`, body),
  products: (brand) => req('GET', `/products${qs({ brand })}`),                  // active products of a brand, for the pickers
  // the Products page: q = search text, active: 'all' also lists the switched-off ones
  productList: (q) => req('GET', `/products${qs(q)}`),
  createProduct: (body) => req('POST', '/products', body),                       // { brand_id, sku, name, category?, base_price (paise)?, lead_time_days? }
  updateProduct: (id, body) => req('PATCH', `/products/${id}`, body),
  syncProducts: (brandId) => req('POST', `/brands/${brandId}/products/sync`, {}), // pull the brand's active products from its Shopify store

  // leads
  leads: (q) => req('GET', `/leads${qs(q)}`),
  lead: (id) => req('GET', `/leads/${id}`),
  createLead: (body) => req('POST', '/leads', body),
  updateLead: (id, body) => req('PATCH', `/leads/${id}`, body),
  moveLead: (id, body) => req('POST', `/leads/${id}/stage`, body),
  loseLead: (id, body) => req('POST', `/leads/${id}/lost`, body),
  reopenLead: (id, body) => req('POST', `/leads/${id}/reopen`, body),
  leadEvents: (id) => req('GET', `/leads/${id}/events`),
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
  addDispatch: (id, body) => req('POST', `/orders/${id}/dispatches`, body),
  updateDispatch: (id, body) => req('PATCH', `/dispatches/${id}`, body),
  weekly: (q) => req('GET', `/dispatches/weekly${qs(q)}`),

  // chats -> leads (docs/wp-groq.md): upload an export, let the model read it, accept or dismiss what it proposed
  clients: (q) => req('GET', `/clients${qs(q)}`),                                 // the Chats list shows the customer's name and number
  conversations: (q) => req('GET', `/conversations${qs(q)}`),                     // stored chats the caller can see
  conversation: (id, q) => req('GET', `/conversations/${id}${qs(q)}`),           // one chat with its first messages (q.limit)
  inbound: () => req('GET', '/whatsapp/inbound'),                                 // admin: the latest webhook calls and what Stitch did with each
  inboundStats: () => req('GET', '/whatsapp/inbound-stats'),                       // admin: real totals over every stored call (the list is the latest 100)
  retryInbound: (id) => req('POST', `/whatsapp/inbound/${id}/retry`, {}),         // admin: process an unmatched or failed call again
  placeInbound: (id, account_id) => req('POST', `/whatsapp/inbound/${id}/place`, { account_id }),   // admin: put a waiting phone reply on a brand number
  deleteInbound: (id) => req('DELETE', `/whatsapp/inbound/${id}`),                  // admin: remove an unmatched or failed call
  readUnread: () => req('POST', '/conversations/read-unread', {}),                // admin: read every chat the AI has not read yet, in the background
  uploadChat: (body) => req('POST', '/conversations', body),                      // { whatsapp_account_id, file_name, text, client_phone?, client_name? }
  chatLeads: (id) => req('GET', `/conversations/${id}/suggestions`),              // the customer's open leads with this brand: what the chat could fill
  extract: (id, body) => req('POST', `/conversations/${id}/extract`, body),       // { lead_id } or { create_lead: true, owner_id?, confirm_new_purchase? }
  chatExtractions: (id) => req('GET', `/conversations/${id}/extractions`),        // earlier reads of this chat, latest first
  leadExtractions: (id) => req('GET', `/leads/${id}/extractions`),                // earlier reads for this lead (the drawer shows the one with pending values)
  acceptAll: () => req('POST', '/extractions/accept-all', {}),                      // admin: accept every pending AI suggestion now
  acceptExtraction: (id, ids) => req('POST', `/extractions/${id}/accept`, { suggestion_ids: ids }),    // ids omitted = all pending
  dismissExtraction: (id, ids) => req('POST', `/extractions/${id}/dismiss`, { suggestion_ids: ids }),

  // e-mails to the team (docs/MAILER.md). Admins only: the API answers 403 for everyone else.
  mails: (q) => req('GET', `/mail${qs(q)}`),                                      // the last 100; q.status and q.type narrow the list
  retryMail: (id) => req('POST', `/mail/${id}/retry`, {}),                        // queue a failed mail again and send it now

  notifications: (q) => req('GET', `/notifications${qs(q)}`),
  readAll: () => req('POST', '/notifications/read-all', {}),
};
