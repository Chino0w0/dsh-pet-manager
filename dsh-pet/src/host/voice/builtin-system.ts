/**
 * 内置系统语音实现：把 system-tts.ts 接到注册表的 `VoiceProvider` 契约上（纯 MIT、零外部依赖）。
 *
 * 与第三方走同一条注册路径，注册表里没有它的分支；装配层调一次 {@link ensureSystemVoiceProvider} 即可。
 * 只声明能力，不读配置、不落盘：落盘与排队在 speak.ts。
 * @module dsh-pet/src/host/voice/builtin-system
 */
import { registerVoiceProvider, resolveVoice } from './registry.ts';
import { synthesize } from './system-tts.ts';
import { limitedVoiceId, type VoiceProvider } from './types.ts';
import { DEFAULT_VOICE, VOICES } from './voices.ts';

/** 内置实现的 id；配置里的音色写作 `system/<音色>`。 */
export const SYSTEM_VOICE_PROVIDER_ID = 'system';

/** 内置系统语音的单次合成上限（ms）。 */
const SYSTEM_TTS_TIMEOUT_MS = 20_000;

/** 内置实现：调用系统自带离线语音（WAV 输出），无需外部 GPL 依赖。 */
export const SYSTEM_VOICE_PROVIDER: VoiceProvider = {
  id: SYSTEM_VOICE_PROVIDER_ID,
  name: 'System',
  voices: VOICES.map((voice) => ({ id: voice.id, name: voice.name, tag: voice.tag })),
  format: 'wav',
  timeoutMs: SYSTEM_TTS_TIMEOUT_MS,
  synthesize,
};

/**
 * 确保内置系统语音实现在注册表里；重复调用无副作用（多次装配、热重载都会经过这里）。
 *
 * 已经注册过时直接返回，不去覆盖同 id 的另一份。
 */
export function ensureSystemVoiceProvider(): void {
  if (resolveVoice(limitedVoiceId(SYSTEM_VOICE_PROVIDER_ID, DEFAULT_VOICE))) return;
  registerVoiceProvider(SYSTEM_VOICE_PROVIDER);
}
