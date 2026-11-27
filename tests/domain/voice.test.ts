import { webcrypto } from 'node:crypto';
import { EMOTIONS, isSpeakableEnglish, parseVoiceRequest, validateDirective, type Utterance, type VoiceContext, type VoiceDirective } from '../../src/domain/voice/contract';
import { analyzeContextually, EmotionController, parseEmotionOutput, type EmotionLlm } from '../../src/domain/voice/emotion';
import { learnerSignals } from '../../src/domain/voice/learnerSignals';
import { DEFAULT_VOICE_PROFILE, planDelivery } from '../../src/domain/voice/profile';
import { signTicket, verifyTicket } from '../../src/domain/voice/ticket';
import { MAX_INTENSITY, smoothSequence } from '../../src/domain/voice/transitions';
import { handleVoiceAudio, handleVoicePlan, type StoredAnalysis, type VoiceDeps } from '../../src/domain/voice/voiceCore';
import type { TtsProvider } from '../../src/domain/voice/tts';
import type { ReviewRecord } from '../../src/domain/types';

if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });

const u = (text: string, role: Utterance['role'] = 'reply', note?: string): Utterance => ({ text, role, ...(note ? { note } : {}) });

describe('contract', () => {
  it('accepts English prose and rejects markup, audio tags and other scripts', () => {
    expect(isSpeakableEnglish('Cutting the budget would only exacerbate the problem.')).toBe(true);
    expect(isSpeakableEnglish('She ____ the offer.')).toBe(true);
    expect(isSpeakableEnglish('[laughs] Hello')).toBe(false);
    expect(isSpeakableEnglish('<break time="1s"/>')).toBe(false);
    expect(isSpeakableEnglish('こんにちは')).toBe(false);
  });

  it('parses requests and sanitises context', () => {
    const r = parseVoiceRequest({ utterances: [{ text: '  Hello   there. ', role: 'reply' }], context: { source: 'BAD SOURCE', learner: { recentAccuracy: 3 } } });
    expect(r.ok && r.request.utterances[0]!.text).toBe('Hello there.');
    expect(r.ok && r.request.context.source).toBe('chat');
    expect(r.ok && r.request.context.learner?.recentAccuracy).toBeUndefined();
    expect(parseVoiceRequest({ utterances: [] }).ok).toBe(false);
    expect(parseVoiceRequest({ utterances: [{ text: 'Hi', role: 'shout' }] }).ok).toBe(false);
  });

  it('validates directives strictly', () => {
    const good = { text: 'Well done.', emotion: 'encouraging', intensity: 0.65, pace: 'natural', warmth: 0.85 };
    expect(validateDirective(good).ok).toBe(true);
    expect(validateDirective({ ...good, intensity: 1.2 }).ok).toBe(false);
    expect(validateDirective({ ...good, emotion: 'angry' }).ok).toBe(false);
    expect(validateDirective({ ...good, pace: 'fast' }).ok).toBe(false);
    expect(validateDirective(good, 'Something else.').ok).toBe(false);
  });
});

describe('contextual emotion analysis', () => {
  it('the same sentence sounds different in different conversational situations', () => {
    const text = 'Remember that "affect" is usually a verb.';
    const afterCorrect = analyzeContextually(u(text, 'feedback'), { source: 'exercises', learner: { lastAnswerCorrect: true, recentAccuracy: 0.9 } });
    const afterStruggle = analyzeContextually(u(text, 'feedback'), { source: 'exercises', learner: { lastAnswerCorrect: true, recentAccuracy: 0.4, consecutiveMistakes: 0 } });
    const afterWrong = analyzeContextually(u(text, 'feedback'), { source: 'exercises', learner: { lastAnswerCorrect: false, consecutiveMistakes: 3 } });
    expect(afterCorrect.emotion).toBe('happy');
    expect(afterStruggle.emotion).toBe('encouraging');
    expect(afterWrong.emotion).toBe('empathetic');
    expect(afterWrong.pace).toBe('slow');
    expect(afterWrong.warmth).toBeGreaterThan(afterCorrect.warmth);
  });

  it('a positive word alone does not override the conversational situation', () => {
    const d = analyzeContextually(u('Great effort, but the answer was "effect".', 'feedback'), { source: 'exercises', learner: { lastAnswerCorrect: false, consecutiveMistakes: 2 } });
    expect(d.emotion).toBe('empathetic');
  });

  it('defaults to neutral, reads hardship soberly, and questions with curiosity', () => {
    expect(analyzeContextually(u('The meeting starts at nine.', 'example'), { source: 'examples' }).emotion).toBe('neutral');
    const hard = analyzeContextually(u('Rising prices exacerbated the hardship of poor families.', 'example'), { source: 'examples' });
    expect(['serious', 'sad']).toContain(hard.emotion);
    expect(hard.intensity).toBeLessThanOrEqual(0.6);
    expect(analyzeContextually(u('Which word fits the blank: ____?', 'exercise'), { source: 'exercises' }).emotion).toBe('curious');
  });

  it('negation flips the affect cue', () => {
    const a = analyzeContextually(u('She was happy with the result.', 'example'), { source: 'examples' });
    const b = analyzeContextually(u('She was not happy with the result.', 'example'), { source: 'examples' });
    expect(a.emotion).toBe('happy');
    expect(b.emotion).not.toBe('happy');
  });

  it('always yields values inside the contract', () => {
    for (const role of ['example', 'paraphrase', 'exercise', 'feedback', 'reply'] as const) {
      for (const lastAnswerCorrect of [true, false, null]) {
        const d = analyzeContextually(u('We celebrated the victory! It was amazing!', role), { source: 'chat', learner: { lastAnswerCorrect } });
        expect(validateDirective({ text: 'We celebrated the victory!', ...d }).ok).toBe(true);
        expect(EMOTIONS).toContain(d.emotion);
        expect(d.intensity).toBeGreaterThanOrEqual(0);
        expect(d.intensity).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe('LLM emotion analysis', () => {
  const us = [u('Nice work on that one.', 'feedback'), u('Now try the next sentence.', 'reply')];
  const llm = (content: unknown): EmotionLlm & { calls: number } => {
    const o = {
      calls: 0,
      async complete() {
        o.calls++;
        return { text: typeof content === 'string' ? content : JSON.stringify(content), model: 'm' };
      },
    };
    return o;
  };

  it('uses validated model output and falls back per sentence', async () => {
    const m = llm({ items: [{ index: 0, emotion: 'encouraging', intensity: 0.6, pace: 'natural', warmth: 0.8 }, { index: 1, emotion: 'loud', intensity: 2, pace: 'x', warmth: 0 }] });
    const r = await new EmotionController({ llm: m }).analyze(us, { source: 'exercises', learner: { lastAnswerCorrect: true } });
    expect(r.analyzer).toBe('llm');
    expect(r.directives[0]!.emotion).toBe('encouraging');
    expect(EMOTIONS).toContain(r.directives[1]!.emotion);
    expect(r.directives.map((d) => d.text)).toEqual(us.map((x) => x.text));
  });

  it('falls back to contextual analysis when the model fails', async () => {
    const failing: EmotionLlm = { complete: async () => Promise.reject(new Error('down')) };
    expect((await new EmotionController({ llm: failing }).analyze(us, { source: 'chat' })).analyzer).toBe('contextual');
    expect((await new EmotionController({ llm: llm('not json') }).analyze(us, { source: 'chat' })).analyzer).toBe('contextual');
  });

  it('ignores duplicate and out-of-range indexes', () => {
    const out = parseEmotionOutput(
      JSON.stringify({ items: [{ index: 5, emotion: 'sad', intensity: 0.5, pace: 'slow', warmth: 0.5 }, { index: 0, emotion: 'happy', intensity: 0.4, pace: 'natural', warmth: 0.7 }, { index: 0, emotion: 'sad', intensity: 0.4, pace: 'natural', warmth: 0.7 }] }),
      us,
    );
    expect(out[0]?.emotion).toBe('happy');
    expect(out[1]).toBeNull();
  });
});

describe('transitions', () => {
  const d = (emotion: VoiceDirective['emotion'], intensity: number, extra: Partial<VoiceDirective> = {}): VoiceDirective => ({ text: 'Hello there.', emotion, intensity, pace: 'natural', warmth: 0.7, ...extra });

  it('caps intensity per emotion (no exaggeration)', () => {
    const [a, b] = smoothSequence([d('excited', 1), d('sad', 1)]);
    expect(a!.intensity).toBeLessThanOrEqual(MAX_INTENSITY.excited);
    expect(b!.intensity).toBeLessThanOrEqual(MAX_INTENSITY.sad);
  });

  it('softens a jump between distant emotions and limits drift', () => {
    const [, sad] = smoothSequence([d('excited', 0.6), d('sad', 0.5)]);
    expect(sad!.intensity).toBeLessThan(0.5);
    const [, same] = smoothSequence([d('happy', 0.2), d('happy', 0.75)]);
    expect(same!.intensity).toBeCloseTo(0.45);
    const [, warm] = smoothSequence([d('neutral', 0.3, { warmth: 0.3 }), d('neutral', 0.3, { warmth: 0.95 })]);
    expect(warm!.warmth).toBeCloseTo(0.5);
    const [, pace] = smoothSequence([d('neutral', 0.3, { pace: 'slow' }), d('neutral', 0.3, { pace: 'brisk' })]);
    expect(pace!.pace).toBe('natural');
  });

  it('continues from the previous turn', () => {
    const [x] = smoothSequence([d('happy', 0.8)], { emotion: 'happy', intensity: 0.3, warmth: 0.7, pace: 'natural' });
    expect(x!.intensity).toBeCloseTo(0.55);
  });
});

describe('voice profile', () => {
  it('keeps identity parameters fixed and delivery inside bounds for every emotion', () => {
    const { bounds, base } = DEFAULT_VOICE_PROFILE;
    for (const emotion of EMOTIONS) {
      for (const intensity of [0, 0.5, 1]) {
        for (const pace of ['slow', 'natural', 'brisk'] as const) {
          const p = planDelivery({ text: 'Hi there.', emotion, intensity, pace, warmth: 1 });
          expect(p.similarity).toBe(base.similarity);
          expect(p.stability).toBeGreaterThanOrEqual(bounds.minStability);
          expect(p.stability).toBeLessThanOrEqual(bounds.maxStability);
          expect(p.style).toBeLessThanOrEqual(bounds.maxStyle);
          expect(p.speed).toBeGreaterThanOrEqual(bounds.minSpeed);
          expect(p.speed).toBeLessThanOrEqual(bounds.maxSpeed);
        }
      }
    }
  });

  it('adds an inline cue only for clearly felt emotions', () => {
    expect(planDelivery({ text: 'Hi.', emotion: 'encouraging', intensity: 0.65, pace: 'natural', warmth: 0.85 }).cue).toBe('encouragingly');
    expect(planDelivery({ text: 'Hi.', emotion: 'encouraging', intensity: 0.2, pace: 'natural', warmth: 0.85 }).cue).toBeNull();
    expect(planDelivery({ text: 'Hi.', emotion: 'neutral', intensity: 1, pace: 'natural', warmth: 0.5 }).cue).toBeNull();
  });
});

describe('learner signals', () => {
  const r = (isCorrect: boolean, reviewedAt: string) => ({ isCorrect, reviewedAt }) as ReviewRecord;
  it('computes accuracy and the current mistake streak from the newest reviews', () => {
    expect(learnerSignals([])).toEqual({});
    const s = learnerSignals([r(true, '2026-01-01'), r(false, '2026-01-03'), r(false, '2026-01-02'), r(true, '2026-01-04')]);
    expect(s).toEqual({ recentAccuracy: 0.5, consecutiveMistakes: 0 });
    expect(learnerSignals([r(true, '2026-01-01'), r(false, '2026-01-02'), r(false, '2026-01-03')]).consecutiveMistakes).toBe(2);
  });
});

describe('tickets', () => {
  const d: VoiceDirective = { text: 'Hello there.', emotion: 'neutral', intensity: 0.3, pace: 'natural', warmth: 0.7 };
  const k = 'a'.repeat(64);
  it('round-trips and rejects tampering, wrong secret and expiry', async () => {
    const t = await signTicket({ k, u: 'user', d, exp: 1000 }, 'secret-1');
    expect((await verifyTicket(t, 'secret-1', 999))?.d).toEqual(d);
    expect(await verifyTicket(t, 'secret-2', 999)).toBeNull();
    expect(await verifyTicket(t, 'secret-1', 1001)).toBeNull();
    const [body, sig] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ k, u: 'user', d: { ...d, text: 'Something else.' }, exp: 1000 })).toString('base64url');
    expect(await verifyTicket(`${forged}.${sig}`, 'secret-1', 999)).toBeNull();
    expect(await verifyTicket(`${body}`, 'secret-1', 999)).toBeNull();
  });
});

describe('voiceCore', () => {
  async function sha256(text: string) {
    const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Buffer.from(b).toString('hex');
  }
  function deps(over: Partial<VoiceDeps> = {}) {
    const analyses = new Map<string, StoredAnalysis>();
    const audio = new Map<string, Uint8Array<ArrayBuffer>>();
    const synth: string[] = [];
    const tts: TtsProvider = {
      id: 'fake:voice1',
      supportsStreaming: true,
      async synthesize(req) {
        synth.push(req.text);
        return {
          contentType: 'audio/mpeg',
          stream: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array([1, 2, 3]));
              c.enqueue(new Uint8Array([4, 5]));
              c.close();
            },
          }),
        };
      },
    };
    const d: VoiceDeps = {
      cache: {
        findAnalysis: async (k) => analyses.get(k) ?? null,
        saveAnalysis: async (k, a) => void analyses.set(k, a),
        hasAudio: async (k) => audio.has(k),
        getAudio: async (k) => (audio.has(k) ? { bytes: audio.get(k)!, contentType: 'audio/mpeg' } : null),
        putAudio: async (k, b) => void audio.set(k, b as Uint8Array<ArrayBuffer>),
      },
      quota: { reserve: async () => true },
      tts,
      llm: null,
      hash: sha256,
      ticketSecret: 's'.repeat(32),
      now: () => new Date('2026-11-27T00:00:00Z'),
      dailyCharLimit: 5000,
      ...over,
    };
    return { d, audio, synth, analyses };
  }
  const ok = (r: Awaited<ReturnType<typeof handleVoicePlan>>) => {
    if (!('items' in r.body)) throw new Error(`plan failed: ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const body = { utterances: [{ text: 'Well done, that was right.', role: 'feedback' }], context: { source: 'exercises', learner: { lastAnswerCorrect: true } } };

  it('plans, streams once, then serves from cache', async () => {
    const { d, audio, synth } = deps();
    const plan = ok(await handleVoicePlan(body, 'user-1', d));
    expect(plan.items[0]!.cached).toBe(false);
    const first = await handleVoiceAudio(plan.items[0]!.ticket, d);
    if (!('kind' in first) || first.kind !== 'stream') throw new Error('expected stream');
    const got = new Uint8Array(await new Response(first.stream).arrayBuffer());
    await first.saved;
    expect([...got]).toEqual([1, 2, 3, 4, 5]);
    expect(audio.size).toBe(1);
    const second = await handleVoiceAudio(plan.items[0]!.ticket, d);
    expect('kind' in second && second.kind).toBe('cached');
    expect(synth).toHaveLength(1);
    const replan = await handleVoicePlan(body, 'user-1', d);
    expect(ok(replan).items[0]!.cached).toBe(true);
  });

  it('does not cache a fallback analysis caused by a model outage', async () => {
    const { d, analyses } = deps({ llm: { complete: async () => Promise.reject(new Error('down')) } });
    const r = await handleVoicePlan(body, 'u', d);
    expect(ok(r).analyzer).toBe('contextual');
    expect(analyses.size).toBe(0);
  });

  it('enforces the quota before generating', async () => {
    const { d, synth } = deps({ quota: { reserve: async () => false } });
    const plan = ok(await handleVoicePlan(body, 'u', d));
    const r = await handleVoiceAudio(plan.items[0]!.ticket, d);
    expect('status' in r && r.status).toBe(429);
    expect(synth).toHaveLength(0);
  });

  it('a different previous emotion changes the delivery smoothly, not the text', async () => {
    const { d } = deps();
    const ctx = (previous: VoiceContext['previous']) => ({ ...body, context: { ...body.context, previous } });
    const a = await handleVoicePlan(ctx(null), 'u', d);
    const b = await handleVoicePlan(ctx({ emotion: 'sad', intensity: 0.5, warmth: 0.7, pace: 'slow' }), 'u', d);
    expect(ok(b).items[0]!.directive.text).toBe(ok(a).items[0]!.directive.text);
    expect(ok(b).items[0]!.directive.intensity).toBeLessThan(ok(a).items[0]!.directive.intensity);
  });
});
