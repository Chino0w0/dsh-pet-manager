/**
 * 系统进程查询、安全终止与可执行文件定位。
 *
 * 所有系统命令均以参数数组或静态脚本 + 环境变量传递，禁止拼接 shell 字符串。
 * 强制拦截系统核心进程（PID <= 4、内置核心名单与外部注入名单）及当前自身进程，防止误杀导致系统崩溃。
 * @module dsh-pet/src/manager/control/processes
 */
import { stat } from 'node:fs/promises';
import { basename, posix as posixPath, win32 as win32Path } from 'node:path';
import {
  defaultCommandExecutor,
  formatErrorMessage,
  isAccessDeniedOutput,
  runPowerShellScript,
} from './command-runner.ts';
import type {
  CommandExecutor,
  ControlActionResult,
  ProcessItem,
  ProcessSortBy,
  ProtectedProcessPredicate,
} from './types.ts';

/** 视为内核核心进程的最高 PID（Windows System Idle=0、System=4）。 */
const KERNEL_MAX_PID = 4;

/** 内置受保护系统核心进程名（统一小写、不含 `.exe` 后缀）。 */
export const BUILTIN_PROTECTED_PROCESS_NAMES: ReadonlySet<string> = new Set([
  'system',
  'system idle process',
  'idle',
  'registry',
  'smss',
  'csrss',
  'wininit',
  'services',
  'lsass',
  'lsaiso',
  'winlogon',
  'dwm',
  'explorer',
  'svchost',
  'ntoskrnl',
  'memcompression',
  'secure system',
  'fontdrvhost',
  'sihost',
  'ctfmon',
  'audiodg',
  'taskhostw',
  'runtimebroker',
  'searchindexer',
  'msmpeng',
  'securityhealthservice',
  'systemd',
  'init',
  'launchd',
]);

/** 静态 PowerShell 脚本：枚举全部进程并输出 UTF-8 压缩 JSON 数组。 */
const PS_LIST_PROCESSES_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$list = Get-Process | ForEach-Object {',
  "  $exe = ''",
  '  try { if ($_.Path) { $exe = [string]$_.Path } } catch {}',
  '  $cpu = 0.0',
  '  try { if ($null -ne $_.CPU) { $cpu = [double]$_.CPU } } catch {}',
  '  [PSCustomObject]@{',
  '    pid = [int]$_.Id',
  '    name = [string]$_.ProcessName',
  '    memoryMb = [math]::Round(($_.WorkingSet64 / 1MB), 2)',
  '    cpuSeconds = [math]::Round($cpu, 2)',
  '    exePath = $exe',
  '    windowTitle = [string]$_.MainWindowTitle',
  '  }',
  '}',
  'ConvertTo-Json -InputObject @($list) -Compress',
].join('\n');

/** 静态 PowerShell 脚本：按环境变量 `DSH_TARGET_PID` 查询单条进程信息，用于终止前核验。 */
const PS_LOOKUP_PROCESS_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$targetId = [int]$env:DSH_TARGET_PID',
  '$proc = Get-Process -Id $targetId -ErrorAction SilentlyContinue',
  'if ($null -eq $proc) { exit 0 }',
  "$exe = ''",
  'try { if ($proc.Path) { $exe = [string]$proc.Path } } catch {}',
  '[PSCustomObject]@{ pid = [int]$proc.Id; name = [string]$proc.ProcessName; exePath = $exe } | ConvertTo-Json -Compress',
].join('\n');

/** 文件存在性校验适配器（支持单测注入，避免依赖真实系统文件）。 */
export type FileStatChecker = (targetPath: string) => Promise<{ isFile(): boolean }>;

/** 查询进程列表的可选参数。 */
export interface ListProcessesOptions {
  /** 排序维度，默认按内存降序 `'memory'`。 */
  readonly sortBy?: ProcessSortBy;
  /** 返回条目数量上限；未提供或 <= 0 时返回全部。 */
  readonly limit?: number;
  /** 关键词过滤（不区分大小写，匹配进程名、路径、窗口标题或 PID）。 */
  readonly search?: string;
  /** 外部注入的受保护进程判定回调（例如来自 safety/guard）。 */
  readonly isProtectedProcess?: ProtectedProcessPredicate;
  /** 可注入的安全命令执行器，默认走系统 `execFile`。 */
  readonly executor?: CommandExecutor;
  /** 运行平台覆写（单测用），默认 `process.platform`。 */
  readonly platform?: NodeJS.Platform;
  /** 当前进程 PID 覆写（单测用），默认 `process.pid`。 */
  readonly currentPid?: number;
}

/** 终止进程的可选参数。 */
export interface TerminateProcessOptions {
  /** 外部注入的受保护进程判定回调。 */
  readonly isProtectedProcess?: ProtectedProcessPredicate;
  /** 调用方已知的进程名（可选；即便传入，仍会核验目标 PID 的实时进程名）。 */
  readonly processName?: string;
  /** 可注入的安全命令执行器。 */
  readonly executor?: CommandExecutor;
  /** 运行平台覆写（单测用），默认 `process.platform`。 */
  readonly platform?: NodeJS.Platform;
  /** 当前进程 PID 覆写（单测用），默认 `process.pid`。 */
  readonly currentPid?: number;
}

/** 打开进程所在目录的可选参数。 */
export interface OpenProcessLocationOptions {
  /** 可注入的安全命令执行器。 */
  readonly executor?: CommandExecutor;
  /** 可注入的文件 stat 函数（单测用），默认 `fs.stat`。 */
  readonly statPath?: FileStatChecker;
  /** 运行平台覆写（单测用），默认 `process.platform`。 */
  readonly platform?: NodeJS.Platform;
}

/** 原始进程解析记录（未附带 `protected` 标记）。 */
interface RawProcessEntry {
  readonly pid: number;
  readonly name: string;
  readonly memoryMb: number;
  readonly cpuSeconds: number;
  readonly exePath: string;
  readonly windowTitle: string;
}

/** 保留两位小数并兜底非有限值。 */
function roundTwoDecimals(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 100) / 100;
}

/** 归一化进程名用于保护名单比对（转小写并去除尾部 `.exe`）。 */
function normalizeProcessBaseName(rawName: string): string {
  const trimmed = rawName.trim().toLowerCase();
  return trimmed.endsWith('.exe') ? trimmed.slice(0, -4) : trimmed;
}

/**
 * 判断进程条目是否属于受保护进程（内核 PID、自身进程、内置白名单或外部回调命中）。
 *
 * @param pid - 进程 ID。
 * @param name - 进程名（可带或不带 `.exe`）。
 * @param options - 外部判定回调、当前 PID 与可选可执行路径。
 * @returns 受保护时返回 true。
 */
export function isProtectedProcessEntry(
  pid: number,
  name: string,
  options: {
    readonly isProtectedProcess?: ProtectedProcessPredicate;
    readonly currentPid?: number;
    readonly exePath?: string;
  } = {},
): boolean {
  const selfPid = options.currentPid ?? process.pid;
  if (pid <= KERNEL_MAX_PID || pid === selfPid) return true;

  const baseName = normalizeProcessBaseName(name);
  if (baseName !== '' && BUILTIN_PROTECTED_PROCESS_NAMES.has(baseName)) return true;

  const exeBase = options.exePath ? normalizeProcessBaseName(basename(options.exePath)) : '';
  if (exeBase !== '' && BUILTIN_PROTECTED_PROCESS_NAMES.has(exeBase)) return true;

  const predicate = options.isProtectedProcess;
  if (!predicate) return false;

  // PowerShell Get-Process 返回的 ProcessName 不含 .exe，同时探测带/不带后缀确保与不同 guard 实现兼容。
  const candidates = new Set<string>();
  if (name.trim() !== '') {
    candidates.add(name.trim());
    if (!name.trim().toLowerCase().endsWith('.exe')) candidates.add(`${name.trim()}.exe`);
  }
  if (options.exePath) {
    const fileName = basename(options.exePath);
    if (fileName !== '') candidates.add(fileName);
  }
  for (const candidate of candidates) {
    if (predicate(candidate, pid)) return true;
  }
  return false;
}

/** 从未知对象里读取首个合法数字。 */
function readNumericField(record: Record<string, unknown>, keys: readonly string[]): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return 0;
}

/** 从未知对象里读取首个字符串字段。 */
function readStringField(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value.trim();
  }
  return '';
}

/**
 * 解析 Windows PowerShell `Get-Process` 输出的 JSON 文本。
 *
 * 同时兼容本模块输出的 camelCase 字段与原生 `Get-Process` 的 PascalCase 字段，
 * 并容错单条对象（PowerShell 5.1 仅一条记录时可能不包数组）及空输出。
 *
 * @param stdout - PowerShell 标准输出文本。
 * @returns 解析后的原始进程条目数组。
 */
export function parseWindowsProcessOutput(stdout: string): RawProcessEntry[] {
  const trimmed = stdout.trim();
  if (trimmed === '' || trimmed === 'null') return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const rows: unknown[] = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  const entries: RawProcessEntry[] = [];

  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const pid = Math.trunc(readNumericField(record, ['pid', 'Id']));
    const name = readStringField(record, ['name', 'ProcessName']);
    if (!Number.isInteger(pid) || pid < 0 || name === '') continue;

    const workingSetBytes = readNumericField(record, ['WorkingSet64']);
    const memoryMb =
      typeof record.memoryMb === 'number'
        ? roundTwoDecimals(record.memoryMb)
        : roundTwoDecimals(workingSetBytes / (1024 * 1024));
    const cpuSeconds = roundTwoDecimals(readNumericField(record, ['cpuSeconds', 'CPU']));
    const exePath = readStringField(record, ['exePath', 'Path']);
    const windowTitle = readStringField(record, ['windowTitle', 'MainWindowTitle']);
    entries.push({ pid, name, memoryMb, cpuSeconds, exePath, windowTitle });
  }
  return entries;
}

/** 将 POSIX `ps` 的时间串（`[[dd-]hh:]mm:ss[.xx]`）换算为秒数。 */
function parsePosixCpuTimeSeconds(rawTime: string): number {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(rawTime.trim());
  if (!match) return 0;
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  return roundTwoDecimals(days * 86_400 + hours * 3_600 + minutes * 60 + seconds);
}

/**
 * 解析 POSIX `ps -axo pid=,rss=,time=,comm=` 输出文本。
 *
 * @param stdout - `ps` 命令标准输出。
 * @returns 解析后的原始进程条目数组。
 */
export function parsePosixProcessOutput(stdout: string): RawProcessEntry[] {
  const entries: RawProcessEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const rssKb = Number(match[2]);
    const cpuSeconds = parsePosixCpuTimeSeconds(match[3]);
    const commandField = match[4].trim();
    if (!Number.isInteger(pid) || pid < 0 || commandField === '') continue;

    const exePath = commandField.startsWith('/') ? commandField : '';
    const name = exePath !== '' ? posixPath.basename(exePath) : commandField;
    entries.push({
      pid,
      name,
      memoryMb: roundTwoDecimals(rssKb / 1024),
      cpuSeconds,
      exePath,
      windowTitle: '',
    });
  }
  return entries;
}

/** 按排序维度对进程列表生成排序后的新数组。 */
function sortProcesses(items: readonly ProcessItem[], sortBy: ProcessSortBy): ProcessItem[] {
  return [...items].sort((left, right) => {
    if (sortBy === 'cpu') {
      if (right.cpuSeconds !== left.cpuSeconds) return right.cpuSeconds - left.cpuSeconds;
      if (right.memoryMb !== left.memoryMb) return right.memoryMb - left.memoryMb;
      return left.pid - right.pid;
    }
    if (sortBy === 'pid') return left.pid - right.pid;
    if (sortBy === 'name') {
      const cmp = left.name.toLowerCase().localeCompare(right.name.toLowerCase());
      return cmp !== 0 ? cmp : left.pid - right.pid;
    }
    if (right.memoryMb !== left.memoryMb) return right.memoryMb - left.memoryMb;
    if (right.cpuSeconds !== left.cpuSeconds) return right.cpuSeconds - left.cpuSeconds;
    return left.pid - right.pid;
  });
}

/**
 * 获取实时运行中的进程列表并标注受保护状态。
 *
 * @param options - 排序、条数上限、搜索词、保护判定回调与可注入命令执行器。
 * @returns 按条件过滤并排序后的进程列表。
 */
export async function listProcesses(options: ListProcessesOptions = {}): Promise<ProcessItem[]> {
  const executor = options.executor ?? defaultCommandExecutor;
  const platform = options.platform ?? process.platform;
  const sortBy = options.sortBy ?? 'memory';

  const result =
    platform === 'win32'
      ? await runPowerShellScript(executor, PS_LIST_PROCESSES_SCRIPT)
      : await executor('ps', ['-axo', 'pid=,rss=,time=,comm=']);

  if (result.exitCode !== 0) {
    throw new Error(`获取进程列表失败（退出码 ${result.exitCode}）：${result.stderr.trim() || '未知错误'}`);
  }

  const rawEntries =
    platform === 'win32' ? parseWindowsProcessOutput(result.stdout) : parsePosixProcessOutput(result.stdout);

  const keyword = options.search?.trim().toLowerCase() ?? '';
  const items: ProcessItem[] = [];
  for (const entry of rawEntries) {
    const item: ProcessItem = {
      ...entry,
      protected: isProtectedProcessEntry(entry.pid, entry.name, {
        isProtectedProcess: options.isProtectedProcess,
        currentPid: options.currentPid,
        exePath: entry.exePath,
      }),
    };
    if (keyword !== '') {
      const matched =
        item.name.toLowerCase().includes(keyword) ||
        item.exePath.toLowerCase().includes(keyword) ||
        item.windowTitle.toLowerCase().includes(keyword) ||
        String(item.pid).includes(keyword);
      if (!matched) continue;
    }
    items.push(item);
  }

  const sorted = sortProcesses(items, sortBy);
  if (typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0) {
    return sorted.slice(0, Math.floor(options.limit));
  }
  return sorted;
}

/** 终止前核验目标 PID 对应的实时进程名与路径，防止误杀核心进程。 */
async function lookupProcessByPid(
  pid: number,
  executor: CommandExecutor,
  platform: NodeJS.Platform,
): Promise<{
  readonly found: boolean;
  readonly accessDenied: boolean;
  readonly name: string;
  readonly exePath: string;
}> {
  const result =
    platform === 'win32'
      ? await runPowerShellScript(executor, PS_LOOKUP_PROCESS_SCRIPT, { DSH_TARGET_PID: String(pid) })
      : await executor('ps', ['-p', String(pid), '-o', 'comm=']);

  if (result.exitCode !== 0) {
    if (isAccessDeniedOutput(result.stderr, result.stdout)) {
      return { found: false, accessDenied: true, name: '', exePath: '' };
    }
    return { found: false, accessDenied: false, name: '', exePath: '' };
  }

  const trimmed = result.stdout.trim();
  if (trimmed === '') return { found: false, accessDenied: false, name: '', exePath: '' };

  if (platform === 'win32') {
    const parsed = parseWindowsProcessOutput(trimmed);
    const first = parsed[0];
    if (!first) return { found: false, accessDenied: false, name: '', exePath: '' };
    return { found: true, accessDenied: false, name: first.name, exePath: first.exePath };
  }

  const comm = trimmed.split(/\r?\n/)[0]?.trim() ?? '';
  if (comm === '') return { found: false, accessDenied: false, name: '', exePath: '' };
  const exePath = comm.startsWith('/') ? comm : '';
  return { found: true, accessDenied: false, name: exePath ? posixPath.basename(exePath) : comm, exePath };
}

/**
 * 安全终止指定 PID 的进程。
 *
 * 坚决拒绝系统核心进程（PID <= 4、内置核心名单或外部 `isProtectedProcess` 命中）与自身进程；
 * Windows 下以参数数组调用 `taskkill.exe /PID <pid> /T /F`，严禁拼接 shell 字符串。
 *
 * @param pid - 目标进程 ID。
 * @param options - 保护回调、执行器与平台覆写选项。
 * @returns 结构化操作结果；权限不足时附带 `requiresAdmin: true`。
 */
export async function terminateProcess(
  pid: number,
  options: TerminateProcessOptions = {},
): Promise<ControlActionResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, code: 'invalid-argument', message: `无效的进程 PID：${String(pid)}` };
  }

  const currentPid = options.currentPid ?? process.pid;
  if (pid <= KERNEL_MAX_PID) {
    return { ok: false, code: 'protected-target', message: `拒绝终止系统核心进程（PID ${pid}）` };
  }
  if (pid === currentPid) {
    return { ok: false, code: 'protected-target', message: `拒绝终止当前自身进程（PID ${pid}）` };
  }
  if (
    options.processName &&
    isProtectedProcessEntry(pid, options.processName, {
      isProtectedProcess: options.isProtectedProcess,
      currentPid,
    })
  ) {
    return {
      ok: false,
      code: 'protected-target',
      message: `拒绝终止受保护的系统进程：${options.processName}（PID ${pid}）`,
    };
  }

  const executor = options.executor ?? defaultCommandExecutor;
  const platform = options.platform ?? process.platform;
  const lookup = await lookupProcessByPid(pid, executor, platform);
  if (lookup.accessDenied) {
    return {
      ok: false,
      code: 'access-denied',
      requiresAdmin: true,
      message: `权限不足，无法读取或终止进程（PID ${pid}），请以管理员身份运行`,
    };
  }
  if (!lookup.found) {
    return { ok: false, code: 'not-found', message: `未找到目标进程（PID ${pid}），可能已经退出` };
  }
  if (
    isProtectedProcessEntry(pid, lookup.name, {
      isProtectedProcess: options.isProtectedProcess,
      currentPid,
      exePath: lookup.exePath,
    })
  ) {
    return {
      ok: false,
      code: 'protected-target',
      message: `拒绝终止受保护的系统进程：${lookup.name}（PID ${pid}）`,
    };
  }

  const killResult =
    platform === 'win32'
      ? await executor('taskkill.exe', ['/PID', String(pid), '/T', '/F'])
      : await executor('kill', ['-TERM', String(pid)]);

  if (killResult.exitCode === 0) {
    return { ok: true, message: `已终止进程 ${lookup.name}（PID ${pid}）` };
  }
  if (isAccessDeniedOutput(killResult.stderr, killResult.stdout)) {
    return {
      ok: false,
      code: 'access-denied',
      requiresAdmin: true,
      message: `权限不足，无法终止进程 ${lookup.name}（PID ${pid}），请以管理员身份重试`,
    };
  }
  if (/not\s+found|没有找到|no\s+such\s+process/i.test(`${killResult.stderr}\n${killResult.stdout}`)) {
    return { ok: false, code: 'not-found', message: `进程 ${lookup.name}（PID ${pid}）已不存在` };
  }
  return {
    ok: false,
    code: 'command-failed',
    message: `终止进程 ${lookup.name}（PID ${pid}）失败：${killResult.stderr.trim() || killResult.stdout.trim() || '未知错误'}`,
  };
}

/** 校验可执行文件路径不含控制字符与危险引号，且符合当前平台绝对路径格式。 */
function normalizeSafeExePath(rawPath: string, platform: NodeJS.Platform): string | null {
  const trimmed = rawPath.trim();
  if (trimmed === '' || /[\0\r\n"]/.test(trimmed)) return null;
  if (platform === 'win32') {
    if (/[<>|?*]/.test(trimmed)) return null;
    if (!win32Path.isAbsolute(trimmed)) return null;
    return win32Path.normalize(trimmed);
  }
  if (!posixPath.isAbsolute(trimmed)) return null;
  return posixPath.normalize(trimmed);
}

/**
 * 在系统文件管理器中定位并选中进程可执行文件。
 *
 * 校验绝对路径合法且目标文件真实存在后，Windows 下以参数数组调用 `explorer.exe /select,<path>`。
 *
 * @param exePath - 进程可执行文件绝对路径。
 * @param options - 执行器、文件校验函数与平台覆写选项。
 * @returns 结构化操作结果。
 */
export async function openProcessLocation(
  exePath: string,
  options: OpenProcessLocationOptions = {},
): Promise<ControlActionResult> {
  const platform = options.platform ?? process.platform;
  const normalizedPath = normalizeSafeExePath(exePath, platform);
  if (!normalizedPath) {
    return { ok: false, code: 'invalid-argument', message: '可执行文件路径无效或不是合法的绝对路径' };
  }

  const statPath = options.statPath ?? stat;
  try {
    const fileInfo = await statPath(normalizedPath);
    if (!fileInfo.isFile()) {
      return { ok: false, code: 'not-found', message: `目标路径不是文件：${normalizedPath}` };
    }
  } catch (error) {
    return { ok: false, code: 'not-found', message: `可执行文件不存在或无法访问：${formatErrorMessage(error)}` };
  }

  const executor = options.executor ?? defaultCommandExecutor;
  let launchResult;
  if (platform === 'win32') {
    launchResult = await executor('explorer.exe', [`/select,${normalizedPath}`], { detached: true });
  } else if (platform === 'darwin') {
    launchResult = await executor('open', ['-R', normalizedPath], { detached: true });
  } else {
    launchResult = await executor('xdg-open', [posixPath.dirname(normalizedPath)], { detached: true });
  }

  if (launchResult.exitCode !== 0) {
    return {
      ok: false,
      code: 'command-failed',
      message: `打开文件所在位置失败：${launchResult.stderr.trim() || '未知错误'}`,
    };
  }
  return { ok: true, message: `已在文件管理器中定位：${normalizedPath}` };
}
