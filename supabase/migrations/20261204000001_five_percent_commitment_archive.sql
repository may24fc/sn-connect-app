BEGIN;

-- A commitment that is past its deadline (end of the month after the reflection
-- month) and not done can be archived with a reason. NULL archived_at = not archived.
-- Restoring clears both columns; marking the commitment done also clears them.
ALTER TABLE public.five_percent_reflections
  ADD COLUMN IF NOT EXISTS work_action_archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS work_action_missed_reason text
    CHECK (work_action_missed_reason IS NULL OR char_length(work_action_missed_reason) <= 500),
  ADD COLUMN IF NOT EXISTS family_action_archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS family_action_missed_reason text
    CHECK (family_action_missed_reason IS NULL OR char_length(family_action_missed_reason) <= 500),
  ADD COLUMN IF NOT EXISTS personal_action_archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS personal_action_missed_reason text
    CHECK (personal_action_missed_reason IS NULL OR char_length(personal_action_missed_reason) <= 500);

COMMENT ON COLUMN public.five_percent_reflections.work_action_missed_reason IS
  'Employee''s reason the overdue work commitment was not finished; visible to the employee and performance admins.';
COMMENT ON COLUMN public.five_percent_reflections.family_action_missed_reason IS
  'Employee''s reason the overdue family commitment was not finished; visible to the employee and performance admins.';
COMMENT ON COLUMN public.five_percent_reflections.personal_action_missed_reason IS
  'Employee''s reason the overdue personal commitment was not finished; visible to the employee and performance admins.';

COMMIT;
