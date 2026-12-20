# Univan Cloudflare Email Worker

Cloudflare Email Routing Worker for **UNIVAN SHIPPING SERVICES LTD.** (`info@univanbd.com`).

It keeps the existing Gmail workflow and sends a signed copy of each inbound email to the Univan website, so visitor replies appear in the admin enquiry inbox where staff can reply from the dashboard.

```
Visitor emails info@univanbd.com
              │
              ▼
Cloudflare Email Routing rule: Send to a Worker
              │
              ▼
       univanbd-email-worker
        ├── message.forward() ──▶ raxcorpbd@gmail.com   (existing team inbox + safety net)
        └── signed POST ────────▶ https://www.univanbd.com/api/webhooks/inbound-email
                                        │
                                        ▼
                         Univan website /admin/enquiries thread
                         (staff can email the visitor back over Gmail SMTP)
```

**Outgoing mail is not handled here.** Replies written in the dashboard are sent by the website itself over Gmail SMTP. This Worker only handles incoming mail.

## What it does

1. Reads the raw RFC 822 message once from `message.raw`.
2. Forwards the original message to `FORWARD_TO` (default `raxcorpbd@gmail.com`).
3. Parses it with [`postal-mime`](https://www.npmjs.com/package/postal-mime) and posts JSON to `INBOUND_WEBHOOK_URL` (default `https://www.univanbd.com/api/webhooks/inbound-email`) with:

   - `X-Univan-Timestamp: <unix seconds>`
   - `X-Univan-Signature: <hex HMAC-SHA256 of "<timestamp>.<body>">`

4. Logs the result and never stores anything itself.

The website matches the sender to an enquiry (creating one for unknown senders), appends the message to the thread, de-duplicates retries by message id and ignores attachments. If the webhook fails or is unavailable, the Gmail copy is still delivered.

## Repository contents

| Path | Purpose |
| --- | --- |
| `src/index.js` | Email Worker implementation (`export default { async email(message, env) { ... } }`) |
| `wrangler.toml` | Wrangler configuration (`name`, `main`, `compatibility_date`, vars) |
| `.dev.vars.example` | Template for local-only Wrangler secrets |
| `test/worker.test.mjs` | Node tests for forwarding, signing, webhook errors and edge cases |
| `package.json` | Scripts (`dev`, `deploy`, `tail`, `test`) and Wrangler dev dependency |

## Prerequisites

- Cloudflare account managing the `univanbd.com` zone with **Email Routing** enabled.
- `raxcorpbd@gmail.com` (or your chosen `FORWARD_TO`) added and **verified** under Email Routing → Destination Addresses.
- A long random shared secret, set as `INBOUND_EMAIL_SECRET` in the website environment **and** as a Worker secret with the same name.
- Node.js 22+ and npm for local development/testing.

## Configure

Non-secret defaults live in `wrangler.toml`:

```toml
name = "univanbd-email-worker"
main = "src/index.js"
compatibility_date = "2026-12-21"
workers_dev = false

[vars]
FORWARD_TO = "raxcorpbd@gmail.com"
INBOUND_WEBHOOK_URL = "https://www.univanbd.com/api/webhooks/inbound-email"
```

### Set the secret (production)

Never commit the real secret. After `npx wrangler login`:

```
npx wrangler secret put INBOUND_EMAIL_SECRET
```

Use the same value as `INBOUND_EMAIL_SECRET` in the website environment (see the website's `.env.example`).

### Local development variables

```
cp .dev.vars.example .dev.vars
# edit .dev.vars with a test secret
```

`.dev.vars` is ignored by git.

## Install and test

```
npm install
npm test
```

Tests run with `node --test` and cover forwarding, HMAC signing, HTML-only messages, missing secrets, oversized messages, webhook failures and forward failures.

## Run locally

```
npm run dev
```

`wrangler dev` starts a local Email Routing Worker (default `http://localhost:8787`). Send a simulated raw email:

```
curl --request POST 'http://localhost:8787/cdn-cgi/local/email' \
  --url-query 'from=visitor@example.test' \
  --url-query 'to=info@univanbd.com' \
  --data-raw 'From: Visitor <visitor@example.test>
To: info@univanbd.com
Subject: Re: Sea freight quote [ENQ-...]
Message-ID: <reply-test-1@example.test>
Date: Mon, 21 Dec 2026 10:00:00 +0600

Test visitor reply body.'
```

Local forwarding to Gmail requires Cloudflare Wrangler email simulation/permissions; the webhook can be pointed at a local test endpoint with `INBOUND_WEBHOOK_URL` in `.dev.vars` (e.g. `http://localhost:3010/api/webhooks/inbound-email`).

## Deploy

```
npm run deploy
# or: npx wrangler deploy
```

Then configure the routing rule in Cloudflare:

1. Go to **Cloudflare Dashboard → Compute (Workers) → Email Service → Email Routing**.
2. Select `univanbd.com` → **Routing Rules**.
3. Change the `info` (`info@univanbd.com`) rule from **Send to an email** to **Send to a Worker** and select `univanbd-email-worker`.
4. Confirm the destination address (`raxcorpbd@gmail.com`) is still verified so `message.forward()` works.
5. Add a narrowly scoped Cloudflare WAF skip rule for `POST /api/webhooks/inbound-email` so the Worker's request to the website is not challenged or blocked.

## Webhook contract (website side)

The website endpoint `POST /api/webhooks/inbound-email`:

- requires `X-Univan-Timestamp` (unix seconds) within **10 minutes** of server time;
- requires `X-Univan-Signature` = hex `HMAC-SHA256(INBOUND_EMAIL_SECRET, "<timestamp>.<raw body>")`;
- accepts JSON `{ from, to, subject, text, html, messageId, date }` (`from` is required; `text` is preferred over `html`);
- returns `200` for processed/duplicate messages, `201` when a new enquiry is created, `400` for malformed payloads, `401` for bad signature/timestamp/secret and `503` when `INBOUND_EMAIL_SECRET` is not configured on the website.

The Worker logs non-2xx responses and network errors. Cloudflare retries/duplicate deliveries are handled idempotently by the website (unique message id).

## Behaviour and limits

- **Gmail copy first:** every message is forwarded to `FORWARD_TO` unless the forward itself fails.
- **Body-only dashboard import:** the website stores the text body (or the HTML converted to text) and ignores attachments.
- **Size cap:** messages larger than 10 MB (configurable with `MAX_WEBHOOK_BYTES`) are forwarded to Gmail only; the webhook is skipped and a warning is logged.
- **No storage:** the Worker holds nothing; the website owns persistence, matching and audit.
- **Missing secret:** forwarding still works; the webhook is skipped with an error log.
- **No public URL:** `workers_dev = false`; the Worker is triggered only by the Email Routing rule.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Gmail copy not arriving | Destination address verified under Email Routing → Destination Addresses; routing rule saved; Worker logs (`npm run tail`). |
| Dashboard webhook returns `401` | `INBOUND_EMAIL_SECRET` matches on both sides; clocks within 10 minutes. |
| Webhook blocked by Cloudflare (403/challenge) | Add a scoped WAF skip for `POST /api/webhooks/inbound-email`. |
| Webhook returns `503` | `INBOUND_EMAIL_SECRET` missing from the website environment; redeploy the website. |
| Reply not in the enquiry thread | Sender must match the enquiry's email address; otherwise a new enquiry is created. |
| Attachments missing | Expected: reply capture is body-only; open the Gmail copy for attachments. |

## Related repository

- Previous implementation for the RAX website: [Homexpress-Software/rax-email-worker](https://github.com/Homexpress-Software/rax-email-worker)

---

**Maintainer:** Homexpress-Software · **Worker name:** `univanbd-email-worker`
