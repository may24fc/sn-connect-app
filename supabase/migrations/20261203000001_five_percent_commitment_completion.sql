BEGIN;

-- Each 5% reflection ends with one commitment per area (the *_action fields).
-- Employees tick a commitment off when it is done; NULL means still open.
-- These columns are deliberately separate from updated_at so ticking a box is
-- not shown to reviewers as an edit to the reflection itself.
ALTER TABLE public.five_percent_reflections
  ADD COLUMN IF NOT EXISTS work_action_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS family_action_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS personal_action_completed_at timestamptz;

COMMENT ON COLUMN public.five_percent_reflections.work_action_completed_at IS
  'When the employee marked their work commitment (work_action) done; NULL while open.';
COMMENT ON COLUMN public.five_percent_reflections.family_action_completed_at IS
  'When the employee marked their family commitment (family_action) done; NULL while open.';
COMMENT ON COLUMN public.five_percent_reflections.personal_action_completed_at IS
  'When the employee marked their personal commitment (personal_action) done; NULL while open.';

COMMIT;
