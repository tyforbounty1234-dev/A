/**
 * Learner signals the Emotion Controller uses, derived from the review log on
 * the device. Only aggregates leave the device (no answers, no word ids).
 */
import type { ReviewRecord } from '../types';
import type { LearnerSignals } from './contract';

export const RECENT_WINDOW = 30;

export function learnerSignals(reviews: readonly ReviewRecord[]): LearnerSignals {
  if (reviews.length === 0) return {};
  const recent = [...reviews].sort((a, b) => (a.reviewedAt < b.reviewedAt ? 1 : a.reviewedAt > b.reviewedAt ? -1 : 0)).slice(0, RECENT_WINDOW);
  const correct = recent.filter((r) => r.isCorrect).length;
  let consecutiveMistakes = 0;
  for (const r of recent) {
    if (r.isCorrect) break;
    consecutiveMistakes++;
  }
  return { recentAccuracy: Math.round((correct / recent.length) * 100) / 100, consecutiveMistakes };
}
