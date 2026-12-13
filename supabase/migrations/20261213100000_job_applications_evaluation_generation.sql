-- =============================================================================
-- job_applications.ai_evaluation_generation and ai_evaluation_run_id: the fencing tokens for AI
-- evaluation work.
--
-- Every enqueue (public application, bulk import, "Run AI review") writes a fresh UUID here in the
-- same conditional write that sets `ai_evaluation_status = 'queued'`, and puts the same value in
-- the Inngest event it sends (whose event id is derived from it). Every claim and status write by
-- the résumé parser (`ats-parse-resume-v2`) and the evaluator (`ats-evaluate-resume`) applies only
-- while the row still carries the generation of the event being processed, so a run of an older
-- enqueue (a delayed event, a cancelled or stranded run) can no longer change the row.
--
-- ai_evaluation_run_id: the Inngest run that holds the row's current claim (the parse run, then
-- the evaluation run). A claim records it and that run's later writes require it, so a second run
-- of the same event (a rerun, or a resend after Inngest's deduplication window) finds nothing it
-- may claim and cannot overwrite the first run's result. Every enqueue clears it.
--
-- ai_evaluation_generation NULL: never enqueued under this scheme. The legacy parser (`ats-parse-resume`) and runs whose
-- event carries no generation write only rows where this is NULL, so once a row is re-enqueued
-- they cannot touch it.
--
-- Additive and nullable: running code that does not know the column keeps working.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF current_setting('lock_timeout') <> '5s' THEN
    RAISE EXCEPTION 'lock_timeout is not in effect; refusing to alter tables';
  END IF;
END;
$$;

alter table public.job_applications
  add column if not exists ai_evaluation_generation uuid,
  add column if not exists ai_evaluation_run_id text;

comment on column public.job_applications.ai_evaluation_generation is
  'Fencing token of the current AI evaluation enqueue; NULL for rows never enqueued with one.';

comment on column public.job_applications.ai_evaluation_run_id is
  'Inngest run id holding the current parse or evaluation claim; cleared by every enqueue.';
