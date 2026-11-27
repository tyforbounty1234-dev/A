// Deno tests for the voice HTTP layer and the ElevenLabs adapter (run: npm run test:edge).
// ElevenLabs and OpenAI are replaced by a local fake server; nothing leaves the machine.
import { createVoiceHandler } from './handler.ts';
import { ElevenLabsTts } from './elevenlabs.ts';
import { OpenAiLlm } from '../ai-tutor/openai.ts';
import type { StoredAnalysis, VoiceCache, VoiceDeps, VoiceQuota } from '../_shared/lexicore/domain/voice/voiceCore.ts';
import type { VoicePlanResponse } from '../_shared/lexicore/domain/voice/contract.ts';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}
function assertEquals<T>(a: T, b: T, msg = '') {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

const VOICE_ID = 'Abc123VoiceId456';
const SECRET = 'x'.repeat(40);
const AUDIO = new Uint8Array(Array.from({ length: 3000 }, (_, i) => i % 251));

/** Fake ElevenLabs (/v1/text-to-speech/...) and OpenAI (/v1/chat/completions). */
function fakeApis(opts: { ttsStatus?: number; llmContent?: unknown } = {}) {
  const tts: { url: string; key: string | null; body: Record<string, unknown> }[] = [];
  const llm: Record<string, unknown>[] = [];
  const ac = new AbortController();
  const server = Deno.serve({ hostname: '127.0.0.1', port: 0, signal: ac.signal, onListen: () => {} }, async (req) => {
    const u = new URL(req.url);
    if (u.pathname.startsWith('/v1/text-to-speech/')) {
      tts.push({ url: u.pathname + u.search, key: req.headers.get('xi-api-key'), body: await req.json() });
      if (opts.ttsStatus && opts.ttsStatus !== 200) return new Response(JSON.stringify({ detail: { status: 'quota_exceeded' } }), { status: opts.ttsStatus });
      // Stream the audio in three chunks.
      const parts = [AUDIO.slice(0, 1000), AUDIO.slice(1000, 2000), AUDIO.slice(2000)];
      const stream = new ReadableStream<Uint8Array>({
        async pull(c) {
          const p = parts.shift();
          if (!p) return c.close();
          await new Promise((r) => setTimeout(r, 5));
          c.enqueue(p);
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'audio/mpeg' } });
    }
    llm.push(await req.json());
    return Response.json({ model: 'gpt-test', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(opts.llmContent ?? { items: [] }) } }] });
  });
  const addr = server.addr as Deno.NetAddr;
  return { base: `http://127.0.0.1:${addr.port}`, tts, llm, close: async () => { ac.abort(); await server.finished; } };
}

function memoryStore() {
  const analyses = new Map<string, StoredAnalysis>();
  const audio = new Map<string, Uint8Array<ArrayBuffer>>();
  const used = new Map<string, number>();
  const s: VoiceCache & VoiceQuota & { audio: typeof audio; analyses: typeof analyses } = {
    audio,
    analyses,
    findAnalysis: async (k) => analyses.get(k) ?? null,
    saveAnalysis: async (k, a) => void analyses.set(k, a),
    hasAudio: async (k) => audio.has(k),
    getAudio: async (k) => (audio.has(k) ? { bytes: audio.get(k)!, contentType: 'audio/mpeg' } : null),
    putAudio: async (k, b) => void audio.set(k, b as Uint8Array<ArrayBuffer>),
    reserve: async (u, n, limit) => {
      const total = (used.get(u) ?? 0) + n;
      if (total > limit) return false;
      used.set(u, total);
      return true;
    },
  };
  return s;
}

async function sha256(text: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function setup(base: string, opts: { withLlm?: boolean; limit?: number } = {}) {
  const store = memoryStore();
  const pending: Promise<unknown>[] = [];
  const deps: VoiceDeps = {
    cache: store,
    quota: store,
    tts: new ElevenLabsTts({ apiKey: 'el-test-key', voiceId: VOICE_ID, baseUrl: base, retryDelayMs: 1 }),
    llm: opts.withLlm ? new OpenAiLlm({ apiKey: 'sk-test', model: 'gpt-test', baseUrl: `${base}/v1`, retryDelayMs: 1 }) : null,
    hash: sha256,
    ticketSecret: SECRET,
    now: () => new Date(),
    dailyCharLimit: opts.limit ?? 5000,
    log: () => {},
  };
  const handler = createVoiceHandler({
    authenticate: async (a) => (a === 'Bearer good' ? '00000000-0000-4000-8000-000000000001' : null),
    deps,
    waitUntil: (p) => void pending.push(p),
    log: () => {},
  });
  return { store, handler, settle: () => Promise.all(pending) };
}

const plan = (body: unknown, auth = 'Bearer good') =>
  new Request('http://localhost/voice', { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const audio = (ticket: string, headers: Record<string, string> = {}) => new Request(`http://localhost/voice/audio?t=${encodeURIComponent(ticket)}`, { headers });

const REQUEST = {
  utterances: [
    { text: 'Rising prices exacerbated the hardship of poor families.', role: 'example' },
    { text: 'Cutting the budget would only exacerbate the problem.', role: 'example' },
  ],
  context: { source: 'examples', learner: { recentAccuracy: 0.8 } },
};

Deno.test('plan requires a session; audio requires a valid ticket', async () => {
  const api = fakeApis();
  try {
    const { handler } = setup(api.base);
    assertEquals((await handler(plan(REQUEST, ''))).status, 401);
    assertEquals((await handler(plan(REQUEST, 'Bearer bad'))).status, 401);
    assertEquals((await handler(audio('nope.nope'))).status, 403);
    assertEquals(api.tts.length, 0, 'no TTS call without a valid ticket');
  } finally {
    await api.close();
  }
});

Deno.test('plan → streamed audio → cached replay with Range; same voice id throughout', async () => {
  const api = fakeApis();
  try {
    const { handler, store, settle } = setup(api.base);
    const res = await handler(plan(REQUEST));
    assertEquals(res.status, 200);
    const body = (await res.json()) as VoicePlanResponse;
    assertEquals(body.items.length, 2);
    assertEquals(body.analyzer, 'contextual');
    assert(body.disclosure.includes('AI-generated'), 'disclosure present');
    for (const it of body.items) assert(it.directive.intensity >= 0 && it.directive.intensity <= 1, 'intensity in range');

    // First play: streamed from the provider.
    const first = await handler(audio(body.items[0]!.ticket));
    assertEquals(first.status, 200);
    assertEquals(first.headers.get('X-AI-Generated'), 'true');
    assertEquals(first.headers.get('X-Voice-Cache'), 'miss');
    assertEquals(new Uint8Array(await first.arrayBuffer()).length, AUDIO.length);
    await settle();
    assertEquals(store.audio.size, 1, 'audio saved to cache');

    // Second play: served from the cache, no new generation, Range honoured.
    const again = await handler(audio(body.items[0]!.ticket, { Range: 'bytes=0-99' }));
    assertEquals(again.status, 206);
    assertEquals(again.headers.get('Content-Range'), `bytes 0-99/${AUDIO.length}`);
    assertEquals((await again.arrayBuffer()).byteLength, 100);
    assertEquals(api.tts.length, 1, 'generated once');

    // A new plan for the same request reports the cached audio.
    const replan = (await (await handler(plan(REQUEST))).json()) as VoicePlanResponse;
    assertEquals(replan.items[0]!.cached, true);

    await handler(audio(body.items[1]!.ticket)).then((r) => r.arrayBuffer());
    for (const c of api.tts) {
      assert(c.url.startsWith(`/v1/text-to-speech/${VOICE_ID}/stream`), 'fixed voice id and streaming endpoint');
      assertEquals(c.key, 'el-test-key');
      const vs = c.body.voice_settings as Record<string, number>;
      assertEquals(vs.similarity_boost, 0.85, 'identity parameter fixed');
      assert(vs.stability >= 0.38 && vs.stability <= 0.75, 'stability within identity bounds');
      assert(!String(c.body.text).startsWith('['), 'no inline cues for multilingual_v2');
    }
    assertEquals(api.tts[1]!.body.previous_text, REQUEST.utterances[0]!.text, 'continuity text sent');
  } finally {
    await api.close();
  }
});

Deno.test('LLM analysis is used, validated, and smoothed', async () => {
  const api = fakeApis({
    llmContent: {
      items: [
        { index: 0, emotion: 'excited', intensity: 1, pace: 'brisk', warmth: 0.7 },
        { index: 1, emotion: 'shouting', intensity: 0.5, pace: 'natural', warmth: 0.7 }, // invalid → contextual fallback
      ],
    },
  });
  try {
    const { handler } = setup(api.base, { withLlm: true });
    const body = (await (await handler(plan({ ...REQUEST, context: { source: 'chat' } }))).json()) as VoicePlanResponse;
    assertEquals(body.analyzer, 'llm');
    assertEquals(body.items[0]!.directive.emotion, 'excited');
    assert(body.items[0]!.directive.intensity <= 0.65, 'excitement capped (no exaggeration)');
    assert(body.items[1]!.directive.emotion !== ('shouting' as never), 'invalid emotion rejected');
    assertEquals(api.llm.length, 1);
    const schema = (api.llm[0]!.response_format as { json_schema: { strict: boolean } }).json_schema;
    assertEquals(schema.strict, true);
  } finally {
    await api.close();
  }
});

Deno.test('quota and provider errors are mapped', async () => {
  const api = fakeApis({ ttsStatus: 401 });
  try {
    const { handler } = setup(api.base, { limit: 10 });
    const body = (await (await handler(plan(REQUEST))).json()) as VoicePlanResponse;
    assertEquals((await handler(audio(body.items[0]!.ticket))).status, 429, 'over the daily character limit');
    const { handler: h2 } = setup(api.base);
    const b2 = (await (await h2(plan(REQUEST))).json()) as VoicePlanResponse;
    const r = await h2(audio(b2.items[0]!.ticket));
    assertEquals(r.status, 503);
    assertEquals(((await r.json()) as { error: { code: string } }).error.code, 'tts_unavailable');
  } finally {
    await api.close();
  }
});

Deno.test('rejects markup and non-English text before any provider call', async () => {
  const api = fakeApis();
  try {
    const { handler } = setup(api.base);
    for (const text of ['[shouts] Hello there', '<speak>Hi</speak>', 'こんにちは、元気ですか']) {
      const r = await handler(plan({ utterances: [{ text, role: 'reply' }], context: { source: 'chat' } }));
      assertEquals(r.status, 400, text);
    }
    assertEquals(api.tts.length + api.llm.length, 0);
  } finally {
    await api.close();
  }
});

Deno.test('eleven_v3 gets a subtle inline cue only when the emotion is clear', () => {
  const tts = new ElevenLabsTts({ apiKey: 'k', voiceId: VOICE_ID, modelId: 'eleven_v3' });
  const base = { stability: 0.5, similarity: 0.85, style: 0.2, speed: 1 };
  assertEquals(tts.body({ text: 'Well done.', delivery: { ...base, cue: 'encouragingly' } }).text, '[encouragingly] Well done.');
  assertEquals(tts.body({ text: 'Well done.', delivery: { ...base, cue: null } }).text, 'Well done.');
});
