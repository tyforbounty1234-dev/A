/**
 * Supabase-backed cache and quota for the voice function. Uses the service
 * client; none of these tables or the bucket are reachable from the app.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { StoredAnalysis, VoiceCache, VoiceQuota } from '../_shared/lexicore/domain/voice/voiceCore.ts';

export const AUDIO_BUCKET = 'voice-audio';
const path = (key: string) => `${key.slice(0, 2)}/${key}.mp3`;

export class SupabaseVoiceStore implements VoiceCache, VoiceQuota {
  constructor(private readonly service: SupabaseClient) {}

  async findAnalysis(key: string): Promise<StoredAnalysis | null> {
    const { data, error } = await this.service.from('voice_analyses').select('analysis').eq('cache_key', key).maybeSingle();
    if (error) throw new Error(error.message);
    return (data?.analysis as StoredAnalysis | undefined) ?? null;
  }

  async saveAnalysis(key: string, analysis: StoredAnalysis): Promise<void> {
    const { error } = await this.service.from('voice_analyses').upsert({ cache_key: key, analysis }, { onConflict: 'cache_key' });
    if (error) throw new Error(error.message);
  }

  async hasAudio(key: string): Promise<boolean> {
    const { data, error } = await this.service.storage.from(AUDIO_BUCKET).exists(path(key));
    if (error) return false;
    return data === true;
  }

  async getAudio(key: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string } | null> {
    const { data, error } = await this.service.storage.from(AUDIO_BUCKET).download(path(key));
    if (error || !data) return null;
    return { bytes: new Uint8Array(await data.arrayBuffer()), contentType: data.type || 'audio/mpeg' };
  }

  async putAudio(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const { error } = await this.service.storage.from(AUDIO_BUCKET).upload(path(key), bytes, { contentType, upsert: true });
    if (error) throw new Error(error.message);
  }

  async reserve(userId: string, chars: number, dailyLimit: number): Promise<boolean> {
    const { data, error } = await this.service.rpc('reserve_voice_chars', { p_user: userId, p_chars: chars, p_daily_limit: dailyLimit });
    if (error) throw new Error(error.message);
    return data === true;
  }
}
