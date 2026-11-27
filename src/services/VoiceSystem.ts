/**
 * VoiceSystem: the app-side entry point of the voice output layer.
 *
 *   VoiceSystem
 *    ├─ EmotionController  (server; reached through VoiceApi.plan)
 *    ├─ VoiceProfile       (one fixed voice; DEFAULT_VOICE_PROFILE)
 *    ├─ TTSProvider        (server adapter, ElevenLabs; streamed by ticket)
 *    └─ AudioStreamer      (playback queue + controls)
 *
 * It only reads text the AI tutor already produced; it never calls or
 * changes the tutor. Plans are cached on the device for the life of their
 * tickets, so pressing play again does not analyse or generate again.
 */
import type { Utterance, VoiceContext, VoiceDirective, VoicePlanResponse } from '../domain/voice/contract';
import { DEFAULT_VOICE_PROFILE, type VoiceProfile } from '../domain/voice/profile';
import { VoiceError, type VoiceApi } from '../data/remote/voiceApi';
import type { AudioStreamer, StreamerState } from './AudioStreamer';

export const PLAN_TTL_MS = 50 * 60 * 1000; // tickets live 60 minutes on the server
export const PLAN_CACHE_LIMIT = 40;
/** After this long without speech, the next turn starts from a neutral state. */
export const CONTINUITY_WINDOW_MS = 5 * 60 * 1000;

export interface VoiceState extends StreamerState {
  /** A plan request is in flight for this queue id. */
  preparing: string | null;
  /** Directive of the sentence currently selected in the queue. */
  directive: VoiceDirective | null;
  errorCode: VoiceError['code'] | null;
  disclosure: string | null;
}

export interface VoiceSystemOptions {
  api: VoiceApi | null;
  streamer: AudioStreamer;
  profile?: VoiceProfile;
  now?: () => number;
}

export class VoiceSystem {
  readonly profile: VoiceProfile;
  private plans = new Map<string, { plan: VoicePlanResponse; at: number }>();
  private last: { directive: VoiceDirective; at: number } | null = null;
  private current: VoicePlanResponse | null = null;
  private preparing: string | null = null;
  private errorCode: VoiceError['code'] | null = null;
  private seq = 0;
  private listeners = new Set<(s: VoiceState) => void>();
  private snapshot: VoiceState;
  private readonly now: () => number;

  constructor(private readonly opts: VoiceSystemOptions) {
    this.profile = opts.profile ?? DEFAULT_VOICE_PROFILE;
    this.now = opts.now ?? Date.now;
    this.snapshot = this.compute();
    opts.streamer.subscribe(() => this.emit());
  }

  get available(): boolean {
    return this.opts.api !== null;
  }

  getState(): VoiceState {
    return this.snapshot;
  }

  subscribe(fn: (s: VoiceState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private compute(): VoiceState {
    const s = this.opts.streamer.getState();
    const directive = this.current?.items[s.index]?.directive ?? null;
    return { ...s, preparing: this.preparing, directive, errorCode: this.errorCode, disclosure: this.current?.disclosure ?? null };
  }

  private emit() {
    const s = this.opts.streamer.getState();
    const d = this.current?.items[s.index]?.directive;
    if (d && (s.status === 'playing' || s.status === 'loading')) this.last = { directive: d, at: this.now() };
    this.snapshot = this.compute();
    for (const l of this.listeners) l(this.snapshot);
  }

  private planKey(utterances: Utterance[], context: VoiceContext) {
    const { previous: _previous, ...rest } = context;
    return JSON.stringify([utterances, rest]);
  }

  /** How the previous spoken sentence sounded, if it was recent. */
  private previous(): VoiceContext['previous'] {
    if (!this.last || this.now() - this.last.at > CONTINUITY_WINDOW_MS) return null;
    const { emotion, intensity, warmth, pace } = this.last.directive;
    return { emotion, intensity, warmth, pace };
  }

  /** Speak sentences the AI already produced. `id` identifies the queue for the UI. */
  async speak(id: string, utterances: Utterance[], context: VoiceContext): Promise<void> {
    const api = this.opts.api;
    if (!api) {
      this.errorCode = 'not_configured';
      return this.emit();
    }
    if (utterances.length === 0) return;
    const run = ++this.seq;
    const key = this.planKey(utterances, context);
    let entry = this.plans.get(key);
    if (entry && this.now() - entry.at > PLAN_TTL_MS) {
      this.plans.delete(key);
      entry = undefined;
    }
    this.errorCode = null;
    if (!entry) {
      this.opts.streamer.stop();
      this.preparing = id;
      this.emit();
      try {
        const plan = await api.plan({ utterances, context: { ...context, previous: this.previous() } });
        entry = { plan, at: this.now() };
        this.plans.set(key, entry);
        while (this.plans.size > PLAN_CACHE_LIMIT) this.plans.delete(this.plans.keys().next().value as string);
      } catch (e) {
        if (run !== this.seq) return;
        this.preparing = null;
        this.errorCode = e instanceof VoiceError ? e.code : 'network';
        return this.emit();
      }
      if (run !== this.seq) return; // a newer request won
    }
    this.preparing = null;
    this.current = entry.plan;
    this.opts.streamer.playQueue(
      entry.plan.items.map((i) => api.audioUrl(i.ticket)),
      id,
    );
  }

  pause() {
    this.opts.streamer.pause();
  }
  resume() {
    this.opts.streamer.resume();
  }
  replay() {
    this.opts.streamer.replay();
  }
  stop() {
    this.seq += 1;
    this.preparing = null;
    this.opts.streamer.stop();
    this.emit();
  }

  dispose() {
    this.stop();
    this.opts.streamer.dispose();
    this.plans.clear();
    this.listeners.clear();
  }
}
