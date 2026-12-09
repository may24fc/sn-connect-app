-- Deterministic two-session regression test: child rows vs. archiving a UHP client.
--
-- Covers migration 20261209000003 (uhp_require_live_client). A note, activity or attachment
-- insert that waits on `uhp_undo_client_import`'s row lock must fail with P0002 once undo
-- archives the client, and in the other lock order a child insert that commits first must
-- make undo keep the client.
--
-- Run (LOCAL Supabase only; needs `pnpm supabase:start` and `pnpm e2e:seed`):
--
--   PGPASSWORD=<local supabase_admin password> psql \
--     "postgresql://supabase_admin@127.0.0.1:55322/postgres" \
--     -v ON_ERROR_STOP=1 -f tests/sql/uhp-child-row-race.sql
--
-- supabase_admin is the local superuser, which dblink needs to open sessions. No password is
-- stored in this file: psql reads PGPASSWORD for its own connection, and the script reads the
-- same variable itself (\getenv, psql 15+) for the dblink sessions it opens back to the
-- server's internal port 5432. It refuses to run when PGPASSWORD is unset or empty. It aborts unless the seeded sample accounts exist (a fingerprint of the local
-- database).
--
-- How it works: the orchestrating session drives three dblink backends. `adm` runs in
-- autocommit and creates and removes fixtures; `s1` and `s2` are the two racing sessions.
-- Blocking is proven with pg_locks (a waiting, ungranted lock for s2's backend) before s1
-- commits, so there are no sleeps standing in for ordering. Exit status is non-zero on any
-- failed assertion. Fixtures are named 'sql-race-%', but cleanup deletes only the client ids
-- this run created (at the end and on failure), never by name pattern. The dblink extension is dropped again if this script
-- created it.

\set ON_ERROR_STOP on

\getenv pgpass PGPASSWORD
\if :{?pgpass}
  SELECT (:'pgpass' = '') AS pgpass_empty \gset
\else
  \set pgpass_empty true
\endif
\if :pgpass_empty
  \echo 'PGPASSWORD must be set to the local supabase_admin password: PGPASSWORD=... psql "<url>" -f tests/sql/uhp-child-row-race.sql'
  DO $$ BEGIN RAISE EXCEPTION 'PGPASSWORD is unset or empty'; END $$;
\endif
-- Session-local setting read by the DO block below; never written to a file or the database.
SELECT set_config('race.pgpass', :'pgpass', false) \gset

DO $race$
DECLARE
  -- libpq conninfo value: single-quoted, with backslash and single quote backslash-escaped.
  conn_str constant text :=
    'host=127.0.0.1 port=5432 dbname=postgres user=supabase_admin password=''' ||
    replace(replace(current_setting('race.pgpass'), '\', '\\'), '''', '\''') || '''';
  v_ids uuid[] := ARRAY[]::uuid[];
  v_created_ext boolean := false;
  v_actor uuid;
  v_other uuid;
  v_kind text;
  v_order text;
  v_case int := 0;
  v_batch uuid;
  v_client uuid;
  v_child_sql text;
  v_count int;
  v_deleted_at timestamptz;
  v_result jsonb;
  v_pid int;
  v_waited int;
  v_blocked boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE email = 'admin@example.com') THEN
    RAISE EXCEPTION 'Not the seeded local database; run pnpm e2e:seed on the local stack';
  END IF;
  SELECT id INTO v_actor FROM auth.users WHERE email = 'associate@example.com';
  SELECT id INTO v_other FROM auth.users WHERE email = 'employee@example.com';
  IF v_actor IS NULL OR v_other IS NULL THEN
    RAISE EXCEPTION 'Sample accounts missing; run pnpm e2e:seed';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'dblink') THEN
    CREATE EXTENSION dblink SCHEMA extensions;
    v_created_ext := true;
  END IF;

  BEGIN
    PERFORM extensions.dblink_connect('adm', conn_str);

    FOREACH v_kind IN ARRAY ARRAY['activity', 'attachment', 'note'] LOOP
      FOREACH v_order IN ARRAY ARRAY['undo_first', 'child_first'] LOOP
        v_case := v_case + 1;
        v_batch := gen_random_uuid();

        -- Fixture: an untouched imported client (created_at = updated_at, an hour old).
        SELECT t.id INTO v_client FROM extensions.dblink('adm', format(
          $q$INSERT INTO public.uhp_clients
               (name, import_batch_id, import_source, import_row_key, created_by,
                created_at, updated_at)
             VALUES ('sql-race-%s-%s-%s', %L, 'spreadsheet', 'r', %L,
                     now() - interval '1 hour', now() - interval '1 hour')
             RETURNING id$q$, v_kind, v_order, v_case, v_batch, v_actor)) AS t(id uuid);
        v_ids := v_ids || v_client;

        -- A child row that is "touched" evidence for undo. Attachments come from another
        -- user, because an attachment by the client's creator would be undone with it.
        v_child_sql := CASE v_kind
          WHEN 'activity' THEN format(
            $q$INSERT INTO public.uhp_client_activities (client_id, title, direction, created_by)
               VALUES (%L, 'Follow-up call', 'outbound', %L)$q$, v_client, v_actor)
          WHEN 'note' THEN format(
            $q$INSERT INTO public.uhp_client_notes (client_id, title, created_by)
               VALUES (%L, 'Race note', %L)$q$, v_client, v_actor)
          ELSE format(
            $q$INSERT INTO public.uhp_client_attachments
                 (client_id, storage_path, file_name, mime_type, file_size, created_by)
               VALUES (%L, 'sql-race/%s.png', 'race.png', 'image/png', 10, %L)$q$,
            v_client, v_case, v_other)
        END;

        PERFORM extensions.dblink_connect('s1', conn_str);
        PERFORM extensions.dblink_connect('s2', conn_str);
        SELECT t.pid INTO v_pid
        FROM extensions.dblink('s2', 'SELECT pg_backend_pid()') AS t(pid int);

        IF v_order = 'undo_first' THEN
          -- (a) s1 undoes the client and holds its locks; s2's child insert queues behind it.
          PERFORM extensions.dblink_exec('s1', 'BEGIN');
          SELECT t.r::jsonb INTO v_result FROM extensions.dblink('s1', format(
            'SELECT public.uhp_undo_client_import(%L, %L, true)::text', v_batch, v_actor))
            AS t(r text);
          IF (v_result ->> 'deleted')::int <> 1 THEN
            RAISE EXCEPTION 'case %: undo should delete the untouched client, got %', v_case, v_result;
          END IF;
          PERFORM extensions.dblink_send_query('s2', v_child_sql);
        ELSE
          -- (b) s1 inserts the child and holds its locks; s2's undo queues behind it.
          PERFORM extensions.dblink_exec('s1', 'BEGIN');
          PERFORM extensions.dblink_exec('s1', v_child_sql);
          PERFORM extensions.dblink_send_query('s2', format(
            'SELECT public.uhp_undo_client_import(%L, %L, true)::text', v_batch, v_actor));
        END IF;

        -- Prove s2 is really waiting on a lock before s1 commits.
        v_blocked := false;
        FOR v_waited IN 1..200 LOOP
          IF EXISTS (SELECT 1 FROM pg_locks WHERE pid = v_pid AND NOT granted) THEN
            v_blocked := true;
            EXIT;
          END IF;
          PERFORM pg_sleep(0.05);
        END LOOP;
        IF NOT v_blocked THEN
          RAISE EXCEPTION 'case % (% / %): session 2 never blocked on a lock', v_case, v_kind, v_order;
        END IF;
        IF extensions.dblink_is_busy('s2') = 0 THEN
          RAISE EXCEPTION 'case %: session 2 finished before session 1 committed', v_case;
        END IF;

        PERFORM extensions.dblink_exec('s1', 'COMMIT');

        IF v_order = 'undo_first' THEN
          -- The queued insert must now fail with P0002 and leave no child row.
          BEGIN
            PERFORM * FROM extensions.dblink_get_result('s2', true) AS t(x text);
            RAISE EXCEPTION 'case % (% / %): child insert succeeded against an archived client',
              v_case, v_kind, v_order USING ERRCODE = 'XX001';
          EXCEPTION WHEN SQLSTATE 'P0002' THEN
            NULL; -- expected
          END;
        ELSE
          SELECT t.r::jsonb INTO v_result
          FROM extensions.dblink_get_result('s2', true) AS t(r text);
          IF (v_result ->> 'deleted')::int <> 0 OR (v_result ->> 'kept')::int <> 1 THEN
            RAISE EXCEPTION 'case % (% / %): undo should keep the client, got %',
              v_case, v_kind, v_order, v_result;
          END IF;
        END IF;

        -- Final state, read through the autocommit session.
        SELECT t.d INTO v_deleted_at FROM extensions.dblink('adm', format(
          'SELECT deleted_at FROM public.uhp_clients WHERE id = %L', v_client))
          AS t(d timestamptz);
        SELECT t.n INTO v_count FROM extensions.dblink('adm', format(
          'SELECT count(*)::int FROM public.%s WHERE client_id = %L%s',
          CASE v_kind WHEN 'activity' THEN 'uhp_client_activities'
                      WHEN 'note' THEN 'uhp_client_notes'
                      ELSE 'uhp_client_attachments' END,
          v_client, ' AND deleted_at IS NULL AND ' ||
          CASE v_kind WHEN 'activity' THEN $c$title = 'Follow-up call'$c$
                      WHEN 'note' THEN $c$title = 'Race note'$c$
                      ELSE 'true' END)) AS t(n int);

        IF v_order = 'undo_first' THEN
          IF v_deleted_at IS NULL THEN
            RAISE EXCEPTION 'case %: client should be archived', v_case;
          END IF;
          IF v_count <> 0 THEN
            RAISE EXCEPTION 'case % (% / %): % live child row(s) written to an archived client',
              v_case, v_kind, v_order, v_count;
          END IF;
        ELSE
          IF v_deleted_at IS NOT NULL THEN
            RAISE EXCEPTION 'case % (% / %): client was archived despite a committed child row',
              v_case, v_kind, v_order;
          END IF;
          IF v_count <> 1 THEN
            RAISE EXCEPTION 'case %: expected the committed child row to remain, found %',
              v_case, v_count;
          END IF;
        END IF;

        RAISE NOTICE 'PASS case % (% / %)', v_case, v_kind, v_order;
        PERFORM extensions.dblink_disconnect('s1');
        PERFORM extensions.dblink_disconnect('s2');
      END LOOP;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    -- Release any held locks, then remove fixtures, then re-raise the original error.
    DECLARE
      v_conn text;
    BEGIN
      FOREACH v_conn IN ARRAY ARRAY['s2', 's1'] LOOP
        BEGIN
          PERFORM extensions.dblink_cancel_query(v_conn);
          PERFORM extensions.dblink_disconnect(v_conn);
        EXCEPTION WHEN OTHERS THEN NULL;
        END;
      END LOOP;
      BEGIN
        PERFORM extensions.dblink_exec('adm', format(
          'DELETE FROM public.uhp_clients WHERE id = ANY(%L::uuid[])', v_ids));
        PERFORM extensions.dblink_disconnect('adm');
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
      IF v_created_ext THEN DROP EXTENSION IF EXISTS dblink; END IF;
    END;
    RAISE;
  END;

  -- Success: clean up fixtures (child rows cascade with the client).
  PERFORM extensions.dblink_exec('adm', format(
    'DELETE FROM public.uhp_clients WHERE id = ANY(%L::uuid[])', v_ids));
  PERFORM extensions.dblink_disconnect('adm');
  IF v_created_ext THEN DROP EXTENSION dblink; END IF;
  RAISE NOTICE 'All % race cases passed', v_case;
END
$race$;
