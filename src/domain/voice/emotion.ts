/**
 * Emotion Controller: decides how each sentence should sound from the
 * conversational context. Independent of any TTS provider.
 *
 * Two analysers produce the same structured output:
 *
 *  - LLM analysis (preferred): a language model reads the whole exchange —
 *    what the learner just did, what the tutor explained, the sentence itself —
 *    and returns a directive per sentence (strict JSON schema, validated).
 *  - Contextual analysis (fallback, and for any sentence the model got wrong):
 *    combines conversation state (role of the sentence, the learner's last
 *    answer, mistake streak, recent accuracy), sentence form and a light
 *    affect reading of the sentence. Word lists are one weak signal among
 *    several, never the deciding one on their own.
 *
 * Results always pass through smoothSequence() before use.
 */
import {
  EMOTIONS,
  PACES,
  validateDirective,
  type Emotion,
  type Pace,
  type Utterance,
  type VoiceContext,
  type VoiceDirective,
} from './contract';
import { DEFAULT_VOICE_PROFILE, type VoiceProfile } from './profile';
import { smoothSequence } from './transitions';

/** Bump when the analysis changes; part of every cache key. */
export const ANALYZER_VERSION = 'v1';

/** Minimal model interface (matches the AI tutor's Llm, so the same client can be reused). */
export interface EmotionLlm {
  complete(req: {
    messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
    schemaName: string;
    schema: Record<string, unknown>;
  }): Promise<{ text: string; model: string }>;
}

type Scores = Record<Emotion, number>;
const zero = (): Scores => ({ neutral: 0, happy: 0, excited: 0, curious: 0, empathetic: 0, serious: 0, encouraging: 0, sad: 0 });
const round = (x: number) => Math.round(x * 100) / 100;
const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));

// ── Contextual analysis ───────────────────────────────────────────────────────

/** Weak affect cue from the sentence itself: valence −1..1 with negation handling. */
export function affectOf(text: string): number {
  const POS = /\b(love|loved|enjoy\w*|happy|glad|delight\w*|wonderful|great|success\w*|won|win|celebrat\w*|proud|beautiful|thank\w*|hope\w*|improv\w*|achiev\w*|exciting|amazing|fun|smil\w*|kind)\b/gi;
  const NEG = /\b(sad|sorrow\w*|grief|griev\w*|died|death|lost|lose|losing|fail\w*|tragic\w*|disaster\w*|suffer\w*|pain\w*|hurt|lonely|cry|cried|tears|afraid|fear\w*|worr\w*|poverty|hardship|war|victims?|ill|sick|terribl\w*|awful|exacerbat\w*|worse\w*|crisis)\b/gi;
  let score = 0;
  for (const [re, sign] of [
    [POS, 1],
    [NEG, -1],
  ] as const) {
    for (const m of text.matchAll(re)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 20), m.index).toLowerCase();
      const negated = /\b(not|never|no|n't|hardly)\b[^.,;]*$/.test(before);
      score += negated ? -sign * 0.5 : sign;
    }
  }
  return clamp(score / 2, -1, 1);
}

/** Pure conversation-state + form analysis for one sentence. */
export function analyzeContextually(u: Utterance, ctx: VoiceContext): Omit<VoiceDirective, 'text'> {
  const s = zero();
  s.neutral = 0.45; // resting state: a calm, friendly tutor
  const learner = ctx.learner ?? {};
  const acc = learner.recentAccuracy;
  const streak = learner.consecutiveMistakes ?? 0;
  const struggling = (acc !== undefined && acc < 0.6) || streak >= 2;

  // 1. Conversation state: what this sentence is doing in the exchange.
  switch (u.role) {
    case 'feedback':
      if (learner.lastAnswerCorrect === true) {
        // A correct answer after a hard stretch deserves encouragement; a routine one, quiet pleasure.
        if (struggling) s.encouraging += 0.9;
        else s.happy += 0.6;
        s.encouraging += 0.25;
      } else if (learner.lastAnswerCorrect === false) {
        s.empathetic += 0.55 + Math.min(streak, 4) * 0.12;
        s.encouraging += 0.3;
        s.serious += 0.15;
      } else s.neutral += 0.2;
      break;
    case 'exercise':
      s.curious += 0.45; // posing a question invites thinking
      if (struggling) s.encouraging += 0.25;
      break;
    case 'paraphrase':
      s.neutral += 0.25;
      s.serious += 0.1;
      break;
    case 'example':
    case 'reply':
      break;
  }
  if (ctx.source === 'mistakes') {
    s.serious += 0.15;
    s.empathetic += struggling ? 0.3 : 0.1;
  }

  // 2. Sentence form.
  const t = u.text.trim();
  if (/\?\s*$/.test(t) || /_{3,}/.test(t)) s.curious += 0.35;
  const exclaims = /!\s*$/.test(t);

  // 3. Affect of what is said (weak signal), in proportion to how clearly it reads.
  const v = affectOf(t);
  if (v > 0) {
    s.happy += v * 1.2;
    if (exclaims) s.excited += v * 1.1;
  } else if (v < 0) {
    // Example sentences about hardship are read soberly, not mournfully.
    s.serious += -v * 0.55;
    s.sad += -v * (u.role === 'example' ? 0.45 : 0.7);
  }
  if (exclaims && v >= 0) s.happy += 0.15;

  // Pick the strongest; intensity is how far it stands out from neutral.
  let emotion: Emotion = 'neutral';
  for (const e of EMOTIONS) if (s[e] > s[emotion]) emotion = e;
  const intensity = emotion === 'neutral' ? 0.3 : clamp(0.25 + (s[emotion] - s.neutral) * 0.6, 0.2, 0.8);

  // Pace: slower for long sentences, struggling learners and sober content.
  const words = t.split(/\s+/).length;
  let paceScore = 0;
  if (words > 22) paceScore -= 1;
  if (struggling) paceScore -= 1;
  if (emotion === 'sad' || emotion === 'empathetic' || emotion === 'serious') paceScore -= 0.5;
  if (emotion === 'excited') paceScore += 1;
  const pace: Pace = paceScore <= -1 ? 'slow' : paceScore >= 1 ? 'brisk' : 'natural';

  // Warmth: the tutor is warm by default, warmer when the learner needs support.
  let warmth = 0.65;
  if (struggling) warmth += 0.15;
  if (emotion === 'empathetic' || emotion === 'encouraging') warmth += 0.1;
  if (emotion === 'serious') warmth -= 0.1;

  return { emotion, intensity: round(intensity), pace, warmth: round(clamp(warmth)) };
}

// ── LLM analysis ─────────────────────────────────────────────────────────────

export const EMOTION_SCHEMA_NAME = 'voice_directives';

export const EMOTION_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'emotion', 'intensity', 'pace', 'warmth'],
        properties: {
          index: { type: 'integer' },
          emotion: { type: 'string', enum: [...EMOTIONS] },
          intensity: { type: 'number' },
          pace: { type: 'string', enum: [...PACES] },
          warmth: { type: 'number' },
        },
      },
    },
  },
};

export function buildEmotionPrompt(utterances: Utterance[], ctx: VoiceContext, profile: VoiceProfile = DEFAULT_VOICE_PROFILE) {
  const system = [
    `You direct the voice of an English tutor: ${profile.personality}, ${profile.accent} accent, ${profile.texture} voice, medium pitch.`,
    'For each sentence the tutor will read aloud, choose how it should sound, from the whole conversation — not from single words.',
    'Consider: what the learner just did and how they are doing overall, what the tutor is trying to achieve with the sentence,',
    'the meaning and mood of the sentence in context, and how the previous sentence sounded.',
    `Emotions: ${EMOTIONS.join(', ')}. Intensity 0.0–1.0; keep it understated (most sentences 0.2–0.6; above 0.75 only when clearly warranted).`,
    'An example sentence describing something sad is read soberly, not tearfully. Default to neutral when nothing calls for more.',
    'Pace: slow, natural or brisk. Warmth 0.0–1.0 (this tutor usually sits around 0.6–0.8).',
    'Never rewrite the sentences. Return one item per sentence, using its index.',
  ].join('\n');
  const user = JSON.stringify({
    source: ctx.source,
    learner: ctx.learner ?? null,
    surroundingText: ctx.surroundingText ?? null,
    previousSentenceSounded: ctx.previous ?? null,
    sentences: utterances.map((u, index) => ({ index, role: u.role, text: u.text, note: u.note ?? null })),
  });
  return { system, user };
}

/** Parse and validate the model's output; returns one directive (or null) per utterance. */
export function parseEmotionOutput(text: string, utterances: Utterance[]): (Omit<VoiceDirective, 'text'> | null)[] {
  const out: (Omit<VoiceDirective, 'text'> | null)[] = utterances.map(() => null);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return out;
  }
  const items = (raw as { items?: unknown })?.items;
  if (!Array.isArray(items)) return out;
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const i = (it as { index?: unknown }).index;
    if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= utterances.length || out[i]) continue;
    const u = utterances[i]!;
    const v = validateDirective({ ...(it as object), text: u.text }, u.text);
    if (v.ok) out[i] = { emotion: v.directive.emotion, intensity: v.directive.intensity, pace: v.directive.pace, warmth: v.directive.warmth };
  }
  return out;
}

export interface EmotionAnalysis {
  directives: VoiceDirective[];
  analyzer: 'llm' | 'contextual';
}

export class EmotionController {
  constructor(
    private readonly opts: { llm?: EmotionLlm | null; profile?: VoiceProfile; log?: (event: string, data: Record<string, unknown>) => void } = {},
  ) {}

  /** Raw per-sentence analysis (before smoothing). */
  async analyzeRaw(utterances: Utterance[], ctx: VoiceContext): Promise<EmotionAnalysis> {
    let fromModel: (Omit<VoiceDirective, 'text'> | null)[] = utterances.map(() => null);
    if (this.opts.llm) {
      const { system, user } = buildEmotionPrompt(utterances, ctx, this.opts.profile);
      try {
        const { text } = await this.opts.llm.complete({
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          schemaName: EMOTION_SCHEMA_NAME,
          schema: EMOTION_SCHEMA,
        });
        fromModel = parseEmotionOutput(text, utterances);
      } catch (e) {
        this.opts.log?.('emotion_llm_error', { message: e instanceof Error ? e.message : String(e) });
      }
    }
    const usedModel = fromModel.some((d) => d !== null);
    const directives = utterances.map((u, i) => ({ text: u.text, ...(fromModel[i] ?? analyzeContextually(u, ctx)) }));
    return { directives, analyzer: usedModel ? 'llm' : 'contextual' };
  }

  /** Analysis followed by transition smoothing — what should actually be spoken. */
  async analyze(utterances: Utterance[], ctx: VoiceContext): Promise<EmotionAnalysis> {
    const raw = await this.analyzeRaw(utterances, ctx);
    return { ...raw, directives: smoothSequence(raw.directives, ctx.previous ?? null) };
  }
}
