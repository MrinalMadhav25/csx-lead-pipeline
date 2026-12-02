@AGENTS.md

# Project rules

Stack: Next.js 16 App Router (`cacheComponents: true`), TypeScript, Drizzle ORM, Neon Postgres, Zod, Tailwind.

- API routes that use `dns/promises` or `node:crypto` need the Node.js runtime. Node.js is the default, and with Cache Components on, `export const runtime` and `export const dynamic` are NOT supported: never add them. For request-time behaviour, call `await connection()` from `next/server`.
- All three ingestion paths (web form, CSV upload, POST /api/ingest) must call `lib/pipeline/run.ts`. Never duplicate pipeline logic.
- Routing logic lives in `lib/pipeline/route.ts` and must stay a pure function with no I/O.
- Never fetch an external URL without going through the SSRF guard in `lib/safety/url.ts`.
- API keys are server-side only. Never import them into a client component or a file with "use client".
- Validate every external input with Zod: webhook bodies, CSV rows, settings URLs, LLM responses.
