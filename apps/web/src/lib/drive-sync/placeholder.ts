/**
 * PostgREST `or` filter that hides Google Doc placeholders: the empty, inactive source row the
 * Drive sync creates before a Doc's first publish (drive_inactive_reason 'drive_pending'). The
 * Doc is listed once its first sync publishes. Kept free of imports so list routes stay light.
 */
export const HIDE_DRIVE_PLACEHOLDERS =
  'drive_inactive_reason.is.null,drive_inactive_reason.neq.drive_pending';
