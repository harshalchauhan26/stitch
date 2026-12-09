# Chat to lead

An AI reads WhatsApp chats and proposes values for the brand's lead fields. Nothing is saved by the AI directly: every value
is a suggestion until a person accepts it, or it is auto-accepted under strict rules.

```
PayPerWA webhook (live)  or  Chats → Upload (a WhatsApp export)
   ▼
Conversation: messages numbered 0..n, customer found by phone, brand from the WhatsApp number
   ▼  read when the customer has been quiet 2 minutes, by the 4-hourly sweep, or by "Read chat"
Prompt (services/extraction.js + prompts/extraction.md):
   the brand's fields, what is already known, likely catalogue products, the newest part of the chat
   ▼
AI (services/llm.js): Gemini first if set, then Groq models  →  JSON { suggestions[], new_items[] }
   ▼  each value carries its message number, a confidence and a quote
Checked with the same code as manual edits (wrong type, unknown field, a price taken from an order number → rejected)
   ▼
Suggestion on the lead and on Chats  →  Accept / Dismiss  (or "Accept all AI changes")
   ▼
Saved as a normal lead edit (source "chat"): history, version check, undo and gaps all apply
```

## Rules worth knowing

- **New lead:** started only when the chat names a product or a value ("hi" alone starts nothing).
- **Product name:** a product link in the chat (`/products/<handle>`) is an exact match to the Shopify catalogue; with no
  catalogue, the name is read from the link itself.
- **Auto-accept:** after 3 hours, a pending suggestion is saved only if its confidence is at least 0.8 and its quote is
  really in the chat. The rest wait for a person.
- **Amounts** are given in rupees and stored in paise; dates are resolved against today (business time zone).
- **Limits:** only the newest `EXTRACT_MAX_CHARS` of a long chat are sent. When every model is out of tokens, admins get
  an alert and the sweep retries later.
- **Audit:** `node scripts/audit-ai.js` (with `AUDIT_MONGODB_URI` set to a read-only URI) checks accepted AI values against
  their chats and prints a per-brand score.
