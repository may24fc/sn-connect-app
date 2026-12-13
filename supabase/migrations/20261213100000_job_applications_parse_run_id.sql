-- Fences résumé-parse status writes to the run that holds the claim.
--
-- `ats-parse-resume-v2` sets this to its Inngest run id when it claims a row (`parsing`) and clears
-- it on every write that releases the claim. Each of its writes is conditional on the id still
-- being its own, so a run that lost its claim (cancelled, or taken over by a retry of a stale row)
-- cannot overwrite a newer run's status. NULL whenever no v2 parse run holds the row.
alter table public.job_applications
  add column if not exists ai_evaluation_run_id text;

comment on column public.job_applications.ai_evaluation_run_id is
  'Inngest run id of the résumé parse run that holds the parsing claim; NULL otherwise.';
