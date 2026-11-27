/**
 * voice Edge Function entry point. Deploy without the gateway JWT check so a
 * media player can fetch audio by ticket; POST still verifies the session:
 *
 *   supabase functions deploy voice --no-verify-jwt
 *
 * Secrets (set with `supabase secrets set`, never in the app):
 *   ELEVENLABS_API_KEY    required
 *   ELEVENLABS_VOICE_ID   required; the one fixed voice for every emotion
 *   ELEVENLABS_MODEL      optional, default eleven_multilingual_v2
 *                         (eleven_v3 / eleven_v4* also read inline delivery cues)
 *   VOICE_TICKET_SECRET   required; random string ≥ 32 chars for signing audio tickets
 *   VOICE_DAILY_CHARS     optional, characters per user per 24 hours (default 5000)
 *   OPENAI_API_KEY        optional; enables LLM emotion analysis (else contextual analysis)
 *   VOICE_EMOTION_MODEL   optional, default gpt-5-mini
 */
import { createClient } from '@supabase/supabase-js';
import { OpenAiLlm } from '../ai-tutor/openai.ts';
import { ElevenLabsTts } from './elevenlabs.ts';
import { createVoiceHandler } from './handler.ts';
import { SupabaseVoiceStore } from './store.ts';

const env = (k: string) => Deno.env.get(k) || undefined;
const url = env('SUPABASE_URL')!;
const publicKey = env('SUPABASE_ANON_KEY') ?? env('SUPABASE_PUBLISHABLE_KEY')!;
const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY') ?? env('SUPABASE_SECRET_KEY');
const elevenKey = env('ELEVENLABS_API_KEY');
const voiceId = env('ELEVENLABS_VOICE_ID');
const ticketSecret = env('VOICE_TICKET_SECRET');
const openAiKey = env('OPENAI_API_KEY');
const dailyCharLimit = Math.max(0, Math.floor(Number(env('VOICE_DAILY_CHARS') ?? 5000))) || 5000;

const service = serviceKey ? createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
const configured = service && elevenKey && voiceId && ticketSecret && ticketSecret.length >= 32;
if (!configured) console.log(JSON.stringify({ event: 'voice_not_configured' }));

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const store = service ? new SupabaseVoiceStore(service) : null;

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

Deno.serve(
  createVoiceHandler({
    async authenticate(authorization) {
      const token = authorization.replace(/^Bearer\s+/i, '');
      const client = createClient(url, publicKey, { auth: { persistSession: false, autoRefreshToken: false } });
      const { data, error } = await client.auth.getUser(token);
      if (error || !data.user) return null;
      return data.user.id;
    },
    deps: configured
      ? {
          cache: store!,
          quota: store!,
          tts: new ElevenLabsTts({ apiKey: elevenKey!, voiceId: voiceId!, modelId: env('ELEVENLABS_MODEL') }),
          llm: openAiKey ? new OpenAiLlm({ apiKey: openAiKey, model: env('VOICE_EMOTION_MODEL') ?? 'gpt-5-mini', maxOutputTokens: 1500, timeoutMs: 15_000 }) : null,
          hash: sha256,
          ticketSecret: ticketSecret!,
          now: () => new Date(),
          dailyCharLimit,
        }
      : null,
    waitUntil: typeof EdgeRuntime !== 'undefined' ? (p) => EdgeRuntime!.waitUntil(p) : undefined,
  }),
);
