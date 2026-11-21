/**
 * 内置系统语音实现的契约测试（src/host/voice/builtin-system.ts）。
 *
 * 校验声明契约、注册与幂等性、以及语速映射边界——不直接启动系统音频进程。
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { SYSTEM_VOICE_PROVIDER, SYSTEM_VOICE_PROVIDER_ID, ensureSystemVoiceProvider } from './builtin-system.ts';
import { listCatalog, resetVoiceProviders, resolveVoice } from './registry.ts';
import { toSapiRate, toWordsPerMinute } from './system-tts.ts';
import { validateVoiceProvider } from './types.ts';
import { DEFAULT_VOICE, VOICES } from './voices.ts';

afterEach(() => {
  resetVoiceProviders();
});

test('声明：通过注册校验，格式为 wav，超时 20 秒', () => {
  assert.doesNotThrow(() => validateVoiceProvider(SYSTEM_VOICE_PROVIDER));
  assert.equal(SYSTEM_VOICE_PROVIDER.format, 'wav');
  assert.equal(SYSTEM_VOICE_PROVIDER.timeoutMs, 20_000);
});

test('音色：与 voices.ts 的白名单同源，id 不含 provider 前缀', () => {
  assert.deepEqual(
    SYSTEM_VOICE_PROVIDER.voices.map((voice) => voice.id),
    VOICES.map((voice) => voice.id),
  );
  for (const voice of SYSTEM_VOICE_PROVIDER.voices) {
    assert.equal(voice.id.includes('/'), false, `音色 id 不能自带前缀: ${voice.id}`);
  }
});

test('注册：ensureSystemVoiceProvider 之后默认音色可解析，目录里出现 system 分组', () => {
  ensureSystemVoiceProvider();
  const resolved = resolveVoice(`${SYSTEM_VOICE_PROVIDER_ID}/${DEFAULT_VOICE}`);
  assert.equal(resolved?.provider.id, SYSTEM_VOICE_PROVIDER_ID);
  assert.equal(resolved?.voice.id, DEFAULT_VOICE);
  const group = listCatalog().providers.find((item) => item.id === SYSTEM_VOICE_PROVIDER_ID);
  assert.equal(group?.name, 'System');
  assert.equal(group?.voices.length, VOICES.length);
});

test('幂等：重复调用不会重复登记，也不会抛错', () => {
  ensureSystemVoiceProvider();
  ensureSystemVoiceProvider();
  const groups = listCatalog().providers.filter((item) => item.id === SYSTEM_VOICE_PROVIDER_ID);
  assert.equal(groups.length, 1, '同一次装配里不该出现两份 system');
});

test('复位后可重新登记：测试隔离依赖这一点', () => {
  ensureSystemVoiceProvider();
  resetVoiceProviders();
  assert.equal(resolveVoice(`${SYSTEM_VOICE_PROVIDER_ID}/${DEFAULT_VOICE}`), undefined);
  ensureSystemVoiceProvider();
  assert.equal(resolveVoice(`${SYSTEM_VOICE_PROVIDER_ID}/${DEFAULT_VOICE}`)?.provider.id, SYSTEM_VOICE_PROVIDER_ID);
});

test('目录：每个音色的限定 id 都是 system/<音色>', () => {
  ensureSystemVoiceProvider();
  const group = listCatalog().providers.find((item) => item.id === SYSTEM_VOICE_PROVIDER_ID);
  for (const voice of group?.voices ?? []) {
    assert.ok(voice.id.startsWith(`${SYSTEM_VOICE_PROVIDER_ID}/`), `限定 id 缺前缀: ${voice.id}`);
  }
});

test('语速映射：边界夹取正确', () => {
  assert.equal(toSapiRate(0), 0);
  assert.equal(toSapiRate(-50), -5);
  assert.equal(toSapiRate(100), 10);
  assert.equal(toSapiRate(999), 10);
  assert.equal(toSapiRate(-999), -10);
  assert.equal(toWordsPerMinute(0), 175);
  assert.equal(toWordsPerMinute(-50), 88);
  assert.equal(toWordsPerMinute(100), 350);
});
