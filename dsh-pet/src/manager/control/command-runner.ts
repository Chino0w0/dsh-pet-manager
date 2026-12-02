/**
 * 系统控制命令执行器与备份文件读写基础能力。
 *
 * 统一封装无 shell 注入的子进程执行（execFile / spawn，强制 shell: false）、
 * 权限不足错误识别与原子 JSON 备份读写，供控制子模块复用。
 * @module dsh-pet/src/manager/control/command-runner
 */
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CommandExecOptions, CommandExecResult, CommandExecutor } from './types.ts';

/** 默认子进程超时（毫秒）：常规注册表与进程查询在数秒内完成。 */
export const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;

/** 子进程标准输出最大缓冲（字节）：支持上千进程 JSON 输出不截断。 */
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/** PowerShell 非交互安全基础参数（跳过用户 Profile 提升速度与确定性）。 */
export const POWERSHELL_BASE_ARGS: readonly string[] = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

/** 常见权限不足错误关键词（覆盖英文/中文 Windows 与 POSIX 报错）。 */
const ACCESS_DENIED_PATTERNS: readonly RegExp[] = [
  /access\s+is\s+denied/i,
  /unauthorizedaccessexception/i,
  /securityexception/i,
  /requested\s+registry\s+access\s+is\s+not\s+allowed/i,
  /permission\s+denied/i,
  /operation\s+not\s+permitted/i,
  /elevation\s+required/i,
  /拒绝访问/,
  /权限不足/,
  /没有权限/,
  /需要提升/,
  /不允许所请求的注册表访问/,
  /\bEACCES\b/i,
  /\bEPERM\b/i,
];

/**
 * 推导控制模块默认的持久化配置目录（`$DSH_HOME/dsh-pet`）。
 *
 * @param env - 环境变量对象，默认取 `process.env`。
 * @returns 配置目录绝对路径。
 */
export function resolveDefaultControlConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.USERPROFILE || env.HOME || homedir();
  const dshHome = env.DSH_HOME || join(home, '.dsh');
  return join(dshHome, 'dsh-pet');
}

/**
 * 判断命令输出是否属于缺少管理员权限导致的拒绝访问。
 *
 * @param stderr - 标准错误输出。
 * @param stdout - 标准输出（部分 Windows 工具把错误写到 stdout）。
 * @returns 命中权限不足特征时返回 true。
 */
export function isAccessDeniedOutput(stderr: string, stdout = ''): boolean {
  const combined = `${stderr}\n${stdout}`;
  return ACCESS_DENIED_PATTERNS.some((pattern) => pattern.test(combined));
}

/**
 * 判断文件系统异常是否属于权限不足（EACCES / EPERM）。
 *
 * @param error - 捕获到的异常对象。
 * @returns 属于权限不足时返回 true。
 */
export function isAccessDeniedFsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'EACCES' || code === 'EPERM') return true;
  const message = error instanceof Error ? error.message : String(error);
  return isAccessDeniedOutput(message);
}

/**
 * 提取错误对象的可读消息。
 *
 * @param error - 任意异常值。
 * @returns 规范化后的错误文本。
 */
export function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** 脱离父进程拉起 GUI 工具（强制 shell: false 避免命令注入）。 */
function spawnDetachedCommand(
  command: string,
  args: readonly string[],
  options: CommandExecOptions,
): Promise<CommandExecResult> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      shell: false,
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    let settled = false;
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode: -1, stdout: '', stderr: error.message });
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({ exitCode: 0, stdout: '', stderr: '' });
    });
  });
}

/**
 * 默认安全命令执行器：底层使用 `execFile` / `spawn` 且强制 `shell: false`。
 *
 * 非零退出码统一归一化为 `{ exitCode, stdout, stderr }`，不向外抛出异常，
 * 便于调用方按退出码与错误文案生成结构化的 `ControlActionResult`。
 *
 * @param command - 可执行文件名或路径。
 * @param args - 独立参数数组。
 * @param options - 环境变量、超时、取消信号或脱离运行选项。
 * @returns 结构化命令执行结果。
 */
export const defaultCommandExecutor: CommandExecutor = (
  command: string,
  args: readonly string[],
  options: CommandExecOptions = {},
): Promise<CommandExecResult> => {
  if (options.detached === true) {
    return spawnDetachedCommand(command, args, options);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const env = options.env ? { ...process.env, ...options.env } : process.env;
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        signal: options.signal,
        env,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const rawCode = (error as { code?: unknown }).code;
        const exitCode = typeof rawCode === 'number' ? rawCode : -1;
        resolve({
          exitCode,
          stdout: stdout ?? '',
          stderr: stderr || error.message,
        });
      },
    );
  });
};

/**
 * 执行静态 PowerShell 脚本并通过环境变量传递动态参数。
 *
 * @param executor - 注入的命令执行器。
 * @param script - 编译期静态 PowerShell 脚本常量，禁止拼接用户输入。
 * @param env - 动态参数键值对。
 * @param timeoutMs - 可选超时上限（毫秒）。
 * @returns 命令执行结果。
 */
export function runPowerShellScript(
  executor: CommandExecutor,
  script: string,
  env?: Readonly<Record<string, string | undefined>>,
  timeoutMs?: number,
): Promise<CommandExecResult> {
  return executor('powershell.exe', [...POWERSHELL_BASE_ARGS, '-Command', script], { env, timeoutMs });
}

/**
 * 读取 JSON 文件；文件不存在（ENOENT）时返回 null，语法损坏时抛出错误。
 *
 * @param filePath - JSON 文件绝对路径。
 * @returns 解析后的未知值，文件不存在时为 null。
 * @throws {SyntaxError} JSON 文本损坏时。
 */
export async function readJsonFileIfExists(filePath: string): Promise<unknown | null> {
  try {
    const content = await readFile(filePath, 'utf8');
    return JSON.parse(content) as unknown;
  } catch (error) {
    if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/**
 * 原子写入 JSON 文件：先写同目录临时文件再 rename，避免写入中途崩溃留下半成品。
 *
 * @param filePath - 目标 JSON 文件路径。
 * @param payload - 可序列化数据。
 */
export async function writeJsonAtomically(filePath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    await writeFile(tempPath, serialized, 'utf8');
    await rename(tempPath, filePath);
  } catch (error) {
    // 清理遗留临时文件，不影响原始异常向外传播。
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
