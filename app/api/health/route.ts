import { connection } from 'next/server';
import { sql } from 'drizzle-orm';
import { db } from '@/db';

// Cache Components is enabled: `runtime` / `dynamic` segment config is not
// supported. `connection()` opts this handler into request-time rendering.
export async function GET() {
  await connection();
  const startedAt = Date.now();
  try {
    await db.execute(sql`select 1`);
    return Response.json({
      ok: true,
      db: true,
      latencyMs: Date.now() - startedAt,
      time: new Date().toISOString(),
    });
  } catch (error) {
    return Response.json(
      {
        ok: false,
        db: false,
        error: error instanceof Error ? error.message : 'unknown error',
      },
      { status: 503 },
    );
  }
}
