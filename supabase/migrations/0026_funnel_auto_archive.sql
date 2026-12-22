-- Funnels follow their Meta campaigns. The hourly /api/cron/funnel-status job
-- (lib/funnelAutoArchive):
--  - adds a funnel for every live campaign that sends people to a landing page and isn't
--    mapped to any funnel yet, marked needs_setup so someone fills in its tags and payment
--    sources. Saving the funnel from the dashboard clears the flag.
--  - archives an active funnel once none of its mapped campaigns has an ad running, and
--    restores it when one runs again.
--
-- auto_archived marks a funnel the job archived itself. Only those are restored
-- automatically, so a funnel someone archived by hand stays archived. Any manual status
-- change from the dashboard clears the flag.
--
-- Idempotent — run once in the Supabase SQL Editor after 0001–0025.

alter table public.funnels
  add column if not exists auto_archived boolean not null default false,
  add column if not exists needs_setup   boolean not null default false;
