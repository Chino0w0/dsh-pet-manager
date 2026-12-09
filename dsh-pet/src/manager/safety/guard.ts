/**
 * 安全红线护栏：规范化文件路径并拦截系统关键路径与核心系统进程。
 *
 * 纯只读策略模块，不访问磁盘也不执行外部命令；平台、环境变量与用户目录均可注入便于测试。
 * 必须始终成立：Windows 路径比较大小写无关且自动剥离 `\\?\` 扩展前缀；命中系统目录、
 * 磁盘根目录、回收站/卷元数据、用户凭据目录或 `extraProtectedPaths` 时一律判为受保护。
 * @module dsh-pet/src/manager/safety/guard
 */
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

/** 受保护的 Windows / POSIX 核心系统进程名（统一小写、不含路径）。 */
export const PROTECTED_PROCESS_NAMES: readonly string[] = Object.freeze([
  'system',
  'system idle process',
  'idle',
  'registry',
  'memory compression',
  'secure system',
  'ntoskrnl.exe',
  'smss.exe',
  'csrss.exe',
  'wininit.exe',
  'services.exe',
  'lsass.exe',
  'lsm.exe',
  'winlogon.exe',
  'dwm.exe',
  'explorer.exe',
  'svchost.exe',
  'fontdrvhost.exe',
  'sihost.exe',
  'taskhostw.exe',
  'spoolsv.exe',
  'msmpeng.exe',
  'securityhealthservice.exe',
  'audiodg.exe',
  'conhost.exe',
  'dllhost.exe',
  'runtimebroker.exe',
  'searchindexer.exe',
  'ctfmon.exe',
  'init',
  'systemd',
  'launchd',
  'kernel_task',
  'kthreadd',
]);

/** 进程名快速查找集合（同时包含去 `.exe` 后的变体）。 */
const PROTECTED_PROCESS_SET: ReadonlySet<string> = new Set(
  PROTECTED_PROCESS_NAMES.flatMap((name) => {
    const lower = name.toLowerCase();
    return lower.endsWith('.exe') ? [lower, lower.slice(0, -4)] : [lower];
  }),
);

/** Windows 磁盘根目录下全局受保护的卷级子目录（不含驱动器号，统一小写）。 */
const WINDOWS_DRIVE_PROTECTED_SUBDIRS: readonly string[] = Object.freeze([
  '$recycle.bin',
  'system volume information',
  'recovery',
  'boot',
  'efi',
  'msocache',
]);

/** 用户主目录下受保护的敏感凭据与密钥目录。 */
const USER_SENSITIVE_SUBDIRS: readonly string[] = Object.freeze(['.ssh', '.gnupg', '.aws', '.kube', '.azure']);

/** POSIX 系统级受保护目录前缀。 */
const POSIX_SYSTEM_PROTECTED_DIRS: readonly string[] = Object.freeze([
  '/bin',
  '/sbin',
  '/usr',
  '/etc',
  '/boot',
  '/dev',
  '/proc',
  '/sys',
  '/lib',
  '/lib64',
  '/System',
  '/Library',
  '/Applications',
  '/private/etc',
  '/private/var/db',
]);

/** 路径红线判定选项。 */
export interface PathGuardOptions {
  /** 用户自定义追加的受保护路径列表（命中其本身或子路径/祖先路径均受保护）。 */
  readonly extraProtectedPaths?: readonly string[];
  /** 运行平台，默认取 `process.platform`。 */
  readonly platform?: NodeJS.Platform;
  /** 环境变量，默认取 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 用户主目录覆盖值，默认从环境或 `os.homedir()` 推导。 */
  readonly homeDir?: string;
}

/** 路径红线判定结果。 */
export interface PathGuardResult {
  readonly protected: boolean;
  /** 规范化后的路径；输入非法时可能为空字符串。 */
  readonly normalizedPath: string;
  /** 判为受保护时的原因说明。 */
  readonly reason?: string;
  /** 命中的规则名称，便于审计与测试断言。 */
  readonly matchedRule?: string;
}

/** 进程保护判定选项。 */
export interface ProcessGuardOptions {
  /** 额外追加的受保护进程名列表。 */
  readonly extraProtectedProcesses?: readonly string[];
  /** 当前管家自身 PID，默认取 `process.pid`，防止误杀自身。 */
  readonly selfPid?: number;
}

/** 进程保护判定结果。 */
export interface ProcessGuardResult {
  readonly protected: boolean;
  readonly reason?: string;
  readonly matchedName?: string;
}

/** 检查是否包含空字节或 ASCII 控制字符。 */
function hasUnsafeControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0 && code <= 31) || code === 127) return true;
  }
  return false;
}

/** 剥离 Windows 扩展长度路径前缀（如 `\\?\C:\...`），防止绕过前缀匹配。 */
function stripWinExtendedPrefix(rawPath: string): string {
  const replaced = rawPath.replace(/\//g, '\\');
  if (/^\\\\\?\\UNC\\/i.test(replaced)) {
    return `\\\\${replaced.slice(8)}`;
  }
  if (/^\\\\\?\\[a-zA-Z]:/.test(replaced)) {
    return replaced.slice(4);
  }
  return replaced;
}

/** 判断 Windows 路径是否指向底层设备命名空间或 UNC 共享。 */
function isWindowsDeviceOrUncPath(rawPath: string): boolean {
  const normalized = rawPath.replace(/\//g, '\\');
  if (/^\\\\[.?]\\/.test(normalized) && !/^\\\\\?\\[a-zA-Z]:/.test(normalized)) {
    return true;
  }
  return /^\\\\[^\\]/.test(stripWinExtendedPrefix(normalized));
}

/**
 * 规范化待检查路径，统一分隔符并消解相对段（`..`/`.`）。
 *
 * @param targetPath - 原始路径字符串。
 * @param platform - 目标平台，默认取 `process.platform`。
 * @returns 规范化后的绝对路径；输入为空或包含控制字符时返回空字符串。
 */
export function normalizeGuardPath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = targetPath.trim();
  if (!trimmed || hasUnsafeControlChar(trimmed)) return '';

  if (platform === 'win32') {
    const stripped = stripWinExtendedPrefix(trimmed);
    // 裸驱动器号如 `C:` 补成根目录 `C:\`，避免被 resolve 到当前工作目录。
    const withRoot = /^[a-zA-Z]:$/.test(stripped) ? `${stripped}\\` : stripped;
    const resolved = win32.resolve(withRoot);
    return /^[a-zA-Z]:\\$/.test(resolved) ? resolved : resolved.replace(/\\+$/, '');
  }

  const resolved = posix.resolve(trimmed);
  return resolved === '/' ? '/' : resolved.replace(/\/+$/, '');
}

/** 比较路径是否相等或位于基准目录之内。 */
function isSameOrInside(candidate: string, base: string, caseInsensitive: boolean, sep: string): boolean {
  const left = caseInsensitive ? candidate.toLowerCase() : candidate;
  const right = caseInsensitive ? base.toLowerCase() : base;
  if (left === right) return true;
  const prefix = right.endsWith(sep) ? right : `${right}${sep}`;
  return left.startsWith(prefix);
}

/** 比较 candidate 是否为 base 的严格父目录（删除它会导致 base 被连带摧毁）。 */
function isStrictAncestor(candidate: string, base: string, caseInsensitive: boolean, sep: string): boolean {
  const left = caseInsensitive ? candidate.toLowerCase() : candidate;
  const right = caseInsensitive ? base.toLowerCase() : base;
  if (left === right) return false;
  const prefix = left.endsWith(sep) ? left : `${left}${sep}`;
  return right.startsWith(prefix);
}

/** 构造需要整棵子树保护的路径列表（Windows）。 */
function collectWindowsSubtreeProtected(options: PathGuardOptions): Array<{ path: string; rule: string }> {
  const env = options.env ?? process.env;
  const systemDrive = (env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
  const home = options.homeDir ?? env.USERPROFILE ?? homedir();
  const candidates: Array<{ raw: string | undefined; rule: string }> = [
    { raw: `${systemDrive}\\Windows`, rule: 'windows-system-dir' },
    { raw: env.SystemRoot, rule: 'windows-system-root' },
    { raw: env.WINDIR, rule: 'windows-windir' },
    { raw: `${systemDrive}\\Program Files`, rule: 'windows-program-files' },
    { raw: env.ProgramFiles, rule: 'windows-program-files' },
    { raw: `${systemDrive}\\Program Files (x86)`, rule: 'windows-program-files-x86' },
    { raw: env['ProgramFiles(x86)'], rule: 'windows-program-files-x86' },
    { raw: 'C:\\Windows', rule: 'windows-system-dir' },
    { raw: 'C:\\Program Files', rule: 'windows-program-files' },
    { raw: 'C:\\Program Files (x86)', rule: 'windows-program-files-x86' },
  ];
  if (home) {
    for (const subdir of USER_SENSITIVE_SUBDIRS) {
      candidates.push({ raw: win32.join(home, subdir), rule: `user-sensitive:${subdir}` });
    }
  }
  const results: Array<{ path: string; rule: string }> = [];
  for (const item of candidates) {
    if (!item.raw) continue;
    const normalized = normalizeGuardPath(item.raw, 'win32');
    if (normalized) results.push({ path: normalized, rule: item.rule });
  }
  return results;
}

/** 构造需要整棵子树保护的路径列表（POSIX）。 */
function collectPosixSubtreeProtected(options: PathGuardOptions): Array<{ path: string; rule: string }> {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? env.HOME ?? homedir();
  const results: Array<{ path: string; rule: string }> = POSIX_SYSTEM_PROTECTED_DIRS.map((dir) => ({
    path: dir,
    rule: `posix-system:${dir}`,
  }));
  if (home) {
    for (const subdir of USER_SENSITIVE_SUBDIRS) {
      const normalized = normalizeGuardPath(posix.join(home, subdir), 'linux');
      if (normalized) results.push({ path: normalized, rule: `user-sensitive:${subdir}` });
    }
  }
  return results;
}

/** 检查 Windows 平台专有红线（磁盘根目录、卷级元数据与系统目录）。 */
function checkWindowsRedlines(rawPath: string, normalized: string, options: PathGuardOptions): PathGuardResult | null {
  if (isWindowsDeviceOrUncPath(rawPath)) {
    return {
      protected: true,
      normalizedPath: normalized,
      reason: '拒绝操作 Windows 设备命名空间或网络 UNC 路径。',
      matchedRule: 'windows-device-or-unc',
    };
  }
  if (/^[a-zA-Z]:\\$/.test(normalized)) {
    return {
      protected: true,
      normalizedPath: normalized,
      reason: '禁止操作磁盘根目录。',
      matchedRule: 'windows-drive-root',
    };
  }
  const driveMatch = /^([a-zA-Z]:)\\/.exec(normalized);
  if (driveMatch) {
    const drivePrefix = driveMatch[1];
    for (const subdir of WINDOWS_DRIVE_PROTECTED_SUBDIRS) {
      const protectedDir = `${drivePrefix}\\${subdir}`;
      if (isSameOrInside(normalized, protectedDir, true, '\\')) {
        return {
          protected: true,
          normalizedPath: normalized,
          reason: `路径命中系统卷保护目录（${subdir}）。`,
          matchedRule: `windows-volume:${subdir}`,
        };
      }
    }
  }
  const env = options.env ?? process.env;
  const systemDrive = (env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
  const exactProtected = [`${systemDrive}\\Users`, `${systemDrive}\\ProgramData`, env.APPDATA, env.LOCALAPPDATA].filter(
    (item): item is string => Boolean(item),
  );
  for (const exact of exactProtected) {
    const normExact = normalizeGuardPath(exact, 'win32');
    if (
      normExact &&
      (normExact.toLowerCase() === normalized.toLowerCase() || isStrictAncestor(normalized, normExact, true, '\\'))
    ) {
      return {
        protected: true,
        normalizedPath: normalized,
        reason: '禁止直接删除或移动系统顶层用户/应用数据目录及其父目录。',
        matchedRule: 'windows-top-level-dir',
      };
    }
  }
  return null;
}

/**
 * 检查目标路径是否命中系统或用户自定义安全红线。
 *
 * @param targetPath - 待检查的目标路径。
 * @param options - 可选平台、环境变量与额外保护路径。
 * @returns 包含 `protected`、规范化路径与命中规则的判定结果。
 */
export function checkProtectedPath(targetPath: string, options: PathGuardOptions = {}): PathGuardResult {
  const platform = options.platform ?? process.platform;
  const isWin = platform === 'win32';
  const sep = isWin ? '\\' : '/';
  const normalized = normalizeGuardPath(targetPath, platform);
  if (!normalized) {
    return {
      protected: true,
      normalizedPath: '',
      reason: '路径为空或包含非法控制字符。',
      matchedRule: 'invalid-path',
    };
  }

  if (isWin) {
    const winHit = checkWindowsRedlines(targetPath, normalized, options);
    if (winHit) return winHit;
  } else if (normalized === '/') {
    return {
      protected: true,
      normalizedPath: normalized,
      reason: '禁止操作文件系统根目录。',
      matchedRule: 'posix-root',
    };
  }

  const protectedSubtrees = isWin ? collectWindowsSubtreeProtected(options) : collectPosixSubtreeProtected(options);
  for (const extra of options.extraProtectedPaths ?? []) {
    const normExtra = normalizeGuardPath(extra, platform);
    if (normExtra) protectedSubtrees.push({ path: normExtra, rule: 'extra-protected-path' });
  }

  for (const entry of protectedSubtrees) {
    if (isSameOrInside(normalized, entry.path, isWin, sep)) {
      return {
        protected: true,
        normalizedPath: normalized,
        reason: `路径命中受保护目录红线（${entry.rule}）。`,
        matchedRule: entry.rule,
      };
    }
    if (isStrictAncestor(normalized, entry.path, isWin, sep)) {
      return {
        protected: true,
        normalizedPath: normalized,
        reason: `路径包含受保护子目录（${entry.rule}），禁止整体操作。`,
        matchedRule: `ancestor-of:${entry.rule}`,
      };
    }
  }

  return { protected: false, normalizedPath: normalized };
}

/**
 * 判断路径是否受红线保护的布尔便捷函数（可直接注入 cleaner / organizer 引擎）。
 *
 * @param targetPath - 待检查的目标路径。
 * @param options - 可选护栏配置。
 * @returns 命中保护红线时为 `true`。
 */
export function isProtectedPath(targetPath: string, options: PathGuardOptions = {}): boolean {
  return checkProtectedPath(targetPath, options).protected;
}

/**
 * 校验目标路径是否严格位于指定沙箱目录内部（防止 `../` 路径穿越）。
 *
 * @param targetPath - 待校验路径。
 * @param rootDir - 沙箱根目录。
 * @param platform - 运行平台，默认取 `process.platform`。
 * @returns 目标路径等于或位于沙箱根目录内时为 `true`。
 */
export function isPathWithinSandbox(
  targetPath: string,
  rootDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normTarget = normalizeGuardPath(targetPath, platform);
  const normRoot = normalizeGuardPath(rootDir, platform);
  if (!normTarget || !normRoot) return false;
  const isWin = platform === 'win32';
  return isSameOrInside(normTarget, normRoot, isWin, isWin ? '\\' : '/');
}

/**
 * 创建绑定固定配置的路径护栏实例，便于注入各业务模块。
 *
 * @param options - 路径护栏配置（如来自管家配置的 `extraProtectedPaths`）。
 * @returns 含 `check`、`isProtected`、`normalize` 的护栏对象。
 */
export function createPathGuard(options: PathGuardOptions = {}): {
  readonly check: (targetPath: string) => PathGuardResult;
  readonly isProtected: (targetPath: string) => boolean;
  readonly normalize: (targetPath: string) => string;
} {
  return {
    check: (targetPath) => checkProtectedPath(targetPath, options),
    isProtected: (targetPath) => isProtectedPath(targetPath, options),
    normalize: (targetPath) => normalizeGuardPath(targetPath, options.platform),
  };
}

/** 提取进程名纯文件名并统一小写（兼容完整可执行路径与大小写）。 */
function normalizeProcessName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return '';
  const winBase = win32.basename(trimmed);
  const finalBase = posix.basename(winBase);
  return finalBase.toLowerCase();
}

/**
 * 检查指定进程名或 PID 是否属于受保护的系统核心进程或自身进程。
 *
 * @param input - 进程名与可选 PID。
 * @param options - 额外保护名单与当前进程 PID 覆盖。
 * @returns 保护判定结果与原因。
 */
export function checkProtectedProcess(
  input: { readonly name?: string; readonly pid?: number },
  options: ProcessGuardOptions = {},
): ProcessGuardResult {
  const selfPid = options.selfPid ?? process.pid;
  if (typeof input.pid === 'number') {
    if (!Number.isInteger(input.pid) || input.pid <= 4) {
      return {
        protected: true,
        reason: '禁止终止系统保留 PID（<= 4）或非法进程号。',
        matchedName: `pid:${input.pid}`,
      };
    }
    if (input.pid === selfPid) {
      return {
        protected: true,
        reason: '禁止终止当前桌面管家自身进程。',
        matchedName: `self-pid:${selfPid}`,
      };
    }
  }

  const normalizedName = input.name ? normalizeProcessName(input.name) : '';
  if (!normalizedName) {
    return { protected: false };
  }

  const withoutExe = normalizedName.endsWith('.exe') ? normalizedName.slice(0, -4) : normalizedName;
  if (PROTECTED_PROCESS_SET.has(normalizedName) || PROTECTED_PROCESS_SET.has(withoutExe)) {
    return {
      protected: true,
      reason: `进程 ${normalizedName} 属于系统核心保护名单，禁止终止。`,
      matchedName: normalizedName,
    };
  }

  for (const extra of options.extraProtectedProcesses ?? []) {
    const normExtra = normalizeProcessName(extra);
    if (!normExtra) continue;
    const extraNoExe = normExtra.endsWith('.exe') ? normExtra.slice(0, -4) : normExtra;
    if (normalizedName === normExtra || withoutExe === extraNoExe) {
      return {
        protected: true,
        reason: `进程 ${normalizedName} 命中用户自定义保护名单，禁止终止。`,
        matchedName: normExtra,
      };
    }
  }

  return { protected: false };
}

/**
 * 判断进程名或 PID 是否受保护的布尔便捷函数（可直接注入 control-engine）。
 *
 * @param name - 进程名或可执行路径。
 * @param pid - 可选进程 PID。
 * @param options - 可选额外保护名单与自身 PID。
 * @returns 命中保护规则时为 `true`。
 */
export function isProtectedProcess(name: string, pid?: number, options: ProcessGuardOptions = {}): boolean {
  return checkProtectedProcess({ name, pid }, options).protected;
}
