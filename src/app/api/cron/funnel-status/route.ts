import { revalidatePath } from 'next/cache';
import { addMissingFunnels, syncFunnelStatuses } from '@/lib/funnelAutoArchive';

// Hourly (Vercel Cron), see lib/funnelAutoArchive:
//  1. add a funnel, marked "needs setup", for each live landing-page campaign not in one;
//  2. archive funnels whose Meta campaigns are all off, and restore the ones this job
//     archived once a campaign runs again.
// ?dry=1 reports what would change without changing it.
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return new Response('Unauthorized', { status: 401 });
  }
  const dryRun = new URL(req.url).searchParams.get('dry') === '1';
  const added = await addMissingFunnels({ dryRun });
  const status = await syncFunnelStatuses({ dryRun });
  const res = { ok: added.ok && status.ok, dryRun, added, status };
  if (!dryRun && (added.added.length || status.changes.length)) revalidatePath('/');
  console.log('[cron] funnel-status:', JSON.stringify(res));
  return Response.json(res, { status: res.ok ? 200 : 500 });
}
