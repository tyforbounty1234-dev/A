/**
 * Voice identity. One speaker for every emotion: emotions only nudge delivery
 * within narrow bounds, and the parameters that carry identity (voice id,
 * similarity) never change.
 */
import type { Emotion, Pace, VoiceDirective } from './contract';

export interface VoiceProfile {
  name: string;
  language: 'en-US';
  accent: 'General American';
  texture: string;
  pitch: 'medium';
  articulation: string;
  personality: string;
  defaultEmotion: Emotion;
  /** Resting delivery (provider-neutral, 0..1 except speed). */
  base: { stability: number; similarity: number; style: number; speed: number };
  /** Hard bounds that keep every emotional state recognisably the same speaker. */
  bounds: { minStability: number; maxStability: number; maxStyle: number; minSpeed: number; maxSpeed: number };
}

export const DEFAULT_VOICE_PROFILE: VoiceProfile = {
  name: 'lexicore-tutor-en',
  language: 'en-US',
  accent: 'General American',
  texture: 'clear and warm',
  pitch: 'medium',
  articulation: 'natural',
  personality: 'friendly and intelligent',
  defaultEmotion: 'neutral',
  base: { stability: 0.55, similarity: 0.85, style: 0.12, speed: 1.0 },
  bounds: { minStability: 0.38, maxStability: 0.75, maxStyle: 0.4, minSpeed: 0.9, maxSpeed: 1.08 },
};

/** Provider-neutral delivery instructions for one sentence. */
export interface DeliveryPlan {
  stability: number;
  similarity: number;
  style: number;
  speed: number;
  /**
   * Short performance cue for providers that understand inline delivery
   * directions (e.g. "warmly"); null when the sentence should sound neutral.
   */
  cue: string | null;
}

/**
 * How each emotion shifts delivery at intensity 1.0. Expressive emotions lower
 * stability a little and raise style; calm ones do the opposite. All shifts are
 * small on purpose.
 */
const SHIFT: Record<Emotion, { stability: number; style: number; speed: number; cue: string | null }> = {
  neutral: { stability: 0, style: 0, speed: 0, cue: null },
  happy: { stability: -0.1, style: 0.18, speed: 0.03, cue: 'cheerfully' },
  excited: { stability: -0.16, style: 0.26, speed: 0.06, cue: 'excited' },
  curious: { stability: -0.08, style: 0.14, speed: 0.0, cue: 'curious' },
  empathetic: { stability: 0.06, style: 0.1, speed: -0.05, cue: 'warmly' },
  serious: { stability: 0.14, style: 0.04, speed: -0.04, cue: 'seriously' },
  encouraging: { stability: -0.05, style: 0.16, speed: 0.01, cue: 'encouragingly' },
  sad: { stability: 0.1, style: 0.1, speed: -0.07, cue: 'softly' },
};

const PACE_SPEED: Record<Pace, number> = { slow: -0.07, natural: 0, brisk: 0.05 };

/** Below this intensity no inline cue is added, so mild emotions stay subtle. */
export const CUE_MIN_INTENSITY = 0.4;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const round = (x: number) => Math.round(x * 100) / 100;

export function planDelivery(d: VoiceDirective, profile: VoiceProfile = DEFAULT_VOICE_PROFILE): DeliveryPlan {
  const s = SHIFT[d.emotion];
  const k = d.intensity;
  const { base, bounds } = profile;
  // Warmth adds a little expressiveness and slows slightly; centred on 0.5.
  const warm = d.warmth - 0.5;
  return {
    stability: round(clamp(base.stability + s.stability * k - warm * 0.04, bounds.minStability, bounds.maxStability)),
    similarity: base.similarity,
    style: round(clamp(base.style + s.style * k + warm * 0.06, 0, bounds.maxStyle)),
    speed: round(clamp(base.speed + s.speed * k + PACE_SPEED[d.pace] - warm * 0.02, bounds.minSpeed, bounds.maxSpeed)),
    cue: s.cue && k >= CUE_MIN_INTENSITY ? s.cue : null,
  };
}
