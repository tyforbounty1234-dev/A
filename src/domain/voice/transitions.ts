/**
 * Natural emotional transitions (Phase 3). Takes the analyser's directives for
 * a sequence of sentences and keeps the delivery believable:
 *
 *  - no exaggeration: per-emotion intensity ceilings;
 *  - no whiplash: large jumps between distant emotions are softened, the same
 *    emotion drifts in small steps, warmth and pace change gradually.
 *
 * Deterministic: the same input always gives the same output, so audio caches
 * keyed by the final directive keep working.
 */
import type { Emotion, Pace, VoiceContext, VoiceDirective } from './contract';

/** Emotion positions on valence (−1..1) and arousal (−1..1). */
export const EMOTION_SPACE: Record<Emotion, { valence: number; arousal: number }> = {
  neutral: { valence: 0, arousal: 0 },
  happy: { valence: 0.7, arousal: 0.4 },
  excited: { valence: 0.8, arousal: 0.85 },
  curious: { valence: 0.3, arousal: 0.45 },
  empathetic: { valence: 0.3, arousal: -0.25 },
  serious: { valence: -0.1, arousal: 0.1 },
  encouraging: { valence: 0.6, arousal: 0.3 },
  sad: { valence: -0.6, arousal: -0.45 },
};

/** Highest intensity allowed per emotion ("do not exaggerate"). */
export const MAX_INTENSITY: Record<Emotion, number> = {
  neutral: 1,
  happy: 0.75,
  excited: 0.65,
  curious: 0.7,
  empathetic: 0.75,
  serious: 0.7,
  encouraging: 0.8,
  sad: 0.55,
};

export const MAX_SAME_EMOTION_STEP = 0.25;
export const MAX_WARMTH_STEP = 0.2;
/** Emotional distance above which the new emotion starts softer. */
export const FAR_JUMP = 0.9;
export const FAR_JUMP_DAMPING = 0.6;

const round = (x: number) => Math.round(x * 100) / 100;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export function emotionDistance(a: Emotion, b: Emotion): number {
  const p = EMOTION_SPACE[a];
  const q = EMOTION_SPACE[b];
  return Math.hypot(p.valence - q.valence, p.arousal - q.arousal);
}

type State = NonNullable<VoiceContext['previous']>;

function step(prev: State | null, next: VoiceDirective): VoiceDirective {
  let intensity = Math.min(next.intensity, MAX_INTENSITY[next.emotion]);
  let warmth = next.warmth;
  let pace: Pace = next.pace;
  if (prev) {
    if (prev.emotion === next.emotion) {
      intensity = clamp(intensity, prev.intensity - MAX_SAME_EMOTION_STEP, prev.intensity + MAX_SAME_EMOTION_STEP);
    } else {
      // A strongly felt emotion does not flip straight into a distant one.
      if (prev.intensity >= 0.3 && emotionDistance(prev.emotion, next.emotion) > FAR_JUMP) intensity *= FAR_JUMP_DAMPING;
    }
    warmth = clamp(warmth, prev.warmth - MAX_WARMTH_STEP, prev.warmth + MAX_WARMTH_STEP);
    if ((prev.pace === 'slow' && pace === 'brisk') || (prev.pace === 'brisk' && pace === 'slow')) pace = 'natural';
  }
  return { ...next, intensity: round(clamp(intensity, 0, 1)), warmth: round(clamp(warmth, 0, 1)), pace };
}

/** Smooth a sequence, starting from how the previous turn ended. */
export function smoothSequence(directives: VoiceDirective[], previous: VoiceContext['previous'] = null): VoiceDirective[] {
  const out: VoiceDirective[] = [];
  let prev: State | null = previous ?? null;
  for (const d of directives) {
    const s = step(prev, d);
    out.push(s);
    prev = { emotion: s.emotion, intensity: s.intensity, warmth: s.warmth, pace: s.pace };
  }
  return out;
}
