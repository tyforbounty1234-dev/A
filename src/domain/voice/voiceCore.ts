/**
 * Server-side orchestration of the voice layer (runs in the `voice` Edge
 * Function; tested with Jest). All I/O is injected.
 *
 *   plan:  validate request → analysis cache → Emotion Controller (LLM or
 *          contextual) → transition smoothing → validate every directive →
 *          sign one audio ticket per sentence.
 *   audio: verify ticket → audio cache (no repeated generation) → daily
 *          character quota → TTS provider (streamed) → save to cache.
 *
 * Nothing unvalidated reaches the TTS provider, and the AI tutor's own logic
 * is never called or changed here.
 */
import {
  AI_VOICE_DISCLOSURE,
  VOICE_ERROR_STATUS,
  parseVoiceRequest,
  validateDirective,
  type VoiceDirective,
  type VoiceErrorCode,
  type VoicePlanResponse,
  type VoiceRequest,
} from './contract';
import { ANALYZER_VERSION, EmotionController, type EmotionLlm } from './emotion';
import { DEFAULT_VOICE_PROFILE, planDelivery, type VoiceProfile } from './profile';
import { signTicket, verifyTicket } from './ticket';
import { smoothSequence } from './transitions';
import { TtsError, type TtsProvider } from './tts';

export type RawAnalysis = Omit<VoiceDirective, 'text'>;
export interface StoredAnalysis {
  analyzer: 'llm' | 'contextual';
  items: RawAnalysis[];
}

export interface VoiceCache {
  findAnalysis(key: string): Promise<StoredAnalysis | null>;
  saveAnalysis(key: string, analysis: StoredAnalysis): Promise<void>;
  hasAudio(key: string): Promise<boolean>;
  getAudio(key: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string } | null>;
  putAudio(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
}

export interface VoiceQuota {
  /** Atomically count `chars` against the user's daily limit; false when the limit is reached. */
  reserve(userId: string, chars: number, dailyLimit: number): Promise<boolean>;
}

export interface VoiceDeps {
  cache: VoiceCache;
  quota: VoiceQuota;
  tts: TtsProvider;
  llm: EmotionLlm | null;
  hash(text: string): Promise<string>;
  ticketSecret: string;
  now(): Date;
  dailyCharLimit: number;
  profile?: VoiceProfile;
  ticketTtlSeconds?: number;
  log?: (event: string, data: Record<string, unknown>) => void;
}

export type VoiceFailure = { status: number; body: { error: { code: VoiceErrorCode; message: string } } };
const fail = (code: VoiceErrorCode, message: string): VoiceFailure => ({ status: VOICE_ERROR_STATUS[code], body: { error: { code, message } } });

/** Context features that affect the analysis, coarsened so near-identical situations share a cache entry. */
function analysisKeyMaterial(r: VoiceRequest) {
  const l = r.context.learner ?? {};
  return [
    ANALYZER_VERSION,
    r.context.source,
    r.context.surroundingText ?? '',
    l.recentAccuracy === undefined ? null : Math.round(l.recentAccuracy * 10) / 10,
    l.lastAnswerCorrect ?? null,
    Math.min(l.consecutiveMistakes ?? 0, 4),
    r.utterances.map((u) => [u.role, u.text, u.note ?? '']),
  ];
}

export function audioKeyMaterial(tts: TtsProvider, profile: VoiceProfile, d: VoiceDirective, prev?: string, next?: string) {
  return [tts.id, profile.name, d, planDelivery(d, profile), prev ?? '', next ?? ''];
}

export async function handleVoicePlan(rawBody: unknown, userId: string, deps: VoiceDeps): Promise<{ status: 200; body: VoicePlanResponse } | VoiceFailure> {
  const log = deps.log ?? (() => {});
  const parsed = parseVoiceRequest(rawBody);
  if (!parsed.ok) return fail('bad_request', parsed.reason);
  const request = parsed.request;
  const profile = deps.profile ?? DEFAULT_VOICE_PROFILE;

  // 1. Emotion analysis (cached, so the same exchange is not re-analysed).
  const analysisKey = await deps.hash(JSON.stringify(analysisKeyMaterial(request)));
  let stored = await deps.cache.findAnalysis(analysisKey).catch(() => null);
  if (!stored || stored.items.length !== request.utterances.length) {
    const controller = new EmotionController({ llm: deps.llm, profile, log });
    const result = await controller.analyzeRaw(request.utterances, request.context);
    stored = { analyzer: result.analyzer, items: result.directives.map(({ emotion, intensity, pace, warmth }) => ({ emotion, intensity, pace, warmth })) };
    // A fallback result caused by a model outage is not cached, so the next request retries the model.
    if (stored.analyzer === 'llm' || !deps.llm) await deps.cache.saveAnalysis(analysisKey, stored).catch((e) => log('voice_cache_error', { message: String(e) }));
  }
  const { analyzer, items: raw } = stored;

  // 2. Natural transitions from the previous turn and between sentences.
  const directives = smoothSequence(
    request.utterances.map((u, i) => ({ text: u.text, ...raw[i]! })),
    request.context.previous ?? null,
  );

  // 3. Validate, key and sign.
  const exp = Math.floor(deps.now().getTime() / 1000) + (deps.ticketTtlSeconds ?? 3600);
  const items: VoicePlanResponse['items'] = [];
  for (let i = 0; i < directives.length; i++) {
    const v = validateDirective(directives[i], request.utterances[i]!.text);
    if (!v.ok) {
      log('voice_invalid_directive', { errors: v.errors });
      return fail('server_error', 'could not prepare the voice');
    }
    const prev = request.utterances[i - 1]?.text;
    const next = request.utterances[i + 1]?.text;
    const k = await deps.hash(JSON.stringify(audioKeyMaterial(deps.tts, profile, v.directive, prev, next)));
    const cached = await deps.cache.hasAudio(k).catch(() => false);
    const ticket = await signTicket({ k, u: userId, d: v.directive, prev, next, exp }, deps.ticketSecret);
    items.push({ directive: v.directive, ticket, cached });
  }
  return { status: 200, body: { items, analyzer, disclosure: AI_VOICE_DISCLOSURE } };
}

export type AudioResult =
  | { kind: 'cached'; bytes: Uint8Array<ArrayBuffer>; contentType: string }
  | { kind: 'stream'; stream: ReadableStream<Uint8Array>; contentType: string; /** Resolves once the audio has been saved (or failed to). */ saved: Promise<void> }
  | VoiceFailure;

export async function handleVoiceAudio(ticket: string, deps: VoiceDeps): Promise<AudioResult> {
  const log = deps.log ?? (() => {});
  const profile = deps.profile ?? DEFAULT_VOICE_PROFILE;
  const t = await verifyTicket(ticket, deps.ticketSecret, Math.floor(deps.now().getTime() / 1000));
  if (!t) return fail('invalid_ticket', 'the audio link is invalid or has expired');

  const hit = await deps.cache.getAudio(t.k).catch((e) => {
    log('voice_cache_error', { message: String(e) });
    return null;
  });
  if (hit) return { kind: 'cached', ...hit };

  if (!(await deps.quota.reserve(t.u, t.d.text.length, deps.dailyCharLimit))) return fail('quota_exceeded', 'daily voice limit reached');

  let result;
  try {
    result = await deps.tts.synthesize({
      text: t.d.text,
      delivery: planDelivery(t.d, profile),
      previousText: t.prev,
      nextText: t.next,
      seed: parseInt(t.k.slice(0, 8), 16),
    });
  } catch (e) {
    log('tts_error', { message: e instanceof Error ? e.message : String(e), kind: e instanceof TtsError ? e.kind : 'unknown' });
    if (e instanceof TtsError && e.kind === 'rejected') return fail('bad_request', 'the voice provider rejected this sentence');
    return fail('tts_unavailable', 'the voice service is temporarily unavailable');
  }

  // Stream to the listener while collecting a copy for the cache.
  const [toClient, toCache] = result.stream.tee();
  const saved = (async () => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      const reader = toCache.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        size += value.length;
      }
      if (size === 0) return;
      const bytes = new Uint8Array(size);
      let o = 0;
      for (const c of chunks) {
        bytes.set(c, o);
        o += c.length;
      }
      await deps.cache.putAudio(t.k, bytes, result.contentType);
    } catch (e) {
      log('voice_cache_error', { message: e instanceof Error ? e.message : String(e) });
    }
  })();
  return { kind: 'stream', stream: toClient, contentType: result.contentType, saved };
}
