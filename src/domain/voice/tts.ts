/**
 * Provider-independent TTS interface. Provider specifics (endpoints, voice
 * ids, parameter names, inline cue syntax) live in adapters on the server.
 */
import type { DeliveryPlan } from './profile';

export interface SynthesisRequest {
  text: string;
  delivery: DeliveryPlan;
  /** Neighbouring sentences, for providers that use them to keep prosody continuous. */
  previousText?: string;
  nextText?: string;
  /** Stable seed so regenerating the same sentence sounds the same where supported. */
  seed?: number;
  signal?: AbortSignal;
}

export interface SynthesisResult {
  /** Audio bytes as they arrive (a provider without streaming returns one chunk). */
  stream: ReadableStream<Uint8Array>;
  contentType: string;
}

export interface TtsProvider {
  /** Identifies provider + voice + model; part of the audio cache key. */
  readonly id: string;
  readonly supportsStreaming: boolean;
  synthesize(req: SynthesisRequest): Promise<SynthesisResult>;
}

export type TtsErrorKind = 'auth' | 'quota' | 'rate_limited' | 'rejected' | 'unavailable';

export class TtsError extends Error {
  constructor(
    message: string,
    readonly kind: TtsErrorKind,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'TtsError';
  }
}
