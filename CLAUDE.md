@AGENTS.md

# Project rules

Stack: Next.js 16 App Router (Cache Components disabled), TypeScript, Drizzle ORM, Neon Postgres, Zod, Tailwind.

- API routes touching `dns/promises` or `node:crypto` must declare `export const runtime = 'nodejs'`.
- All three ingestion paths (web form, CSV upload, POST /api/ingest) must call `lib/pipeline/run.ts`. Never duplicate pipeline logic.
- Routing logic lives in `lib/pipeline/route.ts` and must stay a pure function with no I/O.
- Never fetch an external URL without going through the SSRF guard in `lib/safety/url.ts`.
- API keys are server-side only. Never import them into a client component or a file with "use client".
- Validate every external input with Zod: webhook bodies, CSV rows, settings URLs, LLM responses.
