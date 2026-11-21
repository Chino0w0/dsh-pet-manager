/**
 * 本地系统语音合成（纯 MIT、零外部 npm 依赖）：调用操作系统自带 TTS 输出 wav 字节。
 *
 * - Windows：PowerShell + .NET `System.Speech.Synthesis.SpeechSynthesizer`（离线 SAPI）
 * - macOS：`say` 命令输出线性 PCM WAV
 * - Linux：`espeak-ng`（或未安装时抛出 {@link VoiceSynthError}）
 *
 * 所有用户输入（文本、音色提示、语速）均经环境变量或参数数组传递，不拼接进命令行字符串，避免命令注入。
 * @module dsh-pet/src/host/voice/system-tts
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SynthInput } from './types.ts';

/** 单次系统 TTS 子进程的兜底超时（ms）。 */
const SYNTHESIS_TIMEOUT_MS = 18_000;

/** 合成失败：上层据此回 `generate-error`，不区分底层平台细节。 */
export class VoiceSynthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VoiceSynthError';
  }
}

/**
 * 把契约语速百分比（-50..100）映射为 Windows SAPI 语速档位（-10..10）。
 * @param rate - 语速偏移百分比，0 表示原速。
 * @returns 夹取在 -10..10 范围内的整数。
 */
export function toSapiRate(rate: number): number {
  if (!Number.isFinite(rate)) return 0;
  return Math.max(-10, Math.min(10, Math.round(rate / 10)));
}

/**
 * 把契约语速百分比（-50..100）映射为每分钟词数（macOS `say` / Linux `espeak-ng`）。
 * @param rate - 语速偏移百分比，0 对应基准 175 wpm。
 * @returns 夹取在 80..360 范围内的整数。
 */
export function toWordsPerMinute(rate: number): number {
  if (!Number.isFinite(rate)) return 175;
  return Math.max(80, Math.min(360, Math.round(175 * (1 + rate / 100))));
}

/** Windows SAPI 合成脚本：所有输入通过环境变量传入，绝不做字符串插值。 */
const WIN_SAPI_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  'try {',
  '  $s.Rate = [int]$env:DSH_PET_TTS_RATE',
  '  $v = $env:DSH_PET_TTS_VOICE',
  '  if ($v -and $v -ne "default") {',
  '    try {',
  '      $culture = [System.Globalization.CultureInfo]::GetCultureInfo($v)',
  '      $s.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::NotSet, [System.Speech.Synthesis.VoiceAge]::NotSet, 0, $culture)',
  '    } catch {}',
  '  }',
  '  $s.SetOutputToWaveFile($env:DSH_PET_TTS_OUT)',
  '  $s.Speak($env:DSH_PET_TTS_TEXT)',
  '} finally {',
  '  $s.Dispose()',
  '}',
].join('\n');

/** 运行子进程并支持 AbortSignal 与超时清理。 */
function runCommand(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number },
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new VoiceSynthError('语音合成已取消'));
      return;
    }

    const child = spawn(command, args, {
      env: options.env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });

    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 1024) stderr += chunk;
    });

    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };

    const onAbort = (): void => {
      child.kill();
      finish(new VoiceSynthError('语音合成已取消'));
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      child.kill();
      finish(new VoiceSynthError('本地系统语音合成超时'));
    }, options.timeoutMs);
    timer.unref?.();

    child.once('error', (err) => {
      finish(new VoiceSynthError(err.message));
    });
    child.once('close', (code) => {
      if (code === 0) finish();
      else finish(new VoiceSynthError(stderr.trim() || `系统语音进程异常退出 (${String(code)})`));
    });
  });
}

/**
 * 把一段文本通过操作系统原生 TTS 合成为 wav 字节。
 *
 * @param input - 文本、音色提示、语速与中止信号。
 * @returns wav 字节；落盘与缓存由调用方负责。
 * @throws {VoiceSynthError} 平台不支持、合成失败或超时时。
 */
export async function synthesize({ signal, text, voice, rate }: SynthInput): Promise<Uint8Array> {
  const outFile = join(tmpdir(), `dsh-pet-tts-${randomUUID()}.wav`);
  try {
    if (process.platform === 'win32') {
      await runCommand(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_SAPI_SCRIPT],
        {
          env: {
            ...process.env,
            DSH_PET_TTS_TEXT: text,
            DSH_PET_TTS_VOICE: voice,
            DSH_PET_TTS_RATE: String(toSapiRate(rate)),
            DSH_PET_TTS_OUT: outFile,
          },
          signal,
          timeoutMs: SYNTHESIS_TIMEOUT_MS,
        },
      );
    } else if (process.platform === 'darwin') {
      await runCommand(
        'say',
        ['-o', outFile, '--data-format=LEI16@22050', '-r', String(toWordsPerMinute(rate)), '--', text],
        {
          signal,
          timeoutMs: SYNTHESIS_TIMEOUT_MS,
        },
      );
    } else if (process.platform === 'linux') {
      const langArgs = voice === 'zh-CN' ? ['-v', 'cmn'] : voice === 'en-US' ? ['-v', 'en-us'] : [];
      await runCommand('espeak-ng', [...langArgs, '-s', String(toWordsPerMinute(rate)), '-w', outFile, '--', text], {
        signal,
        timeoutMs: SYNTHESIS_TIMEOUT_MS,
      });
    } else {
      throw new VoiceSynthError(`当前平台不支持内置系统语音: ${process.platform}`);
    }

    const bytes = new Uint8Array(await readFile(outFile));
    if (bytes.byteLength === 0) throw new VoiceSynthError('系统语音输出为空');
    return bytes;
  } catch (error) {
    if (error instanceof VoiceSynthError) throw error;
    throw new VoiceSynthError(error instanceof Error ? error.message : String(error));
  } finally {
    await rm(outFile, { force: true }).catch(() => undefined);
  }
}
