/**
 * expo-audio implementation of AudioBackend. Remote URLs are streamed by the
 * platform player (AVPlayer / ExoPlayer / HTMLAudioElement) as they download.
 */
import { createAudioPlayer, setAudioModeAsync, type AudioStatus } from 'expo-audio';
import type { AudioBackend, AudioHandle, PlayerStatus } from './AudioStreamer';

let modeSet = false;

export function createExpoAudioBackend(): AudioBackend {
  return {
    load(url: string): AudioHandle {
      if (!modeSet) {
        modeSet = true;
        // Tutor speech should be heard even with the iPhone ring/silent switch on.
        void setAudioModeAsync({ playsInSilentMode: true }).catch(() => {});
      }
      const player = createAudioPlayer({ uri: url });
      return {
        play: () => player.play(),
        pause: () => player.pause(),
        seekTo: (s) => player.seekTo(s),
        release: () => {
          try {
            player.remove();
          } catch {
            // already released
          }
        },
        onStatus(listener) {
          const sub = player.addListener('playbackStatusUpdate', (s: AudioStatus) => {
            const failed = /fail|error/i.test(s.playbackState ?? '');
            const status: PlayerStatus = {
              isLoaded: s.isLoaded,
              playing: s.playing,
              isBuffering: s.isBuffering,
              didJustFinish: s.didJustFinish,
              ...(failed ? { error: `playback ${s.playbackState}` } : {}),
            };
            listener(status);
          });
          return () => sub.remove();
        },
      };
    },
  };
}
