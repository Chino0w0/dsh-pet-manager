/**
 * 只读磁盘垃圾扫描器：覆盖系统临时目录、浏览器纯缓存子目录、开发缓存、大文件与三段式重复文件检测。
 * 不执行任何删除或写盘操作；绝不扫描浏览器书签、密码、Cookie 与个人文档。
 * 依赖 node:fs、node:crypto 与 node:path；全部路径入口支持自定义覆盖以便测试隔离。
 * @module dsh-pet/src/manager/cleaner/scanner
 */
import { hashCandidate, type MetadataEntry } from '../discovery/metadata.ts';
import {
  bounded,
  discover,
  type DiscoveryResult,
  type DiscoveryOptions,
  type DiscoveryCoverage,
} from '../discovery/walk.ts';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  DuplicateGroup,
  JunkCategory,
  JunkCategorySummary,
  JunkItem,
  JunkScanReport,
  PathProtectionChecker,
} from './types.ts';

/** 默认大文件阈值（50 MiB）。 */
const DEFAULT_LARGE_FILE_MIN_BYTES = 50 * 1024 * 1024;
/** 默认大文件返回数量上限。 */
const DEFAULT_LARGE_FILE_LIMIT = 100;
/** 默认目录递归深度上限。 */
const DEFAULT_MAX_DEPTH = 8;
/** 默认重复文件扫描最小体积（1 字节，跳过空文件）。 */
const DEFAULT_DUPLICATE_MIN_BYTES = 1;
/** 默认重复文件扫描最大文件数。 */
const DEFAULT_DUPLICATE_MAX_FILES = 10_000;
/** 默认单次垃圾扫描总条目上限。 */
const DEFAULT_SCAN_MAX_ITEMS = 5_000;
/** Chromium 系列允许扫描的纯缓存子目录白名单（绝不触碰书签/密码/Cookie）。 */
const CHROMIUM_SAFE_CACHE_SUBDIRS = ['Cache', 'Code Cache', 'GPUCache'] as const;
/** Firefox 系列允许扫描的纯缓存子目录白名单。 */
const FIREFOX_SAFE_CACHE_SUBDIRS = ['cache2', 'startupCache'] as const;
/** 默认纳入扫描的常规垃圾分类。 */
const DEFAULT_SCAN_CATEGORIES: readonly JunkCategory[] = ['temp', 'browser-cache', 'dev-cache', 'logs'];

/** 单个分类垃圾扫描目标。 */
export interface JunkScanTarget {
  readonly category: Extract<JunkCategory, 'temp' | 'browser-cache' | 'dev-cache' | 'logs'>;
  readonly source: string;
  readonly dirPath: string;
}

/** 浏览器配置目录覆盖项（便于测试验证只扫安全缓存子目录）。 */
export interface BrowserRootsOverride {
  readonly edgeUserDataDir?: string;
  readonly chromeUserDataDir?: string;
  readonly firefoxProfilesDir?: string;
}

/** 大文件扫描选项。 */
export interface ScanLargeFilesOptions extends ScanDiscoveryOptions {
  /** 纳入结果的最小字节数；缺省 50 MiB。 */
  readonly minBytes?: number;
  /** 返回条目数量上限；缺省 100。 */
  readonly limit?: number;
  /** 最大递归深度；缺省 8。 */
  readonly maxDepth?: number;
  /** 系统红线保护回调；命中则跳过。 */
  readonly isProtectedPath?: PathProtectionChecker;
  /** 取消信号。 */
  readonly signal?: AbortSignal;
}

/** 重复文件三段式扫描选项。 */
export interface ScanDuplicateFilesOptions extends ScanDiscoveryOptions {
  /** 局部和完整校验共用字节预算。 */
  readonly maxReadBytes?: number;
  /** 最小文件字节数；缺省 1（跳过 0 字节文件）。 */
  readonly minBytes?: number;
  /** 最多遍历的候选文件数；缺省 10000。 */
  readonly maxFiles?: number;
  /** 最大递归深度；缺省 10。 */
  readonly maxDepth?: number;
  /** 系统红线保护回调；命中则跳过。 */
  readonly isProtectedPath?: PathProtectionChecker;
  /** 取消信号。 */
  readonly signal?: AbortSignal;
}

/** 重复文件三段式扫描结果。 */
export interface DuplicateScanResult {
  readonly coverage: DiscoveryCoverage;
  readonly groups: readonly DuplicateGroup[];
  readonly items: readonly JunkItem[];
  /** 第一阶段纳入统计的文件总数。 */
  readonly scannedFiles: number;
  /** 经按大小分组后进入第二阶段局部哈希的文件数。 */
  readonly stage1Candidates: number;
  /** 经首尾 4KB 局部哈希后进入第三阶段全量 SHA-256 的文件数。 */
  readonly stage2Candidates: number;
  /** 全部重复分组可释放的冗余总字节数。 */
  readonly totalWastedBytes: number;
  readonly warnings: readonly string[];
}

/** 综合垃圾扫描选项。 */
export interface ScanJunkOptions {
  readonly discoverMetadata?: ScanDiscoveryOptions['discoverMetadata'];
  readonly discoverRankedMetadata?: ScanDiscoveryOptions['discoverMetadata'];
  /** 要启用的扫描分类；缺省扫描 temp、browser-cache、dev-cache、logs。 */
  readonly categories?: readonly JunkCategory[];
  /** 自定义扫描目标；传入时替代默认系统目录发现。 */
  readonly customTargets?: readonly JunkScanTarget[];
  /** 注入环境变量以解析默认 Windows 目录；缺省使用 process.env。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 注入用户主目录；缺省使用 os.homedir()。 */
  readonly homeDir?: string;
  /** 浏览器根目录覆盖项。 */
  readonly browserRoots?: BrowserRootsOverride;
  /** 启用 large-files 分类时的扫描根目录。 */
  readonly largeFilesRootDir?: string;
  readonly largeFileOptions?: ScanLargeFilesOptions;
  /** 启用 duplicates 分类时的扫描根目录。 */
  readonly duplicatesRootDir?: string;
  readonly duplicateOptions?: ScanDuplicateFilesOptions;
  /** 常规垃圾目标的最大递归深度；缺省 8。 */
  readonly maxDepth?: number;
  /** 常规垃圾条目的总数量上限；缺省 5000。 */
  readonly maxItems?: number;
  /** 系统保护路径检查；命中路径不纳入结果。 */
  readonly isProtectedPath?: PathProtectionChecker;
  /** 取消信号。 */
  readonly signal?: AbortSignal;
}

/** 规范化路径比较键；Windows 下大小写无关。 */
function pathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 检查目录是否存在且为真实目录（不跟随符号链接）。 */
async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(dirPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** 仅枚举 Chromium Profile 下白名单缓存目录，确保不触碰书签/密码/Cookie。 */
async function collectChromiumCacheTargets(userDataDir: string, sourcePrefix: string): Promise<JunkScanTarget[]> {
  if (!(await isExistingDirectory(userDataDir))) return [];
  const targets: JunkScanTarget[] = [];
  let entries;
  try {
    entries = await fs.readdir(userDataDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const profileNames = entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => name === 'Default' || name.startsWith('Profile '));

  for (const profile of profileNames) {
    for (const subdir of CHROMIUM_SAFE_CACHE_SUBDIRS) {
      const candidate = path.join(userDataDir, profile, subdir);
      if (await isExistingDirectory(candidate)) {
        targets.push({ category: 'browser-cache', source: `${sourcePrefix}:${profile}/${subdir}`, dirPath: candidate });
      }
    }
  }
  return targets;
}

/** 仅枚举 Firefox Profiles 下白名单缓存目录，绝不触碰配置数据库与登录态。 */
async function collectFirefoxCacheTargets(profilesDir: string): Promise<JunkScanTarget[]> {
  if (!(await isExistingDirectory(profilesDir))) return [];
  const targets: JunkScanTarget[] = [];
  let entries;
  try {
    entries = await fs.readdir(profilesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    for (const subdir of FIREFOX_SAFE_CACHE_SUBDIRS) {
      const candidate = path.join(profilesDir, entry.name, subdir);
      if (await isExistingDirectory(candidate)) {
        targets.push({ category: 'browser-cache', source: `firefox:${entry.name}/${subdir}`, dirPath: candidate });
      }
    }
  }
  return targets;
}

/**
 * 自动发现 Windows 常见临时目录、浏览器纯缓存子目录、开发者缓存与崩溃日志目录。
 *
 * @param options - 可选环境变量、主目录与浏览器目录覆盖项。
 * @returns 经存在性校验且按路径去重后的扫描目标列表。
 */
export async function resolveDefaultJunkTargets(options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly browserRoots?: BrowserRootsOverride;
}): Promise<readonly JunkScanTarget[]> {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const localAppData = env.LOCALAPPDATA ?? path.join(homeDir, 'AppData', 'Local');
  const appData = env.APPDATA ?? path.join(homeDir, 'AppData', 'Roaming');

  const rawTargets: JunkScanTarget[] = [];
  const tempCandidates = [env.TEMP, env.TMP].filter((value): value is string => Boolean(value && value.trim()));
  for (const dirPath of tempCandidates) {
    if (await isExistingDirectory(dirPath)) {
      rawTargets.push({ category: 'temp', source: 'windows-temp', dirPath });
    }
  }

  const edgeRoot = options?.browserRoots?.edgeUserDataDir ?? path.join(localAppData, 'Microsoft', 'Edge', 'User Data');
  const chromeRoot =
    options?.browserRoots?.chromeUserDataDir ?? path.join(localAppData, 'Google', 'Chrome', 'User Data');
  const firefoxRoot =
    options?.browserRoots?.firefoxProfilesDir ?? path.join(localAppData, 'Mozilla', 'Firefox', 'Profiles');

  rawTargets.push(...(await collectChromiumCacheTargets(edgeRoot, 'edge-cache')));
  rawTargets.push(...(await collectChromiumCacheTargets(chromeRoot, 'chrome-cache')));
  rawTargets.push(...(await collectFirefoxCacheTargets(firefoxRoot)));

  const devCacheCandidates: readonly { readonly source: string; readonly dirPath: string }[] = [
    { source: 'npm-cache', dirPath: path.join(localAppData, 'npm-cache') },
    { source: 'npm-cache', dirPath: path.join(appData, 'npm-cache') },
    { source: 'pnpm-store', dirPath: path.join(localAppData, 'pnpm', 'store') },
    { source: 'pnpm-store', dirPath: path.join(localAppData, 'pnpm-store') },
    { source: 'pip-cache', dirPath: path.join(localAppData, 'pip', 'Cache') },
    { source: 'uv-cache', dirPath: path.join(localAppData, 'uv', 'cache') },
  ];
  for (const candidate of devCacheCandidates) {
    if (await isExistingDirectory(candidate.dirPath)) {
      rawTargets.push({ category: 'dev-cache', source: candidate.source, dirPath: candidate.dirPath });
    }
  }

  const crashDumpsDir = path.join(localAppData, 'CrashDumps');
  if (await isExistingDirectory(crashDumpsDir)) {
    rawTargets.push({ category: 'logs', source: 'windows-crash-dumps', dirPath: crashDumpsDir });
  }

  const seen = new Set<string>();
  const deduped: JunkScanTarget[] = [];
  for (const target of rawTargets) {
    const key = `${target.category}:${pathKey(target.dirPath)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ ...target, dirPath: path.resolve(target.dirPath) });
  }
  return deduped;
}

/** 可注入受管索引；元数据提供器只返回经过本机复核的条目。 */
export interface ScanDiscoveryOptions extends DiscoveryOptions {
  readonly discoverMetadata?: (dir: string, options: DiscoveryOptions) => Promise<DiscoveryResult>;
}
/** 大文件清单附带真实工作覆盖，不把输出上限当成遍历预算。 */
export interface LargeFileScanResult {
  readonly items: readonly JunkItem[];
  readonly coverage: DiscoveryCoverage;
  readonly warnings: readonly string[];
}
function coverageWarnings(result: DiscoveryResult) {
  const { coverage } = result;
  return [
    result.fallbackReason,
    coverage.source !== 'native' ? '仅覆盖受管根的本机索引候选，未证明磁盘完整覆盖' : undefined,
    coverage.truncated ? '部分覆盖：' + coverage.reasons.join(', ') : undefined,
  ].filter((s): s is string => !!s);
}
function mark(coverage: DiscoveryCoverage, reason: string) {
  coverage.truncated = true;
  if (!coverage.reasons.includes(reason)) coverage.reasons.push(reason);
}
function junk(entry: MetadataEntry, category: JunkCategory, source: string): JunkItem {
  return {
    path: entry.path,
    sizeBytes: entry.sizeBytes,
    modifiedAt: entry.modifiedAt,
    category,
    source,
    isDirectory: false,
    identity: entry.identity,
  };
}
/** 只在预算内取样并按已核实大小排序；返回列表截断与遍历截断分别说明。 */
export async function scanLargeFiles(
  rootDir: string,
  options: ScanLargeFilesOptions = {},
): Promise<LargeFileScanResult> {
  const found = await (options.discoverMetadata ?? discover)(rootDir, options);
  const min = bounded(options.minBytes, DEFAULT_LARGE_FILE_MIN_BYTES, Number.MAX_SAFE_INTEGER, 0);
  const limit = bounded(options.limit, DEFAULT_LARGE_FILE_LIMIT, 10000);
  const items = found.entries
    .filter((e) => !e.isDirectory && e.sizeBytes >= min)
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path));
  if (items.length > limit) mark(found.coverage, 'result-limit');
  return {
    items: items.slice(0, limit).map((entry) => junk(entry, 'large-files', 'large-files')),
    coverage: found.coverage,
    warnings: coverageWarnings(found),
  };
}
function add<Key>(buckets: Map<Key, MetadataEntry[]>, key: Key, entry: MetadataEntry) {
  const bucket = buckets.get(key);
  if (bucket) bucket.push(entry);
  else buckets.set(key, [entry]);
}
/** 依次用大小、首尾摘要和完整 SHA-256 分组；硬链接组不作为可释放空间。 */
export async function scanDuplicateFiles(
  rootDir: string,
  options: ScanDuplicateFilesOptions = {},
): Promise<DuplicateScanResult> {
  const min = bounded(options.minBytes, DEFAULT_DUPLICATE_MIN_BYTES, Number.MAX_SAFE_INTEGER);
  const maxFiles = bounded(options.maxFiles, DEFAULT_DUPLICATE_MAX_FILES, 20000);
  const maxReadBytes = bounded(options.maxReadBytes, 128 * 1024 * 1024, 512 * 1024 * 1024, 0);
  const deadline = AbortSignal.timeout(bounded(options.timeoutMs, 15000, 60000));
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const found = await (options.discoverMetadata ?? discover)(rootDir, {
    ...options,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH + 2,
  });
  const coverage = found.coverage;
  const bySize = new Map<number, MetadataEntry[]>();
  let scannedFiles = 0;
  for (const entry of found.entries) {
    if (entry.isDirectory || entry.sizeBytes < min) continue;
    if (entry.identity.nlink !== 1) {
      mark(coverage, 'hardlink-excluded');
      continue;
    }
    if (scannedFiles >= maxFiles) {
      mark(coverage, 'candidate-limit');
      break;
    }
    scannedFiles++;
    add(bySize, entry.sizeBytes, entry);
  }
  async function stage(groups: Iterable<MetadataEntry[]>, kind: 'partial' | 'full') {
    const buckets = new Map<string, MetadataEntry[]>();
    let candidates = 0;
    for (const group of groups) {
      if (group.length < 2) continue;
      candidates += group.length;
      for (const entry of group) {
        options.signal?.throwIfAborted();
        if (deadline.aborted) {
          mark(coverage, 'time-budget');
          return { buckets, candidates };
        }
        const cost = kind === 'partial' ? Math.min(8192, entry.sizeBytes) : entry.sizeBytes;
        if (cost > maxReadBytes - coverage.readBytes) {
          mark(coverage, 'read-budget');
          continue;
        }
        // 读取失败也按整项扣预算，以免反复失败的候选绕过上限。
        coverage.readBytes += cost;
        try {
          const digest = await hashCandidate(entry, kind, signal);
          add(buckets, kind === 'partial' ? entry.sizeBytes + ':' + digest : digest, entry);
        } catch {
          options.signal?.throwIfAborted();
          mark(coverage, deadline.aborted ? 'time-budget' : 'hash-unverified');
        }
      }
    }
    return { buckets, candidates };
  }
  const partial = await stage(bySize.values(), 'partial');
  const full = await stage(partial.buckets.values(), 'full');
  const groups: DuplicateGroup[] = [];
  const items: JunkItem[] = [];
  let totalWastedBytes = 0;
  for (const [hash, entries] of full.buckets) {
    if (entries.length < 2) continue;
    entries.sort((a, b) => a.modifiedAt.localeCompare(b.modifiedAt) || a.path.localeCompare(b.path));
    const sizeBytes = entries[0].sizeBytes;
    const wastedBytes = sizeBytes * (entries.length - 1);
    const files = entries.map((entry) => ({ ...junk(entry, 'duplicates', 'duplicates'), duplicateGroupId: hash }));
    groups.push({ hash, sizeBytes, wastedBytes, files });
    items.push(...files);
    totalWastedBytes += wastedBytes;
  }
  groups.sort((a, b) => b.wastedBytes - a.wastedBytes || a.hash.localeCompare(b.hash));
  return {
    groups,
    items,
    scannedFiles,
    stage1Candidates: partial.candidates,
    stage2Candidates: full.candidates,
    totalWastedBytes,
    coverage,
    warnings: coverageWarnings(found),
  };
}

/** 按分类汇总条目数与字节数。 */
function summarizeCategories(items: readonly JunkItem[]): readonly JunkCategorySummary[] {
  const byCategory = new Map<JunkCategory, { itemCount: number; totalBytes: number }>();
  for (const item of items) {
    const current = byCategory.get(item.category);
    if (current) {
      current.itemCount += 1;
      current.totalBytes += item.sizeBytes;
    } else {
      byCategory.set(item.category, { itemCount: 1, totalBytes: item.sizeBytes });
    }
  }
  return [...byCategory.entries()].map(([category, stats]) => ({
    category,
    itemCount: stats.itemCount,
    totalBytes: stats.totalBytes,
  }));
}

/**
 * 执行一次只读垃圾扫描，聚合分类缓存、大文件与重复文件报告。
 *
 * @param options - 分类选择、自定义扫描目标与扫描上限配置。
 * @returns 完整的只读垃圾扫描报告。
 */
export async function scanJunk(options?: ScanJunkOptions): Promise<JunkScanReport> {
  const startedAt = Date.now();
  const categories = new Set<JunkCategory>(options?.categories ?? DEFAULT_SCAN_CATEGORIES);
  const maxDepth = Math.max(0, options?.maxDepth ?? DEFAULT_MAX_DEPTH);
  const maxItems = Math.max(1, options?.maxItems ?? DEFAULT_SCAN_MAX_ITEMS);
  const warnings: string[] = [];
  const items: JunkItem[] = [];
  const seenKeys = new Set<string>();

  const targets = !DEFAULT_SCAN_CATEGORIES.some((c) => categories.has(c))
    ? []
    : options?.customTargets
      ? options.customTargets
      : await resolveDefaultJunkTargets({
          env: options?.env,
          homeDir: options?.homeDir,
          browserRoots: options?.browserRoots,
        });

  for (const target of targets) {
    if (!categories.has(target.category)) continue;
    if (options?.signal?.aborted || items.length >= maxItems) break;

    const remaining = maxItems - items.length;
    try {
      const found = await discover(target.dirPath, {
        maxDepth,
        maxVisited: remaining,
        isProtectedPath: options?.isProtectedPath,
        signal: options?.signal,
      });
      warnings.push(...coverageWarnings(found));
      for (const entry of found.entries) {
        if (entry.isDirectory) continue;
        const key = target.category + ':' + entry.identity.dev + ':' + entry.identity.ino;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        items.push({ ...junk(entry, target.category, target.source), scanRoot: found.rootDir });
      }
    } catch {
      options?.signal?.throwIfAborted();
      warnings.push('跳过不能安全核实的缓存根');
    }
  }
  // 同一授权目录的两个分类共享快照；覆盖与读预算各自独立，绝不复用不同约束的结果。
  const cache = new Map<string, Promise<DiscoveryResult>>();
  const shared: NonNullable<ScanDiscoveryOptions['discoverMetadata']> = async (dir, settings) => {
    const ranked = categories.has('large-files') && dir === options?.largeFilesRootDir;
    const loader = (ranked ? options?.discoverRankedMetadata : undefined) ?? options?.discoverMetadata ?? discover;
    const key = JSON.stringify([
      dir,
      settings.maxDepth ?? DEFAULT_MAX_DEPTH,
      settings.maxVisited,
      settings.maxMetadataReads,
      settings.timeoutMs,
    ]);
    if (settings.isProtectedPath !== options?.isProtectedPath || settings.signal !== options?.signal)
      return loader(dir, settings);
    let pending = cache.get(key);
    if (!pending) {
      pending = loader(dir, settings);
      cache.set(key, pending);
    }
    const result = await pending;
    return { ...result, coverage: { ...result.coverage, reasons: [...result.coverage.reasons] } };
  };

  if (categories.has('large-files') && options?.largeFilesRootDir && !options.signal?.aborted) {
    const largeItems = await scanLargeFiles(options.largeFilesRootDir, {
      ...options.largeFileOptions,
      discoverMetadata: shared,
      isProtectedPath: options.largeFileOptions?.isProtectedPath ?? options.isProtectedPath,
      signal: options.largeFileOptions?.signal ?? options.signal,
    });
    warnings.push(...largeItems.warnings);
    for (const item of largeItems.items) {
      const key = `${item.category}:${pathKey(item.path)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      items.push(item);
    }
  }

  let duplicateGroups: readonly DuplicateGroup[] = [];
  if (categories.has('duplicates') && options?.duplicatesRootDir && !options.signal?.aborted) {
    const dupResult = await scanDuplicateFiles(options.duplicatesRootDir, {
      ...options.duplicateOptions,
      maxDepth: options.duplicateOptions?.maxDepth ?? DEFAULT_MAX_DEPTH,
      discoverMetadata: shared,
      isProtectedPath: options.duplicateOptions?.isProtectedPath ?? options.isProtectedPath,
      signal: options.duplicateOptions?.signal ?? options.signal,
    });
    duplicateGroups = dupResult.groups;
    warnings.push(...dupResult.warnings);
    for (const item of dupResult.items) {
      const key = `${item.category}:${pathKey(item.path)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      items.push(item);
    }
  }

  const physicalSizes = new Map<string, number>();
  for (const item of items) {
    const id = item.identity;
    physicalSizes.set(id ? id.dev + ':' + id.ino : pathKey(item.path), item.sizeBytes);
  }
  const totalBytes = [...physicalSizes.values()].reduce((sum, bytes) => sum + bytes, 0);
  return {
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    items,
    categories: summarizeCategories(items),
    duplicateGroups,
    totalBytes,
    warnings,
  };
}
