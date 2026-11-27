/**
 * Client for the `voice` Edge Function. The app sends English text plus
 * conversational context and receives validated directives and signed audio
 * tickets. ElevenLabs and OpenAI keys stay on the server.
 */
import { FunctionsFetchError, FunctionsHttpError, FunctionsRelayError, type SupabaseClient } from '@supabase/supabase-js';
import type { VoiceErrorCode, VoicePlanResponse, VoiceRequest } from '../../domain/voice/contract';

export interface VoiceApi {
  plan(request: VoiceRequest): Promise<VoicePlanResponse>;
  /** URL a media player can stream directly. */
  audioUrl(ticket: string): string;
}

export class VoiceError extends Error {
  constructor(
    readonly code: VoiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VoiceError';
  }
}

const CODES = new Set<VoiceErrorCode>(['unauthorized', 'bad_request', 'quota_exceeded', 'tts_unavailable', 'not_configured', 'invalid_ticket', 'network', 'server_error']);

export function isVoicePlan(x: unknown, count: number): x is VoicePlanResponse {
  if (!x || typeof x !== 'object') return false;
  const r = x as Record<string, unknown>;
  return (
    Array.isArray(r.items) &&
    r.items.length === count &&
    r.items.every((i) => !!i && typeof i === 'object' && typeof (i as { ticket?: unknown }).ticket === 'string' && !!(i as { directive?: unknown }).directive) &&
    typeof r.disclosure === 'string'
  );
}

async function toVoiceError(error: unknown): Promise<VoiceError> {
  if (error instanceof VoiceError) return error;
  if (error instanceof FunctionsHttpError) {
    const res = error.context as Response | undefined;
    const status = res?.status ?? 500;
    let code: VoiceErrorCode = status === 401 ? 'unauthorized' : status === 404 || status === 501 ? 'not_configured' : status === 429 ? 'quota_exceeded' : status >= 500 ? 'server_error' : 'bad_request';
    let message = error.message;
    try {
      const body = (await res?.json()) as { error?: { code?: string; message?: string } } | undefined;
      if (body?.error?.code && CODES.has(body.error.code as VoiceErrorCode)) code = body.error.code as VoiceErrorCode;
      if (body?.error?.message) message = body.error.message;
    } catch {
      // keep the status-based code
    }
    return new VoiceError(code, message);
  }
  if (error instanceof FunctionsFetchError || error instanceof FunctionsRelayError) return new VoiceError('network', 'could not reach the voice service');
  return new VoiceError('network', error instanceof Error ? error.message : String(error));
}

export class SupabaseVoiceApi implements VoiceApi {
  constructor(
    private readonly db: SupabaseClient,
    private readonly projectUrl: string,
  ) {}

  async plan(request: VoiceRequest): Promise<VoicePlanResponse> {
    const { data, error } = await this.db.functions.invoke('voice', { body: request });
    if (error) throw await toVoiceError(error);
    if (!isVoicePlan(data, request.utterances.length)) throw new VoiceError('server_error', 'unexpected response from the voice service');
    return data;
  }

  audioUrl(ticket: string): string {
    return `${this.projectUrl.replace(/\/+$/, '')}/functions/v1/voice/audio?t=${encodeURIComponent(ticket)}`;
  }
}
