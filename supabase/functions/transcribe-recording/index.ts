import { serve } from 'https://deno.land/std@0.208.0/http/server.ts';
import { createClient } from '@supabase/supabase-js';
import { writeAuditLog } from '../_shared/audit.ts';
import { validateAdminAuthFlexible } from '../_shared/auth.ts';
import { requestSummary } from './summary.ts';
import {
  failureFields,
  requestTranscription,
  runTranscriptionPipeline,
} from './transcription.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface StandupRecording {
  id: string;
  title: string;
  file_path: string;
  transcript: string | null;
  summary: string | null;
}

interface WebhookPayload {
  type: 'INSERT';
  table: string;
  record: StandupRecording;
  schema: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_TRANSCRIPT_LENGTH = 50_000; // chars

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// ---------------------------------------------------------------------------
// Supabase client (service role - bypasses RLS)
// ---------------------------------------------------------------------------

function getSupabaseAdmin() {
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  }
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

// ---------------------------------------------------------------------------
// Speech-to-text via OpenAI API
// ---------------------------------------------------------------------------

// Must equal AI_MODELS.transcription in packages/ai/src/models.ts (Edge Functions run on Deno and cannot
// import the package; tests/lib/ai-model-ids.test.ts checks this).
const TRANSCRIPTION_MODEL = 'gpt-transcribe';

function transcribeAudio(audioBytes: Uint8Array, filename: string): Promise<string> {
  // Throws `TranscriptionError` on any failure, so error text is never mistaken for a transcript.
  return requestTranscription({
    apiKey: Deno.env.get('OPENAI_API_KEY'),
    audioBytes,
    filename,
    model: TRANSCRIPTION_MODEL,
    timeoutMs: 300_000, // 5 minutes for large audio files
  });
}

// ---------------------------------------------------------------------------
// Summary generation via Anthropic Claude API
// ---------------------------------------------------------------------------

// Claude Haiku 5.5 has no dated variant, so the id is used exactly as written.
// tests/lib/ai-model-ids.test.ts rejects retired and previous-generation Claude ids.
const SUMMARY_MODEL = 'claude-haiku-5-5';

function generateSummary(transcript: string): Promise<string> {
  // Throws `SummaryError` on any failure; the pipeline then stores no summary and no error text.
  return requestSummary({
    apiKey: Deno.env.get('ANTHROPIC_API_KEY'),
    transcript,
    model: SUMMARY_MODEL,
    timeoutMs: 60_000,
  });
}

// ---------------------------------------------------------------------------
// Main processing pipeline
// ---------------------------------------------------------------------------

async function processRecording(recordingId: string): Promise<{ status: string }> {
  const supabase = getSupabaseAdmin();

  // 1. Fetch the recording record
  const { data: recording, error: fetchError } = await supabase
    .from('standup_recordings')
    .select('id, title, file_path, transcript, summary')
    .eq('id', recordingId)
    .single();

  if (fetchError || !recording) {
    throw new Error(`Recording not found: ${fetchError?.message ?? recordingId}`);
  }

  // 2. Skip if already transcribed
  if (recording.transcript) {
    console.log(`Recording ${recordingId} already has a transcript. Skipping.`);
    return { status: 'already_processed' };
  }

  // Transcribe, summarize and store. A download, transcription or update failure is recorded by
  // `recordFailure` before it is rethrown, and nothing is stored for it. A summary failure keeps the
  // transcript and stores no summary.
  await runTranscriptionPipeline(
    {
      transcribe: async () => {
        // 3. Download audio from standup-recordings bucket
        const { data: audioData, error: downloadError } = await supabase.storage
          .from('standup-recordings')
          .download(recording.file_path);

        if (downloadError || !audioData) {
          throw new Error(`Failed to download audio: ${downloadError?.message ?? 'unknown'}`);
        }

        const audioBytes = new Uint8Array(await audioData.arrayBuffer());
        const filename = recording.file_path.split('/').pop() ?? 'recording.mp3';

        console.log(`Processing recording ${recordingId}: ${filename} (${audioBytes.length} bytes)`);

        // 4. Transcribe audio via OpenAI
        return await transcribeAudio(audioBytes, filename);
      },
      // 5. Generate summary via Claude
      summarize: generateSummary,
      persist: async ({ transcript, summary, summaryFailure }) => {
        // 6. Update recording with transcript and summary
        const { error: updateError } = await supabase
          .from('standup_recordings')
          .update({
            transcript,
            // null when summarizing failed: never error text.
            summary,
            updated_at: new Date().toISOString(),
          })
          .eq('id', recordingId);

        if (updateError) {
          throw new Error(`Failed to update recording: ${updateError.message}`);
        }

        // 7. Log to audit_logs
        await writeAuditLog(supabase, {
          action: 'transcribe_recording',
          tableName: 'standup_recordings',
          recordId: recordingId,
          metadata: {
            transcript_length: transcript.length,
            has_summary: summary !== null,
            // Fixed code and status of a failed summary only, never a provider body or message.
            ...(summaryFailure === null
              ? {}
              : {
                  summary_error_type: summaryFailure.error_type,
                  summary_error_code: summaryFailure.error_code,
                  summary_http_status: summaryFailure.http_status,
                }),
          },
        });
      },
      recordFailure: async (error) => {
        // Only the error type, a fixed code and the HTTP status: provider bodies and parser
        // messages can contain transcript text.
        const fields = failureFields(error);
        console.error(
          `Recording ${recordingId} failed: ${fields.error_type}` +
            `${fields.error_code ? ` ${fields.error_code}` : ''}` +
            `${fields.http_status === undefined ? '' : ` HTTP ${fields.http_status}`}`
        );
        await writeAuditLog(supabase, {
          action: 'transcribe_recording_failed',
          tableName: 'standup_recordings',
          recordId: recordingId,
          metadata: fields,
        });
      },
    },
    MAX_TRANSCRIPT_LENGTH
  );

  console.log(`Completed transcription for recording ${recordingId}`);

  return { status: 'completed' };
}

// ---------------------------------------------------------------------------
// HTTP handler
// ---------------------------------------------------------------------------

serve(async (req: Request) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // Validate admin authentication (service role key or admin secret)
    const auth = await validateAdminAuthFlexible(req);
    if (!auth.ok) {
      return new Response(JSON.stringify({ error: auth.error }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body = await req.json();

    // Support both webhook payload (INSERT trigger) and direct invocation
    let recordingId: string;

    if (body.type === 'INSERT' && body.record?.id) {
      // Database webhook trigger
      recordingId = body.record.id as string;
    } else if (body.recording_id) {
      // Direct invocation
      recordingId = body.recording_id as string;
    } else {
      return new Response(
        JSON.stringify({
          error: 'Invalid payload. Provide webhook payload or { recording_id }',
        }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.log(`Processing standup recording: ${recordingId}`);

    const result = await processRecording(recordingId);

    console.log(`Result for recording ${recordingId}: ${result.status}`);

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`Edge function error: ${message}`);

    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
