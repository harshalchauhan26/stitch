# Stitch lead feed for GMS

Read-only. GMS pulls Stitch's leads, one row per lead. No customer names, phone numbers or emails are sent.

## Endpoint

```
GET https://stitch-lgh2.onrender.com/api/v1/gms/leads
```

Header: `x-api-key: <key>`. Stitch sends the key separately; it is not in this document. Keep it secret: anyone with it can read the feed. If it leaks, tell Stitch and they will revoke it and make a new one.

```
curl -H "x-api-key: $STITCH_KEY" "https://stitch-lgh2.onrender.com/api/v1/gms/leads?brand=RB&from=2026-12-01&to=2026-12-15&page=1&limit=200"
```

## Query options (all optional)

| Option | Example | Meaning |
|---|---|---|
| `brand` | `RB` or `RB,RGRK` | One or more brand codes, comma separated. Leave it out for all brands. Codes: `RB` Rohit Bal, `RGRK` Rohit Gandhi + Rahul Khanna, `RS` Drzyaa. |
| `from` | `2026-12-01` | Leads created on or after this day (India time). |
| `to` | `2026-12-15` | Leads created on or before this day, the whole day included (India time). |
| `page` | `1` | Page number, starting at 1. |
| `limit` | `200` | Rows per page. Default 200, at most 500. |

Rows come oldest first (by lead date). Keep asking for the next `page` while `hasMore` is `true`.

## Response

```json
{
  "brands": ["RB"],
  "from": "2026-12-01",
  "to": "2026-12-15",
  "page": 1,
  "limit": 200,
  "total": 48,
  "hasMore": false,
  "leads": [
    {
      "lead_id": "LD-1204",
      "brand": { "code": "RB", "name": "Rohit Bal" },
      "lead_date": "2026-12-09",
      "country": "United States",
      "lead_source": "Website",
      "stage": "Awaiting payment",
      "stage_type": "open",
      "payment_link_sent": true,
      "follow_up_date": "2026-12-18",
      "owner": "Priya Shah",
      "converted_by": null,
      "lost_reason": null,
      "notes": "Wants delivery before 20 Jan. Call [hidden] after 6pm.",
      "customer_type": "New",
      "last_updated": "2026-12-11T05:23:45.581Z",
      "guessed": ["country", "lead_source"]
    }
  ]
}
```

## Fields

| Field | Type | Meaning |
|---|---|---|
| `lead_id` | text | Stitch lead number, e.g. `LD-1204`. Unique and never changes; use it to match rows across pulls. |
| `brand.code`, `brand.name` | text | The brand the lead belongs to. |
| `lead_date` | `YYYY-MM-DD` | The day the lead was created, India time. |
| `country` | text | Delivery country. When the team has not set it, it is worked out from the customer's phone country code (see `guessed`). |
| `lead_source` | text | Instagram, WhatsApp, Website, Shopify store, Referral, Walk-in or Other. `Website` when not set yet (see `guessed`). |
| `stage` | text | Stage name, e.g. New, Qualifying, Customising, Quoted, Awaiting payment, Won, Lost. |
| `stage_type` | text | `open`, `won` or `lost`. |
| `payment_link_sent` | true / false | A payment link was sent: recorded on the lead, or found in a team message in the chat (Razorpay, PayU, Stripe, PayPal, UPI, Shopify invoice and similar). |
| `follow_up_date` | `YYYY-MM-DD` or null | Next follow-up date. |
| `owner` | text or null | Name of the team member who owns the lead. |
| `converted_by` | text or null | Who marked the lead Won. Null until it is won. |
| `lost_reason` | text or null | Price, Timeline, Chose competitor, No response or Other. Null unless lost. |
| `notes` | text or null | The team's notes. Phone numbers and emails in them are replaced with `[hidden]`. |
| `customer_type` | text or null | New, Repeat, Referral or Trade/Stylist. |
| `last_updated` | ISO date-time (UTC) | When anything on the lead last changed. Compare it with your copy to see which leads changed since your last pull. |
| `guessed` | list | Fields Stitch filled in itself rather than the team: `country` (from the phone number), `lead_source` (Website). Empty when both were set by the team. |

## Errors

Errors are JSON: `{ "error": "message", "code": "..." }`.

| Status | When |
|---|---|
| 400 | A bad option: a brand code this key cannot read (the message lists the ones it can), a date not in `YYYY-MM-DD`, `from` after `to`, `limit` over 500. |
| 401 `bad_key` | `x-api-key` missing, wrong, revoked or past its expiry date. |

## Not in the feed

Customer names, phone numbers, emails and addresses. Ad campaign data is planned for later.
