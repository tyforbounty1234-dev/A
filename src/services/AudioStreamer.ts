/**
 * Plays a queue of streamed audio URLs with playback controls. Platform
 * independent: the actual player comes from an injected backend (expo-audio
 * in the app, a fake in tests).
 *
 * Latency: the first URL starts streaming immediately and the next one is
 * preloaded while the current one plays. Loaded players are kept in a small
 * LRU, so replaying a sentence does not download or generate it again.
 */

export interface PlayerStatus {
  isLoaded: boolean;
  playing: boolean;
  isBuffering: boolean;
  didJustFinish: boolean;
  /** Set by backends that can detect a load/playback failure. */
  error?: string;
}

export interface AudioHandle {
  play(): void;
  pause(): void;
  seekTo(seconds: number): void | Promise<void>;
  release(): void;
  onStatus(listener: (s: PlayerStatus) => void): () => void;
}

export interface AudioBackend {
  load(url: string): AudioHandle;
}

export type StreamerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

export interface StreamerState {
  status: StreamerStatus;
  /** Index of the current item in the queue. */
  index: number;
  total: number;
  /** Id of the queue (set by the caller) so the UI knows what is playing. */
  queueId: string | null;
  error: string | null;
}

export interface AudioStreamerOptions {
  cacheSize?: number;
  /** Give up on a URL that has not started within this time (ms). */
  loadTimeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

const IDLE: StreamerState = { status: 'idle', index: 0, total: 0, queueId: null, error: null };

export class AudioStreamer {
  private state: StreamerState = IDLE;
  private queue: string[] = [];
  private listeners = new Set<(s: StreamerState) => void>();
  private cache = new Map<string, AudioHandle>();
  private current: { url: string; handle: AudioHandle; unsubscribe: () => void; retried: boolean } | null = null;
  private timer: unknown = null;
  private readonly setTimer: NonNullable<AudioStreamerOptions['setTimer']>;
  private readonly clearTimer: NonNullable<AudioStreamerOptions['clearTimer']>;

  constructor(
    private readonly backend: AudioBackend,
    private readonly opts: AudioStreamerOptions = {},
  ) {
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  getState(): StreamerState {
    return this.state;
  }

  subscribe(fn: (s: StreamerState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(next: Partial<StreamerState>) {
    this.state = { ...this.state, ...next };
    for (const l of this.listeners) l(this.state);
  }

  private handleFor(url: string): AudioHandle {
    const hit = this.cache.get(url);
    if (hit) {
      this.cache.delete(url);
      this.cache.set(url, hit); // most recently used
      return hit;
    }
    const h = this.backend.load(url);
    this.cache.set(url, h);
    const max = this.opts.cacheSize ?? 6;
    for (const [u, old] of this.cache) {
      if (this.cache.size <= max) break;
      if (u === this.current?.url || u === url) continue;
      old.release();
      this.cache.delete(u);
    }
    return h;
  }

  private evict(url: string) {
    this.cache.get(url)?.release();
    this.cache.delete(url);
  }

  /** Start playing a new queue, replacing whatever is playing. */
  playQueue(urls: string[], queueId: string | null = null): void {
    this.detach(true);
    this.queue = [...urls];
    if (urls.length === 0) return this.set({ ...IDLE });
    this.set({ status: 'loading', index: 0, total: urls.length, queueId, error: null });
    this.start(0, false);
  }

  private start(index: number, retried: boolean) {
    const url = this.queue[index];
    if (url === undefined) return;
    const handle = this.handleFor(url);
    const unsubscribe = handle.onStatus((s) => this.onStatus(url, s));
    this.current = { url, handle, unsubscribe, retried };
    this.armTimeout();
    void Promise.resolve(handle.seekTo(0)).catch(() => {});
    handle.play();
    // Preload the next sentence while this one plays.
    const next = this.queue[index + 1];
    if (next !== undefined) this.handleFor(next);
  }

  private armTimeout() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (this.state.status === 'loading') this.fail('timeout');
    }, this.opts.loadTimeoutMs ?? 15_000);
  }

  private onStatus(url: string, s: PlayerStatus) {
    if (!this.current || this.current.url !== url) return;
    if (s.error) return this.fail(s.error);
    if (s.didJustFinish) return this.advance();
    if (s.playing && !s.isBuffering && this.state.status !== 'playing') {
      if (this.timer !== null) {
        this.clearTimer(this.timer);
        this.timer = null;
      }
      this.set({ status: 'playing' });
    } else if (s.isBuffering && this.state.status === 'playing') this.set({ status: 'loading' });
  }

  private fail(message: string) {
    const cur = this.current;
    if (!cur) return;
    // One retry with a fresh player (the audio is usually cached on the server by then).
    if (!cur.retried) {
      cur.unsubscribe();
      this.evict(cur.url);
      this.current = null;
      this.start(this.state.index, true);
      return;
    }
    this.detach(false);
    this.evict(cur.url);
    this.set({ status: 'error', error: message });
  }

  private advance() {
    const nextIndex = this.state.index + 1;
    this.detach(false);
    if (nextIndex >= this.queue.length) return this.set({ status: 'idle', index: 0 });
    this.set({ status: 'loading', index: nextIndex });
    this.start(nextIndex, false);
  }

  private detach(pause: boolean) {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    const cur = this.current;
    if (!cur) return;
    cur.unsubscribe();
    if (pause) cur.handle.pause();
    this.current = null;
  }

  pause(): void {
    if (!this.current || (this.state.status !== 'playing' && this.state.status !== 'loading')) return;
    this.current.handle.pause();
    this.set({ status: 'paused' });
  }

  resume(): void {
    if (!this.current || this.state.status !== 'paused') return;
    this.current.handle.play();
    this.set({ status: 'playing' });
  }

  stop(): void {
    this.detach(true);
    this.set({ ...IDLE });
  }

  /** Play the current queue again from the start (served from loaded players). */
  replay(): void {
    if (this.queue.length === 0) return;
    this.playQueue(this.queue, this.state.queueId);
  }

  /** Release every player (e.g. on sign-out or unmount). */
  dispose(): void {
    this.stop();
    for (const h of this.cache.values()) h.release();
    this.cache.clear();
    this.listeners.clear();
  }
}
