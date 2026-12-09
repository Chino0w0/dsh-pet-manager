/**
 * 安全移入系统回收站：先过红线保护检查，再按平台安全投递到回收站。
 *
 * 绝不把用户输入路径拼接进命令行字符串：Windows 经固定 PowerShell 脚本读取环境变量
 * `DSH_PET_RECYCLE_TARGET` 并调用 `Microsoft.VisualBasic.FileIO.FileSystem`；
 * 支持注入命令执行器与文件系统探针，单元测试完全离线且不触碰真实系统回收站。
 * @module dsh-pet/src/manager/safety/recycle
 */
import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { checkProtectedPath, type PathGuardOptions } from './guard.ts';

/** 传递待回收目标路径的专用环境变量名，避免命令行字符串拼接注入。 */
export const RECYCLE_TARGET_ENV_VAR = 'DSH_PET_RECYCLE_TARGET';

/** 默认单次回收站命令执行超时（毫秒）。 */
export const DEFAULT_RECYCLE_TIMEOUT_MS = 15_000;

/** 批量回收默认允许的最大条目数。 */
export const DEFAULT_MAX_RECYCLE_ITEMS = 500;

/**
 * Windows 固定 PowerShell 回收脚本：路径仅从环境变量读取并用 `-LiteralPath` 检测，
 * 彻底阻断引号、分号、通配符或子表达式命令注入。
 */
const WINDOWS_RECYCLE_PS_SCRIPT = [
  'Add-Type -AssemblyName Microsoft.VisualBasic;',
  `$target = [Environment]::GetEnvironmentVariable('${RECYCLE_TARGET_ENV_VAR}');`,
  'if ([string]::IsNullOrWhiteSpace($target)) { throw "Missing recycle target path" };',
  'if (Test-Path -LiteralPath $target -PathType Container) {',
  '  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($target, "OnlyErrorDialogs", "SendToRecycleBin")',
  '} elseif (Test-Path -LiteralPath $target -PathType Leaf) {',
  '  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($target, "OnlyErrorDialogs", "SendToRecycleBin")',
  '} else {',
  '  throw "Recycle target does not exist"',
  '}',
].join(' ');

/** macOS 固定 AppleScript 回收脚本：通过环境变量读取 POSIX 路径并交由 Finder 移入废纸篓。 */
const DARWIN_RECYCLE_APPLESCRIPT = [
  `set targetPath to system attribute "${RECYCLE_TARGET_ENV_VAR}"`,
  'if targetPath is "" then error "Missing recycle target path"',
  'tell application "Finder" to delete POSIX file targetPath',
].join('\n');

/** 命令执行结果。 */
export interface RecycleExecOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** 可注入的外部命令执行器签名。 */
export type RecycleCommandExecutor = (
  command: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
) => Promise<RecycleExecOutput>;

/** 目标条目类型探针结果。 */
export interface RecycleTargetStat {
  readonly isDirectory: boolean;
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
}

/** 单条回收操作选项。 */
export interface MoveToRecycleBinOptions {
  /** 路径红线护栏配置（含 `extraProtectedPaths`、平台与环境）。 */
  readonly guardOptions?: PathGuardOptions;
  /** 额外注入的路径保护判断函数，命中时同样拒绝。 */
  readonly isProtectedPath?: (targetPath: string) => boolean;
  /** 目标运行平台，默认取 `process.platform`。 */
  readonly platform?: NodeJS.Platform;
  /** 可注入的命令执行器，默认使用 `node:child_process` 的 `execFile`。 */
  readonly executor?: RecycleCommandExecutor;
  /** 可注入的路径探针，默认使用 `fs.promises.lstat`。 */
  readonly statPath?: (targetPath: string) => Promise<RecycleTargetStat | null>;
  /** 可注入的符号链接真实路径解析器，默认使用 `fs.promises.realpath`。 */
  readonly resolveRealPath?: (targetPath: string) => Promise<string | null>;
  /** 仅执行预检而不实际调用回收站命令。 */
  readonly dryRun?: boolean;
  /** 命令执行超时（毫秒），默认 15000。 */
  readonly timeoutMs?: number;
}

/** 回收结果错误码。 */
export type RecycleErrorCode =
  'protected-path' | 'not-found' | 'unsupported-platform' | 'executor-failed' | 'batch-limit-exceeded';

/** 单条回收操作结果。 */
export interface MoveToRecycleBinResult {
  readonly ok: boolean;
  /** 规范化后的目标路径（若输入非法则保留原串）。 */
  readonly path: string;
  /** 判定出的目标类型。 */
  readonly kind?: 'file' | 'directory' | 'symlink';
  readonly dryRun: boolean;
  readonly code?: RecycleErrorCode;
  readonly message: string;
}

/** 批量回收选项。 */
export interface MoveManyToRecycleBinOptions extends MoveToRecycleBinOptions {
  /** 单次批量允许的最大路径数，默认 500。 */
  readonly maxItems?: number;
}

/** 批量回收汇总结果。 */
export interface MoveManyToRecycleBinResult {
  readonly ok: boolean;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly results: readonly MoveToRecycleBinResult[];
}

/** 默认的 `execFile` 命令执行器（关闭 shell 解析并隐藏子窗口）。 */
const defaultRecycleExecutor: RecycleCommandExecutor = (command, args, options) =>
  new Promise<RecycleExecOutput>((resolve) => {
    execFile(
      command,
      [...args],
      {
        env: options.env,
        timeout: options.timeoutMs,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        const numericCode = typeof error.code === 'number' ? error.code : 1;
        resolve({
          exitCode: numericCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr || error.message || ''),
        });
      },
    );
  });

/** 默认 `lstat` 探针：路径不存在时返回 `null`。 */
async function defaultStatPath(targetPath: string): Promise<RecycleTargetStat | null> {
  try {
    const info = await lstat(targetPath);
    return {
      isDirectory: info.isDirectory(),
      isFile: info.isFile(),
      isSymbolicLink: info.isSymbolicLink(),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

/** 默认符号链接目标解析器。 */
async function defaultResolveRealPath(targetPath: string): Promise<string | null> {
  try {
    return await realpath(targetPath);
  } catch {
    return null;
  }
}

/** 构造各平台对应的回收站命令、参数数组与环境变量。 */
function buildPlatformRecycleCommand(
  platform: NodeJS.Platform,
  normalizedPath: string,
  baseEnv: NodeJS.ProcessEnv,
): { command: string; args: readonly string[]; env: NodeJS.ProcessEnv } | null {
  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_RECYCLE_PS_SCRIPT],
      env: { ...baseEnv, [RECYCLE_TARGET_ENV_VAR]: normalizedPath },
    };
  }
  if (platform === 'darwin') {
    return {
      command: 'osascript',
      args: ['-e', DARWIN_RECYCLE_APPLESCRIPT],
      env: { ...baseEnv, [RECYCLE_TARGET_ENV_VAR]: normalizedPath },
    };
  }
  if (platform === 'linux') {
    return {
      command: 'gio',
      args: ['trash', '--', normalizedPath],
      env: { ...baseEnv },
    };
  }
  return null;
}

/**
 * 安全地将单个文件或目录移入系统回收站。
 *
 * @param targetPath - 待移入回收站的目标路径。
 * @param options - 护栏配置、平台、执行器与 dry-run 开关。
 * @returns 结构化执行结果，绝不因受保护路径或目标缺失而静默绕过检查。
 */
export async function moveToRecycleBin(
  targetPath: string,
  options: MoveToRecycleBinOptions = {},
): Promise<MoveToRecycleBinResult> {
  const platform = options.platform ?? options.guardOptions?.platform ?? process.platform;
  const dryRun = options.dryRun === true;
  const guardOptions: PathGuardOptions = { ...options.guardOptions, platform };

  const guard = checkProtectedPath(targetPath, guardOptions);
  const resolvedPath = guard.normalizedPath || targetPath;
  if (guard.protected || options.isProtectedPath?.(resolvedPath)) {
    return {
      ok: false,
      path: resolvedPath,
      dryRun,
      code: 'protected-path',
      message: guard.reason ?? '目标路径受安全红线保护，已拒绝移入回收站。',
    };
  }

  const statFn = options.statPath ?? defaultStatPath;
  let targetStat: RecycleTargetStat | null;
  try {
    targetStat = await statFn(resolvedPath);
  } catch (error) {
    return {
      ok: false,
      path: resolvedPath,
      dryRun,
      code: 'executor-failed',
      message: `无法读取目标路径状态：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!targetStat) {
    return {
      ok: false,
      path: resolvedPath,
      dryRun,
      code: 'not-found',
      message: '目标文件或目录不存在。',
    };
  }

  const kind: 'file' | 'directory' | 'symlink' = targetStat.isSymbolicLink
    ? 'symlink'
    : targetStat.isDirectory
      ? 'directory'
      : 'file';

  // 对所有已存在目标都解析真实路径：不仅拦截自身符号链接，也阻断父目录符号链接或 NTFS Junction 绕过红线。
  const realTarget = await (options.resolveRealPath ?? defaultResolveRealPath)(resolvedPath);
  if (realTarget) {
    const realGuard = checkProtectedPath(realTarget, guardOptions);
    if (realGuard.protected || options.isProtectedPath?.(realTarget)) {
      return {
        ok: false,
        path: resolvedPath,
        kind,
        dryRun,
        code: 'protected-path',
        message: '目标真实路径命中受保护系统红线（可能经符号链接或目录联接），已拒绝移入回收站。',
      };
    }
  }

  if (dryRun) {
    return {
      ok: true,
      path: resolvedPath,
      kind,
      dryRun: true,
      message: '预检通过（dry-run，未执行实际移入回收站）。',
    };
  }

  const invocation = buildPlatformRecycleCommand(platform, resolvedPath, guardOptions.env ?? process.env);
  if (!invocation) {
    return {
      ok: false,
      path: resolvedPath,
      kind,
      dryRun: false,
      code: 'unsupported-platform',
      message: `当前平台（${platform}）暂不支持自动移入回收站。`,
    };
  }

  const executor = options.executor ?? defaultRecycleExecutor;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RECYCLE_TIMEOUT_MS;
  try {
    const output = await executor(invocation.command, invocation.args, {
      env: invocation.env,
      timeoutMs,
    });
    if (output.exitCode !== 0) {
      const detail = output.stderr.trim() || output.stdout.trim() || `退出码 ${output.exitCode}`;
      return {
        ok: false,
        path: resolvedPath,
        kind,
        dryRun: false,
        code: 'executor-failed',
        message: `移入回收站失败：${detail}`,
      };
    }
    return {
      ok: true,
      path: resolvedPath,
      kind,
      dryRun: false,
      message: '已安全移入系统回收站。',
    };
  } catch (error) {
    return {
      ok: false,
      path: resolvedPath,
      kind,
      dryRun: false,
      code: 'executor-failed',
      message: `移入回收站执行异常：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * 批量将路径移入系统回收站，受最大条目上限保护。
 *
 * @param paths - 待回收路径列表。
 * @param options - 回收选项与最大条目数上限。
 * @returns 逐项结果与统计汇总。
 */
export async function moveManyToRecycleBin(
  paths: readonly string[],
  options: MoveManyToRecycleBinOptions = {},
): Promise<MoveManyToRecycleBinResult> {
  const maxItems = options.maxItems ?? DEFAULT_MAX_RECYCLE_ITEMS;
  if (paths.length > maxItems) {
    return {
      ok: false,
      total: paths.length,
      succeeded: 0,
      failed: paths.length,
      results: [
        {
          ok: false,
          path: '',
          dryRun: options.dryRun === true,
          code: 'batch-limit-exceeded',
          message: `单次清理条目数（${paths.length}）超过安全上限（${maxItems}），已拒绝执行。`,
        },
      ],
    };
  }

  const results: MoveToRecycleBinResult[] = [];
  let succeeded = 0;
  let failed = 0;
  for (const itemPath of paths) {
    const single = await moveToRecycleBin(itemPath, options);
    results.push(single);
    if (single.ok) succeeded += 1;
    else failed += 1;
  }
  return {
    ok: failed === 0,
    total: paths.length,
    succeeded,
    failed,
    results,
  };
}
