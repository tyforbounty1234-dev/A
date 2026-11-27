/**
 * Contract of the voice output layer, shared by the app and the `voice` Edge
 * Function. The voice layer never changes what the AI tutor says: it only
 * decides how an already generated English sentence is spoken.
 */

export const EMOTIONS = ['neutral', 'happy', 'excited', 'curious', 'empathetic', 'serious', 'encouraging', 'sad'] as const;
export type Emotion = (typeof EMOTIONS)[number];

export const PACES = ['slow', 'natural', 'brisk'] as const;
export type Pace = (typeof PACES)[number];

/** What the Emotion Controller produces for one sentence; validated before any TTS call. */
export interface VoiceDirective {
  text: string;
  emotion: Emotion;
  /** 0.0–1.0 */
  intensity: number;
  pace: Pace;
  /** 0.0–1.0 */
  warmth: number;
}

/** Where the sentence sits in the conversation. */
export const UTTERANCE_ROLES = ['example', 'paraphrase', 'exercise', 'feedback', 'reply'] as const;
export type UtteranceRole = (typeof UTTERANCE_ROLES)[number];

export interface Utterance {
  /** English text to speak, exactly as the AI produced it. */
  text: string;
  role: UtteranceRole;
  /** Optional explanation shown next to the sentence (any language); context only, never spoken. */
  note?: string;
}

export interface LearnerSignals {
  /** Share of correct answers in the recent reviews, 0..1. */
  recentAccuracy?: number;
  /** Result of the answer this sentence responds to, if any. */
  lastAnswerCorrect?: boolean | null;
  /** Wrong answers in a row, most recent first. */
  consecutiveMistakes?: number;
}

export interface VoiceContext {
  /** What produced the text, e.g. a tutor kind ("examples", "exercises", …) or "chat". */
  source: string;
  learner?: LearnerSignals;
  /** The surrounding conversation (e.g. the tutor's explanation). Context only, never spoken. */
  surroundingText?: string;
  /** How the previous spoken sentence sounded, for smooth transitions between turns. */
  previous?: { emotion: Emotion; intensity: number; warmth: number; pace: Pace } | null;
}

export interface VoiceRequest {
  utterances: Utterance[];
  context: VoiceContext;
}

export interface VoicePlanItem {
  directive: VoiceDirective;
  /** Signed, short-lived ticket for GET /voice/audio?t=… (streams the audio). */
  ticket: string;
  /** True when this exact audio was generated before and will be served from the cache. */
  cached: boolean;
}

export interface VoicePlanResponse {
  items: VoicePlanItem[];
  /** "llm" when the conversation was analysed by the model, "contextual" for the built-in analyser. */
  analyzer: 'llm' | 'contextual';
  /** Must be shown to the listener. */
  disclosure: string;
}

export const AI_VOICE_DISCLOSURE = 'This voice is AI-generated.';

export type VoiceErrorCode = 'unauthorized' | 'bad_request' | 'quota_exceeded' | 'tts_unavailable' | 'not_configured' | 'invalid_ticket' | 'network' | 'server_error';

export const VOICE_ERROR_STATUS: Record<VoiceErrorCode, number> = {
  unauthorized: 401,
  bad_request: 400,
  quota_exceeded: 429,
  tts_unavailable: 503,
  not_configured: 501,
  invalid_ticket: 403,
  network: 503,
  server_error: 500,
};

export const MAX_UTTERANCES = 8;
export const MAX_UTTERANCE_CHARS = 400;
export const MAX_NOTE_CHARS = 300;
export const MAX_SURROUNDING_CHARS = 1200;

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const isUnit = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1;
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Spoken text must be English prose: Latin script, no markup that a TTS engine would read out. */
export function isSpeakableEnglish(text: string): boolean {
  if (text.length === 0 || text.length > MAX_UTTERANCE_CHARS) return false;
  if (!/[A-Za-z]/.test(text)) return false;
  if (/[<>{}[\]\\]/.test(text)) return false; // markup / audio-tag injection
  // Mostly Latin letters, digits, punctuation and spaces. "____" blanks are allowed.
  const latin = text.match(/[A-Za-z0-9\s.,;:!?'"’‘“”()\-–—_%$&/]/g)?.length ?? 0;
  return latin / text.length >= 0.95;
}

function parseLearner(raw: unknown): LearnerSignals | undefined {
  if (!isObj(raw)) return undefined;
  const out: LearnerSignals = {};
  if (isUnit(raw.recentAccuracy)) out.recentAccuracy = raw.recentAccuracy;
  if (typeof raw.lastAnswerCorrect === 'boolean' || raw.lastAnswerCorrect === null) out.lastAnswerCorrect = raw.lastAnswerCorrect;
  if (typeof raw.consecutiveMistakes === 'number' && Number.isInteger(raw.consecutiveMistakes) && raw.consecutiveMistakes >= 0) {
    out.consecutiveMistakes = Math.min(raw.consecutiveMistakes, 20);
  }
  return out;
}

function parsePrevious(raw: unknown): VoiceContext['previous'] {
  if (!isObj(raw)) return null;
  if (!EMOTIONS.includes(raw.emotion as Emotion) || !isUnit(raw.intensity) || !isUnit(raw.warmth) || !PACES.includes(raw.pace as Pace)) return null;
  return { emotion: raw.emotion as Emotion, intensity: raw.intensity, warmth: raw.warmth, pace: raw.pace as Pace };
}

/** Validate an untrusted request body. */
export function parseVoiceRequest(raw: unknown): { ok: true; request: VoiceRequest } | { ok: false; reason: string } {
  if (!isObj(raw)) return { ok: false, reason: 'body must be an object' };
  const us = raw.utterances;
  if (!Array.isArray(us) || us.length < 1 || us.length > MAX_UTTERANCES) return { ok: false, reason: `utterances must have 1–${MAX_UTTERANCES} items` };
  const utterances: Utterance[] = [];
  for (const u of us) {
    if (!isObj(u) || typeof u.text !== 'string') return { ok: false, reason: 'each utterance needs text' };
    const text = clean(u.text);
    if (!isSpeakableEnglish(text)) return { ok: false, reason: `text must be English, 1–${MAX_UTTERANCE_CHARS} characters, without markup` };
    if (!UTTERANCE_ROLES.includes(u.role as UtteranceRole)) return { ok: false, reason: 'unknown utterance role' };
    const note = typeof u.note === 'string' ? clean(u.note).slice(0, MAX_NOTE_CHARS) : undefined;
    utterances.push({ text, role: u.role as UtteranceRole, ...(note ? { note } : {}) });
  }
  const c = isObj(raw.context) ? raw.context : {};
  const source = typeof c.source === 'string' && /^[a-z_]{1,24}$/.test(c.source) ? c.source : 'chat';
  const surroundingText = typeof c.surroundingText === 'string' ? clean(c.surroundingText).slice(0, MAX_SURROUNDING_CHARS) : undefined;
  const learner = parseLearner(c.learner);
  const context: VoiceContext = { source, previous: parsePrevious(c.previous) };
  if (learner) context.learner = learner;
  if (surroundingText) context.surroundingText = surroundingText;
  return { ok: true, request: { utterances, context } };
}

/** Validate a structured directive (from the model or the analyser) before it may reach a TTS provider. */
export function validateDirective(raw: unknown, expectedText?: string): { ok: true; directive: VoiceDirective } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ['directive must be an object'] };
  if (typeof raw.text !== 'string' || !isSpeakableEnglish(raw.text)) errors.push('text must be speakable English');
  else if (expectedText !== undefined && raw.text !== expectedText) errors.push('text must not be changed');
  if (!EMOTIONS.includes(raw.emotion as Emotion)) errors.push(`emotion must be one of ${EMOTIONS.join(', ')}`);
  if (!isUnit(raw.intensity)) errors.push('intensity must be a number from 0.0 to 1.0');
  if (!PACES.includes(raw.pace as Pace)) errors.push(`pace must be one of ${PACES.join(', ')}`);
  if (!isUnit(raw.warmth)) errors.push('warmth must be a number from 0.0 to 1.0');
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    directive: { text: raw.text as string, emotion: raw.emotion as Emotion, intensity: raw.intensity as number, pace: raw.pace as Pace, warmth: raw.warmth as number },
  };
}
