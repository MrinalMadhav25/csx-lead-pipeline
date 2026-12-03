# Design Decisions

## Architecture

One Next.js 16 app on Vercel, with Neon Postgres through Drizzle. Groq extracts (Gemini as fallback), and Zod validates every external input, LLM output included. All three entry points (form, CSV, `POST /api/ingest`) call one function, `lib/pipeline/run.ts`: dedupe, extract, enrich, route, save, webhook. Routing is plain code with no I/O, tested against 27 cases.

## 1. CSV batches and rate limits

The browser checks every CSV row, then posts the valid ones to `/api/ingest`, four at a time. Sending rows one by one keeps big files under Vercel's time limit, gives each row its own status, and stops one bad row from blocking the rest. When the LLM rate-limits a request, the API sends an `x-llm-backoff` header and the browser drops to one row at a time. I saw this handle a real Groq 429 mid-batch. DNS and website lookups are cached per domain (per server instance, for 5 minutes).

Gaps: closing the tab stops the batch, and API callers only get the backoff hint, with no queue to enforce it. A burst of 20 requests left 6 leads degraded. None were lost.

## 2. Deduplication

The key is a SHA-256 of `external_id` if one is given, otherwise of the raw text with case, whitespace and zero-width characters normalised. I left `source` out on purpose, so one message sent through the form, a CSV and the webhook counts as one lead. The check runs before extraction, so a repeat costs no LLM call and never fires the webhook twice. A unique index with `ON CONFLICT DO NOTHING` is the real guarantee. On the live site, 10 identical parallel requests produced one lead. Only exact repeats are caught.

## 3. LLM reliability

Extraction tries Groq. If that output fails validation, Groq gets one repair call with the error, then Gemini takes over. The last resort is a regex that keeps only the email and domain, at confidence 0, marked `degraded`. A lead is never dropped. `missing_fields` is computed in code, and any email or domain that isn't in the message is discarded. The prompt tells the model to ignore intent or confidence values written into the lead. Degraded leads go to review, and that rule runs before "UNKNOWN gets rejected". A degraded lead looks like gibberish, so the other order would silently reject real leads during an outage.

## 4. Security

Keys stay on the server, and scans of the client JavaScript and the git history found none. Bodies are capped at 100KB, and CSV export escapes anything Excel would run as a formula. Website checks and the webhook URL go through an SSRF guard. It allows only http or https on ports 80 and 443. It blocks private, loopback and metadata addresses, including forms like `::ffff:127.0.0.1`, and re-checks every redirect. The webhook URL is re-checked before each send and never returned in full, since a Slack webhook URL works as a password. Routing is plain code, so injected text can't set a status directly. It could still sway the extracted intent or confidence, which is why the prompt is hardened and the adversarial tests probe it. Still open: DNS rebinding, where a domain passes the check but resolves somewhere private at connect time.

## A failure mode I hit

The spec's FreightPulse sample got auto-qualified, and it shouldn't have been. freightpulse.com has no MX record, only an A record pointing at a domain-parking site. My DNS check accepted that (RFC 5321 allows it), while the website check flagged a redirect to a "domain for sale" page. The system held conflicting evidence and sided with the lead. `domain_valid` still follows the RFC, but auto-qualifying now needs a real MX record. Worst case, a real company without one gets a human review.

## With two more weeks

- A job queue, so batches survive a closed tab and API callers get real backpressure.
- Close DNS rebinding by checking the IP the connection actually uses.
- Check the sender belongs to the company. `cto.stripe@gmail.com` naming stripe.com still qualifies.
- Calibrate confidence. The model gave spam 0.95.
- Flag only redirects to known parking hosts, not every off-domain redirect, so notion.so → notion.com stops landing in review.