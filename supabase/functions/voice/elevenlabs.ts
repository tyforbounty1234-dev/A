/**
 * ElevenLabs adapter for the provider-independent TtsProvider interface.
 * Everything ElevenLabs-specific (endpoint, header, parameter names, inline
 * cue syntax) stays in this file. Runs only on the server.
 */
import { TtsError, type SynthesisRequest, type SynthesisResult, type TtsProvider } from '../_shared/lexicore/domain/voice/tts.ts';

export interface ElevenLabsOptions {
  apiKey: string;
  /** Fixed for every emotion: the speaker never changes. */
  voiceId: string;
  /** Default eleven_multilingual_v2 (most stable voice across generations). */
  modelId?: string;
  outputFormat?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Delay before the single retry of a transient failure (ms). */
  retryDelayMs?: number;
}

export const DEFAULT_ELEVENLABS_MODEL = 'eleven_multilingual_v2';

/** Models that read inline bracketed delivery cues such as "[warmly]". */
export function supportsInlineCues(modelId: string): boolean {
  return /^eleven_v[34]/.test(modelId);
}

export class ElevenLabsTts implements TtsProvider {
  readonly supportsStreaming = true;
  readonly id: string;
  private readonly model: string;

  constructor(private readonly opts: ElevenLabsOptions) {
    if (!/^[A-Za-z0-9]{8,64}$/.test(opts.voiceId)) throw new Error('invalid ElevenLabs voice id');
    this.model = opts.modelId ?? DEFAULT_ELEVENLABS_MODEL;
    this.id = `elevenlabs:${opts.voiceId}:${this.model}:${opts.outputFormat ?? 'mp3_44100_128'}`;
  }

  /** The exact request body; exported for tests. */
  body(req: SynthesisRequest): Record<string, unknown> {
    const d = req.delivery;
    const cued = supportsInlineCues(this.model) && d.cue;
    const body: Record<string, unknown> = {
      text: cued ? `[${d.cue}] ${req.text}` : req.text,
      model_id: this.model,
      language_code: supportsInlineCues(this.model) ? 'en' : undefined,
      voice_settings: {
        stability: d.stability,
        similarity_boost: d.similarity,
        style: d.style,
        use_speaker_boost: true,
        speed: d.speed,
      },
      previous_text: req.previousText,
      next_text: req.nextText,
      seed: req.seed,
    };
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    return body;
  }

  async synthesize(req: SynthesisRequest): Promise<SynthesisResult> {
    try {
      return await this.once(req);
    } catch (e) {
      if (!(e instanceof TtsError) || !e.retryable || req.signal?.aborted) throw e;
      await new Promise((r) => setTimeout(r, this.opts.retryDelayMs ?? 500));
      return await this.once(req);
    }
  }

  private async once(req: SynthesisRequest): Promise<SynthesisResult> {
    const doFetch = this.opts.fetch ?? fetch;
    const format = this.opts.outputFormat ?? 'mp3_44100_128';
    const url = `${this.opts.baseUrl ?? 'https://api.elevenlabs.io'}/v1/text-to-speech/${this.opts.voiceId}/stream?output_format=${encodeURIComponent(format)}`;
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 20_000);
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { 'xi-api-key': this.opts.apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify(this.body(req)),
        signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout,
      });
    } catch (e) {
      throw new TtsError(`request failed: ${e instanceof Error ? e.message : String(e)}`, 'unavailable', true);
    }
    if (!res.ok || !res.body) {
      const text = (await res.text().catch(() => '')).slice(0, 300);
      if (res.status === 401 && /quota/i.test(text)) throw new TtsError(`ElevenLabs quota: ${text}`, 'quota', false);
      if (res.status === 401 || res.status === 403) throw new TtsError(`ElevenLabs auth HTTP ${res.status}: ${text}`, 'auth', false);
      if (res.status === 429) throw new TtsError(`ElevenLabs rate limit: ${text}`, 'rate_limited', true);
      if (res.status === 400 || res.status === 422) throw new TtsError(`ElevenLabs rejected HTTP ${res.status}: ${text}`, 'rejected', false);
      throw new TtsError(`ElevenLabs HTTP ${res.status}: ${text}`, 'unavailable', res.status >= 500);
    }
    return { stream: res.body, contentType: res.headers.get('Content-Type')?.split(';')[0] || 'audio/mpeg' };
  }
}
