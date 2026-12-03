# Engineering conventions

## Runtime
Every API route that uses `dns/promises` or `node:crypto` sets
`export const runtime = 'nodejs'`. The Edge runtime has no DNS module,
and MX lookups are core to enrichment.

## Single pipeline
All three ingestion paths (web form, CSV upload, `POST /api/ingest`)
call `lib/pipeline/run.ts`. Pipeline logic is never duplicated per entry
point, so the webhook response and the dashboard can never disagree.

## Pure routing
`lib/pipeline/route.ts` is a pure function with no I/O. Triage decisions
are deterministic and unit-testable in isolation from the LLM.

## Outbound requests
Any URL derived from user input, extracted data, or stored configuration
must pass `assertSafeUrl` before being fetched. Hardcoded provider
endpoints (Groq, Gemini) are exempt, as no user input reaches them.

## Boundaries
Every external input is Zod-validated: webhook bodies, CSV rows,
settings URLs, and LLM responses. Model output is never trusted.

## Secrets
API keys are server-side only, never imported into a client component
or any file marked "use client".

## Zod
This project uses Zod v4. Do not write v3-era APIs.
- String formats are top-level: `z.email()`, `z.url()`, `z.uuid()`.
  Not `z.string().email()`.
- Custom messages use `{ error: "..." }`, not `{ message: "..." }`,
  `required_error` or `invalid_type_error`.
- For readable API error responses use `z.prettifyError(err)` or
  `z.treeifyError(err)`. `.format()` and `.flatten()` are legacy.
- Strict objects are `z.strictObject({...})`, not `.object({...}).strict()`.
- `z.record()` requires both key and value types.