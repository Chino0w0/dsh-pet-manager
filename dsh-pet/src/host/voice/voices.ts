/**
 * 内置系统语音实现的音色清单：provider 内的 id、展示元数据与默认值。
 *
 * 第三方各自的清单随注册一起提交，对外的限定 id 由注册表统一拼，本文件不参与。
 * @module dsh-pet/src/host/voice/voices
 */

/** 一个可选音色；`id` 为系统语音文化/默认标识，其余字段只用于展示。 */
export interface VoiceInfo {
  readonly id: string;
  readonly name: string;
  readonly tag: string;
  readonly default: boolean;
}

/** 内置本地系统语音音色清单；标记 `default` 的那个是缺省值。 */
export const VOICES: readonly VoiceInfo[] = [
  { id: 'default', name: '系统默认', tag: '本地离线 · 自动跟随系统语言', default: true },
  { id: 'zh-CN', name: '中文语音', tag: '本地离线 · 优先匹配中文音色', default: false },
  { id: 'en-US', name: '英文语音', tag: '本地离线 · 优先匹配英文音色', default: false },
];

/** 默认音色 id；内置实现用它做 ensure 的探针，必须与 {@link VOICES} 里 `default` 标记的那个一致。 */
export const DEFAULT_VOICE = 'default';
