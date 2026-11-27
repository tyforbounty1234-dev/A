import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { LearnerSignals } from '../domain/voice/contract';
import { learnerSignals } from '../domain/voice/learnerSignals';
import { getSupabase, supabaseUrl } from '../data/remote/supabaseClient';
import { SupabaseVoiceApi } from '../data/remote/voiceApi';
import { AudioStreamer } from '../services/AudioStreamer';
import { createExpoAudioBackend } from '../services/expoAudioBackend';
import { VoiceSystem, type VoiceState } from '../services/VoiceSystem';
import { useAuth } from './AuthProvider';
import { useLearning } from './LearningProvider';

const Ctx = createContext<VoiceSystem | null>(null);

export function VoiceProvider({ children }: { children: ReactNode }) {
  const { userId } = useAuth();
  const [system] = useState(() => {
    const db = getSupabase();
    return new VoiceSystem({
      api: db && supabaseUrl ? new SupabaseVoiceApi(db, supabaseUrl) : null,
      streamer: new AudioStreamer(createExpoAudioBackend()),
    });
  });
  // Stop speaking when the user changes (sign-out / sign-in) or the app unmounts.
  useEffect(() => () => system.stop(), [system, userId]);
  return <Ctx.Provider value={system}>{children}</Ctx.Provider>;
}

export function useVoiceSystem(): VoiceSystem {
  const s = useContext(Ctx);
  if (!s) throw new Error('useVoiceSystem must be used inside VoiceProvider');
  return s;
}

export function useVoice(): { system: VoiceSystem; state: VoiceState; learner: LearnerSignals } {
  const system = useVoiceSystem();
  const state = useSyncExternalStore(
    (fn) => system.subscribe(fn),
    () => system.getState(),
    () => system.getState(),
  );
  const snap = useLearning();
  const learner = useMemo(() => learnerSignals(snap.reviews), [snap.reviews]);
  return { system, state, learner };
}

export const VOICE_ERROR_MESSAGES: Record<NonNullable<VoiceState['errorCode']>, string> = {
  unauthorized: 'ログインし直すと音声を使えます。',
  bad_request: 'この文は読み上げられませんでした。',
  quota_exceeded: '今日の音声の利用上限に達しました。',
  tts_unavailable: '音声サービスが一時的に使えません。少し待ってからお試しください。',
  not_configured: '音声はまだサーバーに設定されていません。',
  invalid_ticket: '音声の有効期限が切れました。もう一度再生してください。',
  network: 'インターネットに接続できません。',
  server_error: '音声の準備中にエラーが発生しました。',
};
