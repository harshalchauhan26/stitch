// Reading chats into leads (docs/EXTRACTION_FLOW.md). Thin: the rules live in services/extraction.js.
//   GET  /unread-chats                    admin: how many chats read-unread would read
//   POST /conversations/read-unread       admin: read every unread chat now
//   POST /leads/read-chat                 body: { brand_id, text }  pasted messages -> suggestions for the New lead form (nothing saved)
//   POST /conversations/:id/extract       body: { lead_id } | { create_lead: true, owner_id?, confirm_new_purchase? }, full?: true = the whole chat, not only new lines
//   GET  /conversations/:id/extractions   runs on a chat, latest first
//   GET  /leads/:id/extractions           runs for a lead
//   POST /extractions/accept-all          admin: accept every pending suggestion now
//   POST /extractions/:id/accept          body: { suggestion_ids? } (none = all)
//   POST /extractions/:id/dismiss         body: { suggestion_ids? }
//   POST /extractions/:id/revert          body: { suggestion_ids }  Undo: back to pending, the lead's earlier value restored
//   GET  /leads/:id/attention             what the chat said that did not fit, waiting for a person
//   POST /leads/:id/attention/:entry      body: { action: 'apply', field, item_id?, value } | { action: 'dismiss' }
// A chat, lead or run of a brand the caller cannot see answers 404 (checked in getConversation / getLead / loadExtraction).
import { Router } from 'express';
import { Extraction } from '../models/index.js';
import { attentionFor, resolveAttention } from '../services/attention.js';
import { getConversation } from '../services/conversations.js';
import { decide, extractFromChat, extractionDto, readDraft, revert } from '../services/extraction.js';
import { getLead } from '../services/leads.js';
import { requireRole } from '../services/scope.js';
import { acceptPending, readUnreadNow, unreadCount } from '../services/whatsappInbound.js';

export const extractionRouter = Router();

// How many chats the button would read (the same rule as the 4-hourly sweep: linked and unlinked chats)
extractionRouter.get('/unread-chats', async (req, res) => {          // not under /conversations/: GET /conversations/:id would take it
  requireRole(req.scope, 'admin');
  res.json({ unread: await unreadCount(req.scope.tenantId) });
});
// Answers at once; the reading happens in the background.
extractionRouter.post('/conversations/read-unread', async (req, res) => {
  requireRole(req.scope, 'admin');
  res.status(202).json(await readUnreadNow(req.scope.tenantId));
});

extractionRouter.post('/leads/read-chat', async (req, res) => res.json(await readDraft(req.scope, req.body)));
// 201: a run is a new record, even when it only fills an existing lead
extractionRouter.post('/conversations/:id/extract', async (req, res) => res.status(201).json(await extractFromChat(req.scope, req.params.id, req.body, { full: req.body?.full === true })));

extractionRouter.get('/conversations/:id/extractions', async (req, res) => {
  const c = await getConversation(req.scope, req.params.id);
  res.json((await Extraction.find({ tenant_id: req.scope.tenantId, conversation_id: c._id }).sort({ created_at: -1 }).limit(10).lean()).map(extractionDto));
});

extractionRouter.get('/leads/:id/extractions', async (req, res) => {
  const lead = await getLead(req.scope, req.params.id);
  res.json((await Extraction.find({ tenant_id: req.scope.tenantId, lead_id: lead._id }).sort({ created_at: -1 }).limit(10).lean()).map(extractionDto));
});

extractionRouter.post('/extractions/accept-all', async (req, res) => {
  requireRole(req.scope, 'admin');
  res.json(await acceptPending({ tenantId: req.scope.tenantId }));
});
extractionRouter.post('/extractions/:id/accept', async (req, res) => res.json(await decide(req.scope, req.params.id, req.body, 'accept')));
extractionRouter.get('/leads/:id/attention', async (req, res) => res.json(await attentionFor(req.scope, req.params.id)));
extractionRouter.post('/leads/:id/attention/:entry', async (req, res) => res.json(await resolveAttention(req.scope, req.params.id, req.params.entry, req.body)));
extractionRouter.post('/extractions/:id/dismiss', async (req, res) => res.json(await decide(req.scope, req.params.id, req.body, 'dismiss')));
extractionRouter.post('/extractions/:id/revert', async (req, res) => res.json(await revert(req.scope, req.params.id, req.body)));
