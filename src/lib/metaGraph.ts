// One Meta Graph API request, retried when Meta answers with one of its temporary errors
// ("Service temporarily unavailable", "An unknown error occurred", rate limits) or the
// network drops. Used by the daily sync and the Offers page, so a passing blip on Meta's
// side doesn't cost a client a day of stats or hide its live offers.

export type GraphError = { message?: string; code?: number; is_transient?: boolean };
export type GraphPage<T> = { data?: T[]; error?: GraphError; paging?: { next?: string } };

export const isTemporary = (e: GraphError) =>
  e.is_transient === true || [1, 2, 4, 17, 32, 613].includes(e.code ?? -1)
  || /temporar|unknown error|try again|too many calls|rate limit|network|fetch failed|timeout/i.test(e.message ?? '');

export async function graphGet<T>(url: string, opts: { waits?: number[]; init?: RequestInit } = {}): Promise<GraphPage<T>> {
  const waits = opts.waits ?? [3000, 10000, 30000];
  for (let attempt = 0; ; attempt++) {
    let j: GraphPage<T>;
    try {
      j = await (await fetch(url, opts.init)).json();
    } catch (e) {
      j = { error: { message: e instanceof Error ? e.message : 'network error', is_transient: true } };
    }
    if (!j.error || !isTemporary(j.error) || attempt >= waits.length) return j;
    await new Promise(r => setTimeout(r, waits[attempt]));
  }
}
