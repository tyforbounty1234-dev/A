import { AudioStreamer, type AudioBackend, type AudioHandle, type PlayerStatus } from '../../src/services/AudioStreamer';
import { VoiceSystem } from '../../src/services/VoiceSystem';
import { VoiceError, type VoiceApi } from '../../src/data/remote/voiceApi';
import type { VoicePlanResponse, VoiceRequest } from '../../src/domain/voice/contract';

class FakeHandle implements AudioHandle {
  listeners = new Set<(s: PlayerStatus) => void>();
  plays = 0;
  pauses = 0;
  released = false;
  constructor(readonly url: string) {}
  play() {
    this.plays++;
  }
  pause() {
    this.pauses++;
  }
  seekTo() {}
  release() {
    this.released = true;
  }
  onStatus(l: (s: PlayerStatus) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emit(s: Partial<PlayerStatus>) {
    for (const l of [...this.listeners]) l({ isLoaded: true, playing: false, isBuffering: false, didJustFinish: false, ...s });
  }
}

function backend() {
  const loads: FakeHandle[] = [];
  const b: AudioBackend = {
    load(url) {
      const h = new FakeHandle(url);
      loads.push(h);
      return h;
    },
  };
  return { b, loads, last: (url: string) => [...loads].reverse().find((h) => h.url === url)! };
}

const noTimer = { setTimer: () => 0, clearTimer: () => {} };

describe('AudioStreamer', () => {
  it('plays a queue in order, preloads the next item and returns to idle', () => {
    const { b, loads, last } = backend();
    const s = new AudioStreamer(b, noTimer);
    s.playQueue(['a', 'b'], 'q');
    expect(loads.map((h) => h.url)).toEqual(['a', 'b']); // b preloaded
    expect(s.getState().status).toBe('loading');
    last('a').emit({ playing: true });
    expect(s.getState().status).toBe('playing');
    last('a').emit({ didJustFinish: true });
    expect(s.getState()).toMatchObject({ status: 'loading', index: 1 });
    expect(loads).toHaveLength(2); // reused the preloaded player
    last('b').emit({ didJustFinish: true });
    expect(s.getState().status).toBe('idle');
  });

  it('supports pause, resume, stop and replay without reloading', () => {
    const { b, loads, last } = backend();
    const s = new AudioStreamer(b, noTimer);
    s.playQueue(['a'], 'q');
    last('a').emit({ playing: true });
    s.pause();
    expect(s.getState().status).toBe('paused');
    s.resume();
    expect(s.getState().status).toBe('playing');
    s.stop();
    expect(s.getState().status).toBe('idle');
    s.playQueue(['a'], 'q');
    s.replay();
    expect(loads).toHaveLength(1);
  });

  it('retries a failed item once with a fresh player, then reports the error', () => {
    const { b, loads, last } = backend();
    const s = new AudioStreamer(b, noTimer);
    s.playQueue(['a'], 'q');
    last('a').emit({ error: 'boom' });
    expect(loads).toHaveLength(2);
    expect(loads[0]!.released).toBe(true);
    last('a').emit({ error: 'boom' });
    expect(s.getState()).toMatchObject({ status: 'error', error: 'boom' });
  });

  it('times out a URL that never starts', () => {
    let fire: (() => void) | null = null;
    const { b, loads } = backend();
    const s = new AudioStreamer(b, { setTimer: (fn) => ((fire = fn), 1), clearTimer: () => {} });
    s.playQueue(['a'], 'q');
    fire!();
    expect(loads).toHaveLength(2); // retried
    fire!();
    expect(s.getState().status).toBe('error');
  });

  it('evicts least-recently-used players beyond the cache size', () => {
    const { b, loads } = backend();
    const s = new AudioStreamer(b, { ...noTimer, cacheSize: 2 });
    s.playQueue(['a'], '1');
    s.playQueue(['b'], '2');
    s.playQueue(['c'], '3');
    expect(loads.find((h) => h.url === 'a')!.released).toBe(true);
  });
});

describe('VoiceSystem', () => {
  function api(fail?: VoiceError) {
    const calls: VoiceRequest[] = [];
    const a: VoiceApi = {
      async plan(req) {
        calls.push(req);
        if (fail) throw fail;
        const plan: VoicePlanResponse = {
          items: req.utterances.map((u, i) => ({ directive: { text: u.text, emotion: 'happy', intensity: 0.5, pace: 'natural', warmth: 0.7 }, ticket: `t${calls.length}-${i}`, cached: false })),
          analyzer: 'contextual',
          disclosure: 'This voice is AI-generated.',
        };
        return plan;
      },
      audioUrl: (t) => `https://x/voice/audio?t=${t}`,
    };
    return { a, calls };
  }
  const utter = [{ text: 'Hello there.', role: 'reply' as const }];

  it('plans once per sentence set and replays from the device cache', async () => {
    const { a, calls } = api();
    const { b, last } = backend();
    const v = new VoiceSystem({ api: a, streamer: new AudioStreamer(b, noTimer) });
    await v.speak('q', utter, { source: 'chat' });
    expect(v.getState()).toMatchObject({ queueId: 'q', status: 'loading', disclosure: 'This voice is AI-generated.' });
    last('https://x/voice/audio?t=t1-0').emit({ playing: true });
    expect(v.getState().directive?.emotion).toBe('happy');
    await v.speak('q', utter, { source: 'chat' });
    expect(calls).toHaveLength(1);
  });

  it('passes how the previous sentence sounded to the next turn', async () => {
    const { a, calls } = api();
    const { b, last } = backend();
    const v = new VoiceSystem({ api: a, streamer: new AudioStreamer(b, noTimer) });
    await v.speak('q1', utter, { source: 'chat' });
    last('https://x/voice/audio?t=t1-0').emit({ playing: true });
    await v.speak('q2', [{ text: 'Next one.', role: 'reply' }], { source: 'chat' });
    expect(calls[0]!.context.previous).toBeNull();
    expect(calls[1]!.context.previous).toMatchObject({ emotion: 'happy' });
  });

  it('surfaces errors and works without a server', async () => {
    const { a } = api(new VoiceError('quota_exceeded', 'limit'));
    const v = new VoiceSystem({ api: a, streamer: new AudioStreamer(backend().b, noTimer) });
    await v.speak('q', utter, { source: 'chat' });
    expect(v.getState().errorCode).toBe('quota_exceeded');
    const off = new VoiceSystem({ api: null, streamer: new AudioStreamer(backend().b, noTimer) });
    expect(off.available).toBe(false);
  });
});
