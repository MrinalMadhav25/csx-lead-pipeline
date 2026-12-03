import { STATUS_FILTERS, type StatusFilter } from '@/lib/leads/types';
import { Dashboard } from './_components/Dashboard';

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Reads ?status=&q=&lead= on the server so the first render is already correct. */
export default async function Home({ searchParams }: PageProps<'/'>) {
  const sp = await searchParams;
  const s = first(sp.status) ?? '';
  const status: StatusFilter = (STATUS_FILTERS as readonly string[]).includes(s) ? (s as StatusFilter) : 'all';

  return (
    <main className="min-h-screen">
      <Dashboard initialStatus={status} initialQ={first(sp.q) ?? ''} initialLead={first(sp.lead) ?? null} />
    </main>
  );
}
