# Lead Intake & Triage Pipeline

Takes messy inbound leads (pasted text, a CSV, or a webhook), extracts structured fields with an LLM, verifies them with live DNS and website checks, and routes each lead with deterministic rules to Auto-Qualified, Needs Review, or Rejected. Qualified and approved leads are delivered to a configurable outbound webhook, and every step is recorded in an inspectable execution trace.

**Live app:** https://csx-lead-pipeline.vercel.app (no login)

---

## Evaluate in 2 minutes

1. Open https://csx-lead-pipeline.vercel.app.
2. Under **New lead**, click a preset (**Messy legitimate**, **Incomplete**, or **Spam**) and **Submit lead**. The result card shows the status and the routing reason.
3. Click **Open details and execution trace** to see the raw input, extracted fields, enrichment results, and a timeline of every pipeline step with durations.
4. Open **Bulk CSV upload**, click **Download sample CSV**, then choose that file and upload it. Each row gets its own live status; the malformed row is skipped without affecting the others.
5. Open **Settings** and paste a free URL from [webhook.site](https://webhook.site).
6. Filter the dashboard to **Needs Review**, open a lead, click **Approve**, and watch the lead JSON arrive at webhook.site.
7. Run the curl below.

---

## Try the API

### bash / macOS / Linux / Git Bash

```bash
curl -s -X POST https://csx-lead-pipeline.vercel.app/api/ingest \
  -H "Content-Type: application/json" \
  -d '{"source":"email","raw_text":"Hey team, I'\''m Rohan from Acme Logistics (rohan@acmelogistics.io). Looking to automate our invoice processing ASAP. Budget around $8k, need something live next month."}'
```

### Windows PowerShell

```powershell
$body = @{
  source   = 'email'
  raw_text = 'Hey team, I''m Rohan from Acme Logistics (rohan@acmelogistics.io). Looking to automate our invoice processing ASAP. Budget around $8k, need something live next month.'
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'https://csx-lead-pipeline.vercel.app/api/ingest' -ContentType 'application/json' -Body $body | ConvertTo-Json -Depth 5
```

**Expected result:** `NEEDS_REVIEW`, not `AUTO_QUALIFIED`. The extraction is clean (SALES intent, high confidence, every field found), but `acmelogistics.io` does not resolve (NXDOMAIN), so neither the email domain nor the company website can be verified. That is the honest outcome, and it shows the enrichment is live rather than mocked.

**Run it twice to see deduplication:** the second response returns the original lead with `"duplicate": true` and makes no LLM call.

A missing `raw_text` returns a clear 400:

```bash
curl -s -X POST https://csx-lead-pipeline.vercel.app/api/ingest \
  -H "Content-Type: application/json" \
  -d '{"source":"email"}'
```

```json
{"error":"raw_text is required","details":"✖ raw_text is required\n  → at raw_text"}
```

### Response shape (`201 Created`, or `200` with `"duplicate": true`)

```json
{
  "lead_id": "3cc745b0-8a94-4c5d-abd3-3047dcf98ebc",
  "status": "NEEDS_REVIEW",
  "extracted": {
    "contact_name": "Rohan",
    "email": "rohan@acmelogistics.io",
    "company_name": "Acme Logistics",
    "company_domain": "acmelogistics.io",
    "intent": "SALES",
    "urgency": "HIGH",
    "budget": "$8k",
    "summary": "Rohan from Acme Logistics wants to automate invoice processing ...",
    "confidence_score": 0.97,
    "missing_fields": []
  },
  "enrichment": {
    "domain_valid": false,
    "domain_outcome": "nxdomain",
    "domain_method": null,
    "is_free_email": false,
    "website_live": false,
    "website_offdomain_redirect": false,
    "website_status_code": null,
    "website_title": null,
    "enrichment_errors": [
      "dns: NXDOMAIN for acmelogistics.io",
      "website: could not resolve acmelogistics.io (NXDOMAIN)"
    ]
  },
  "routing_reason": "NEEDS_REVIEW: SALES intent at 0.97 confidence, but email domain acmelogistics.io does not exist (NXDOMAIN) and acmelogistics.io could not be reached",
  "review": null
}
```

`source` is optional (`email`, `form`, `dm`, `transcript`, `webhook`; default `webhook`). `external_id` is optional and, when present, is used for deduplication instead of the text. Bodies over 100KB return 413.

---

## How it works

All three entry points call the same function, `lib/pipeline/run.ts`, so a lead is processed identically however it arrives.

```
ingest   web form | CSV upload | POST /api/ingest   Zod-validated, 100KB cap
  │
dedupe   sha256 of normalized text (or external_id)  checked BEFORE the LLM; unique index guards races
  │
extract  Groq -> one repair retry -> Gemini -> regex  strict Zod schema, 35s budget, never throws
  │
enrich   email domain: MX, then A/AAAA fallback       in parallel, cached, SSRF-guarded,
         company site: https/http, 6s, 64KB, 2 hops   failures recorded, never fatal
  │
route    pure function, fixed rule order             deterministic, the LLM never sets status
  │
persist  one INSERT with the full trace              Neon Postgres
  │
deliver  POST to the configured webhook               3 attempts, backoff, SSRF re-check per send
```

Every stage appends events to the lead's trace, which the detail panel shows as a timeline.

---

## Routing rules

Evaluated top to bottom; the first match wins. Routing is a pure function (`lib/pipeline/route.ts`) covered by 27 table-driven cases in `scripts/test-route.ts`.

| # | Condition | Status | Why it sits here |
|---|---|---|---|
| 1 | Extraction degraded (every LLM attempt failed) | NEEDS_REVIEW | Must precede the UNKNOWN rule, or a provider outage would reject real leads. |
| 2 | Intent is SPAM | REJECTED | Confident spam stays rejected whatever the enrichment says. |
| 3 | Intent is UNKNOWN | REJECTED, or NEEDS_REVIEW if a verified business email is present | Judges content, which DNS cannot change; a real business address gets a human look. |
| 4 | Our DNS lookup failed (`lookup_failed`) | NEEDS_REVIEW | Our infrastructure failed, not the sender; never penalise the lead for it. |
| 5 | Intent is SUPPORT | NEEDS_REVIEW | Support requests never go to the sales webhook. |
| 6 | SALES/PARTNERSHIP, confidence ≥ 0.75, email present, and either a verified business email (non-free, MX record) or a live on-domain company website whose email domain can receive mail | AUTO_QUALIFIED | All evidence must agree. |
| 7 | Everything else | NEEDS_REVIEW | The reason names every condition that failed. |

---

## API reference

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/ingest` | Ingest one lead (the public webhook). |
| GET | `/api/leads?status=&q=&limit=&offset=` | List leads with per-status counts and search. |
| GET | `/api/leads/{id}` | One lead with its full execution trace. |
| PATCH | `/api/leads/{id}` | Edit extracted fields of a Needs Review lead (routing is not re-run). |
| POST | `/api/leads/{id}/approve` | Needs Review → Approved, then deliver the webhook. |
| POST | `/api/leads/{id}/reject` | Needs Review → Rejected. |
| POST | `/api/leads/{id}/retry-webhook` | Retry a failed or unsent delivery. |
| GET | `/api/leads/export?status=&q=` | CSV of the current filtered view (formula-injection safe). |
| GET / PUT | `/api/settings` | Read (masked) or set the outbound webhook URL; `null` clears it. |
| GET | `/api/health` | Liveness plus a database round trip. |

All endpoints are open (no login), as the assignment requires.

---

## Tech stack

- **Next.js 16** (App Router, Route Handlers) with TypeScript, deployed on Vercel.
- **Neon Postgres** with **Drizzle ORM**.
- **Zod v4** for every external input: request bodies, CSV rows, settings, and LLM output.
- **Groq** (`openai/gpt-oss-120b`) as the primary LLM, **Gemini** (`gemini-3.5-flash-lite`) as fallback, both called with plain `fetch`.
- **Node `dns`** and `fetch` for live enrichment, behind an SSRF guard (`lib/safety/url.ts`).
- **Tailwind CSS** for the UI; **papaparse** and **p-limit** for client-side CSV batching.

---

## Run locally

```bash
git clone https://github.com/MrinalMadhav25/csx-lead-pipeline.git
cd csx-lead-pipeline
npm install
cp .env.example .env.local   # then fill in the values below
npm run db:push              # creates the tables
npm run dev                  # http://localhost:3000
```

| Variable | Required | Purpose | Free key |
|---|---|---|---|
| `DATABASE_URL` | Yes | Postgres connection string | [neon.tech](https://neon.tech) |
| `GROQ_API_KEY` | Yes | Primary LLM for extraction | [console.groq.com/keys](https://console.groq.com/keys) |
| `GEMINI_API_KEY` | Recommended | Fallback LLM when Groq fails or rate-limits | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |
| `GROQ_MODEL` | Optional | Override the Groq model (default `openai/gpt-oss-120b`) | |
| `GEMINI_MODEL` | Optional | Override the Gemini model (default `gemini-3.5-flash-lite`) | |

Without any LLM key the app still runs: every lead is extracted by the regex fallback, marked degraded, and routed to Needs Review.

---

## Tests

| Command | Covers | Needs |
|---|---|---|
| `npm run test:route` | All 7 routing rules and their boundaries (27 cases). | Nothing: pure function, no network. |
| `npm run test:enrich` | Live MX/A lookups, website checks, an 11-case SSRF battery, a redirect to a metadata IP, a hung server, and a 5MB body. | Network; no keys. |
| `npm run test:extract` | 11 extraction cases: the assignment samples, spam, gibberish, prompt injection, form dumps, JSON payloads, a forged schema blob, a simulated provider outage, and the JSON repair path. | `GROQ_API_KEY`, `GEMINI_API_KEY`, network. LLM output varies; back-to-back runs can hit free-tier rate limits and degrade a case. |
| `npm run test:adversarial -- <baseUrl>` | Hostile inputs against a running deployment: malformed bodies, prompt injection, SSRF via extracted data, concurrent duplicates, endpoint validation, and a secrets scan of the bundle and git history. | A running deployment. **Creates about 70 leads** in its database. |

---

## Design decisions

[DECISIONS.md](DECISIONS.md) explains the architecture and the four open decisions from the assignment: **batch CSV concurrency and rate limits**, **deduplication strategy**, **LLM reliability** (malformed JSON, missing keys, provider timeouts), and **API security and input hardening** (key handling, payload validation, the SSRF guard). It also covers a real bug found and fixed, and what would be hardened next.

---

## Known limitations

- **Impersonation.** A live company website proves the company exists, not that the sender works there: a free email naming a real company's domain can auto-qualify. Closing this needs sender-to-domain correspondence.
- **CSV batches run in the browser.** This avoids serverless time limits and gives per-row status, but closing the tab stops the batch; a durable job queue is the production answer.
- **Free-tier LLM limits.** A burst of concurrent leads can exhaust both providers' rate limits; affected leads are kept, marked degraded, and sent to Needs Review rather than lost. CSV uploads slow down automatically; direct API callers get an `x-llm-backoff` header but no server-side queue.
- **Domain heuristics.** The off-domain redirect check compares the last two labels rather than using a public-suffix list, so it misses `co.uk`-style suffixes and flags brand moves such as `notion.so` → `notion.com`. Requiring an MX record sends A-record-only domains to review.
- **Open by design.** There is no login, so anyone can approve, reject, or change the webhook destination (the saved URL is masked). The SSRF guard resolves DNS before fetching but does not pin the IP, leaving a small DNS-rebinding window.
