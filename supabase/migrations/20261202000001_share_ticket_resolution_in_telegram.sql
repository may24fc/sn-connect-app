-- Migration: Opt-in sharing of IT ticket resolution summaries to the Telegram community forum
-- Created: 2026-12-02
-- Description: A resolver can opt in, at the moment an IT ticket becomes resolved, to publish
--   its resolution summary. The "Resolved" Ticket Progress Feed post then includes the summary,
--   and tickets created from a forum post also get a reply on that original post. HR tickets
--   and non-opted-in resolutions keep the existing summary-free milestone post.

BEGIN;

ALTER TABLE public.tickets
  ADD COLUMN share_resolution_in_telegram boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.tickets.share_resolution_in_telegram IS
  'Resolver opted in to publish resolution_summary to the Telegram community forum when this IT ticket was last resolved.';

ALTER TABLE public.telegram_ticket_delivery_events
  DROP CONSTRAINT telegram_ticket_delivery_events_event_type_check;

ALTER TABLE public.telegram_ticket_delivery_events
  ADD CONSTRAINT telegram_ticket_delivery_events_event_type_check
  CHECK (event_type IN (
    'created',
    'assigned',
    'in_progress',
    'waiting_on_user',
    'resolved',
    'closed',
    'resolution_reply'
  ));

CREATE OR REPLACE FUNCTION public.enqueue_it_ticket_telegram_event()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_event text;
  v_reference text;
  v_shared_summary text;
  v_origin public.ticket_telegram_origins%ROWTYPE;
BEGIN
  IF NEW.deleted_at IS NOT NULL OR NEW.team <> 'it'::public.ticket_team THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' OR (OLD.team IS DISTINCT FROM NEW.team) THEN
    v_event := 'created';
  ELSIF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  ELSE
    v_event := CASE NEW.status::text
      WHEN 'assigned' THEN 'assigned'
      WHEN 'in_progress' THEN 'in_progress'
      WHEN 'waiting_on_user' THEN 'waiting_on_user'
      WHEN 'resolved' THEN 'resolved'
      WHEN 'closed' THEN 'closed'
      ELSE NULL END;
  END IF;
  IF v_event IS NULL THEN RETURN NEW; END IF;

  v_reference := upper(substr(replace(NEW.id::text, '-', ''), 1, 8));
  IF v_event = 'resolved' AND NEW.share_resolution_in_telegram THEN
    v_shared_summary := NULLIF(btrim(COALESCE(NEW.resolution_summary, '')), '');
  END IF;

  INSERT INTO public.telegram_ticket_delivery_events(ticket_id, event_type, payload)
  VALUES (NEW.id, v_event, jsonb_build_object(
    'ticketId', NEW.id,
    'reference', v_reference,
    'title', NEW.title,
    'category', COALESCE(NEW.category::text, 'other_it'),
    'featureArea', NEW.feature_area,
    'status', NEW.status::text,
    'resolutionSummary', v_shared_summary,
    'occurredAt', now()))
  ON CONFLICT (ticket_id, event_type) DO NOTHING;

  IF v_shared_summary IS NOT NULL THEN
    SELECT * INTO v_origin
    FROM public.ticket_telegram_origins
    WHERE ticket_id = NEW.id;

    IF FOUND THEN
      INSERT INTO public.telegram_ticket_delivery_events(ticket_id, event_type, payload)
      VALUES (NEW.id, 'resolution_reply', jsonb_build_object(
        'ticketId', NEW.id,
        'reference', v_reference,
        'title', NEW.title,
        'resolutionSummary', v_shared_summary,
        'chatId', v_origin.chat_id,
        'topicId', v_origin.topic_id,
        'sourceMessageId', v_origin.source_message_id,
        'occurredAt', now()))
      ON CONFLICT (ticket_id, event_type) DO NOTHING;
    END IF;
  END IF;

  RETURN NEW;
END $$;

COMMIT;
