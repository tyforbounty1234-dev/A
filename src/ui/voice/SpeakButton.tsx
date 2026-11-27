/**
 * Listen controls for sentences the AI tutor produced. Every place that plays
 * audio shows that the voice is AI-generated.
 */
import Ionicons from '@expo/vector-icons/Ionicons';
import type { ComponentProps } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import type { Emotion, Utterance, VoiceContext } from '../../domain/voice/contract';
import { useVoice, VOICE_ERROR_MESSAGES } from '../../state/VoiceProvider';
import { Row, T } from '../components';
import { radius, space, usePalette } from '../theme';

type IconName = ComponentProps<typeof Ionicons>['name'];

const EMOTION_LABELS: Record<Emotion, string> = {
  neutral: '落ち着いた声',
  happy: '明るい声',
  excited: '弾んだ声',
  curious: '問いかける声',
  empathetic: '寄り添う声',
  serious: '真剣な声',
  encouraging: '励ます声',
  sad: 'しんみりした声',
};

export const AI_VOICE_LABEL_JA = 'AI生成の音声';

function IconButton({ icon, label, onPress, color }: { icon: IconName; label: string; onPress: () => void; color: string }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} hitSlop={8} onPress={onPress} style={({ pressed }) => [styles.icon, { opacity: pressed ? 0.6 : 1 }]}>
      <Ionicons name={icon} size={20} color={color} />
    </Pressable>
  );
}

/**
 * Plays `utterances` (English text exactly as the AI wrote it). `id` must be
 * unique on screen; the button turns into pause / resume for its own queue.
 */
export function SpeakButton({
  id,
  utterances,
  context,
  label,
}: {
  id: string;
  utterances: Utterance[];
  context: Omit<VoiceContext, 'learner' | 'previous'> & { learner?: VoiceContext['learner'] };
  label?: string;
}) {
  const c = usePalette();
  const { system, state, learner } = useVoice();
  if (!system.available || utterances.length === 0) return null;
  const mine = state.queueId === id;
  const preparing = state.preparing === id;
  const active = mine && (state.status === 'playing' || state.status === 'loading');
  const paused = mine && state.status === 'paused';

  const onPress = () => {
    if (active) return system.pause();
    if (paused) return system.resume();
    void system.speak(id, utterances, { ...context, learner: { ...learner, ...context.learner } });
  };
  const a11y = active ? '一時停止' : paused ? '再開' : `${label ?? '英文'}を聞く（AI生成の音声）`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={{ busy: preparing }}
      hitSlop={8}
      onPress={onPress}
      style={({ pressed }) => [styles.speak, { borderColor: c.line, opacity: pressed ? 0.7 : 1 }]}
    >
      {preparing || (mine && state.status === 'loading') ? (
        <ActivityIndicator size="small" color={c.accent} />
      ) : (
        <Ionicons name={active ? 'pause' : paused ? 'play' : 'volume-medium-outline'} size={18} color={c.accent} />
      )}
      {label ? (
        <T variant="small" color={c.accent} style={{ fontWeight: '600' }}>
          {label}
        </T>
      ) : null}
    </Pressable>
  );
}

/** Shows what is playing, playback controls, errors and the AI-voice disclosure. */
export function VoiceStatusBar() {
  const c = usePalette();
  const { system, state } = useVoice();
  if (!system.available) return null;
  if (state.errorCode) {
    return (
      <View style={[styles.bar, { backgroundColor: c.badSoft }]}>
        <T variant="small" color={c.bad} style={{ flex: 1 }}>
          {VOICE_ERROR_MESSAGES[state.errorCode]}
        </T>
      </View>
    );
  }
  if (state.status === 'idle' && !state.preparing) return null;
  return (
    <View style={[styles.bar, { backgroundColor: c.accentSoft }]} accessibilityLiveRegion="polite">
      <Ionicons name="sparkles-outline" size={16} color={c.accent} />
      <View style={{ flex: 1 }}>
        <T variant="small" color={c.accent} style={{ fontWeight: '600' }}>
          {AI_VOICE_LABEL_JA}
        </T>
        <T variant="small" color={c.muted}>
          {state.preparing
            ? '話し方を準備しています…'
            : `${state.directive ? EMOTION_LABELS[state.directive.emotion] : ''}${state.total > 1 ? `　${state.index + 1}/${state.total}` : ''}`}
        </T>
      </View>
      <Row gap={space.xs}>
        {state.status === 'playing' || state.status === 'loading' ? (
          <IconButton icon="pause" label="一時停止" onPress={() => system.pause()} color={c.accent} />
        ) : state.status === 'paused' ? (
          <IconButton icon="play" label="再開" onPress={() => system.resume()} color={c.accent} />
        ) : null}
        <IconButton icon="refresh" label="最初から" onPress={() => system.replay()} color={c.accent} />
        <IconButton icon="stop" label="停止" onPress={() => system.stop()} color={c.accent} />
      </Row>
    </View>
  );
}

const styles = StyleSheet.create({
  speak: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderRadius: radius.sm,
    paddingVertical: 4,
    paddingHorizontal: space.sm,
    minHeight: 32,
  },
  icon: { padding: 4 },
  bar: { flexDirection: 'row', alignItems: 'center', gap: space.sm, borderRadius: radius.sm, padding: space.md },
});
