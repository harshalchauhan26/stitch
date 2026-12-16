# Stitch

CRM for made-to-order fashion brands. WhatsApp chats come in through PayPerWA, an AI reads them into lead suggestions,
and the team takes each lead from enquiry to order and dispatch.

| Folder | What |
|---|---|
| `api/` | Express + MongoDB API (`/api`), also serves the built app in production |
| `frontend/` | React app (Vite) and the public landing page |
| `docs/` | Deploy, chat-to-lead flow, mailer, landing page, GMS lead feed, original design spec (historical) |

## Run locally

```bash
cd api && npm install
npm run mongo:dev        # local MongoDB replica set on port 27018 (Windows: add MongoDB's bin folder to PATH first)
npm run dev              # http://localhost:4000/api, first run creates admin@stitch.test / stitch123
cd ../frontend && npm install && npm run dev   # http://localhost:5173
```

Settings are environment variables: see [api/.env.example](api/.env.example). Development needs none.

## Tests

With `npm run mongo:dev` running: `cd api && npm test`. No network, mail server or AI key is needed; the mailer and the model
are mocked. `tests/pipelines.test.js` has one numbered check per pipeline (ENDPOINTS, AUTH, LEADS, MAIL, CHAT, ENQUIRY).

## Branches

- `development`: day-to-day work.
- `main`: what is live. Merge `development` into `main` to deploy.

## Conventions

- **Auth:** `POST /api/auth/login` returns a token; send `Authorization: Bearer <token>`.
- **Scope:** a member sees the brands of their teams; admins see everything. Other brands' records answer 404.
- **Money** is an integer in paise: ₹95,000 is `9500000`.
- **Edits** to leads and orders send the record's `version`; a stale one gets `409 version_conflict`.
- **Errors** are `{ "error": "...", "code"?: "..." }`. `422` = blocked by a gate (with `blockers`).
- **History:** every change to a lead or order is in `/api/leads/:id/events` and `/api/orders/:id/events`.

## Brand webhook

On Won, Stitch sends `POST <brand url>` with `X-Stitch-Event: order.created`, `X-Stitch-Event-Id`, `X-Stitch-Timestamp` and
`X-Stitch-Signature: sha256=HMAC_SHA256(secret, timestamp + "." + body)`. Delivery is at least once: ignore an event id already seen.
