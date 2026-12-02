/**
 * 磁盘扫描结果的热点目录聚类与按需下钻检索引擎（纯只读）。
 *
 * 将数千至数万条零散扫描文件按逻辑目录与缓存根聚合成紧凑的热点目录桶（通常 5~40 个桶），
 * 让 DeepSeek 分步审查 Agent 与前端 UI 无需整包传输全量文件列表即可精准定位空间大户、
 * 按需下钻检查可疑子目录，并支持按修改时间年龄段（如 >24h / >7d）过滤活跃临时文件。
 * @module dsh-pet/src/manager/cleaner/hotspots
 */
import path from 'node:path';
import type {
  CleanupAgeFilter,
  CleanupBucketAgeBreakdown,
  CleanupBucketSample,
  CleanupBucketSummary,
  CleanupHotspotIndex,
  CleanupHotspotOverview,
  JunkCategory,
  JunkItem,
  JunkScanReport,
} from './types.ts';

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/** 热点总览默认保留的最大目录桶数。 */
const DEFAULT_MAX_OVERVIEW_BUCKETS = 40;
/** 每个目录桶默认展示的体积最大样本数。 */
const DEFAULT_SAMPLES_PER_BUCKET = 5;
/** 总览中全局最大单文件样本数。 */
const DEFAULT_TOP_LARGE_FILES = 15;
/** 总览中重复文件组摘要上限。 */
const DEFAULT_TOP_DUPLICATE_GROUPS = 10;
/** 同锚点下若零散子目录过多且体积低于该阈值（1 MiB），自动折叠回父锚点，避免桶爆炸。 */
const TINY_SUBDIR_FOLD_BYTES = 1024 * 1024;
/** 同锚点下触发零散子目录折叠的条目数阈值。 */
const TINY_SUBDIR_FOLD_ITEMS = 50;
/** 同锚点下超过该数量的子目录时，把零散小目录合并到主桶。 */
const MAX_SUBDIRS_BEFORE_FOLD = 6;
/** 单次下钻查询默认/最大返回条目数。 */
const DEFAULT_INSPECT_LIMIT = 20;
const MAX_INSPECT_LIMIT = 50;

/** 浏览器/开发缓存的常见锚点目录名（小写匹配）。 */
const CACHE_ANCHOR_SEGMENTS = new Set([
  'cache',
  'cache_data',
  'code cache',
  'gpucache',
  'grshadercache',
  'shadercache',
  'dawngraphitecache',
  'dawnd3dcache',
  'cache2',
  'npm-cache',
  '_cacache',
  'pnpm-store',
  'pnpm',
  'pip',
  'uv',
  'yarn',
  'nuget',
  'gradle',
  'cacheddata',
  'cachedextensions',
  'service worker',
  'inetcache',
  'temporary internet files',
]);

/** 临时目录与日志目录的常见锚点目录名（小写匹配）。 */
const TEMP_LOG_ANCHOR_SEGMENTS = new Set(['temp', 'tmp', 'logs', 'log', 'crashdumps', 'wer', 'reportarchive']);

/** 需重点提醒人工/AI 核对的扩展名分组。 */
const INSTALLER_OR_ARCHIVE_EXTS = new Set([
  '.exe',
  '.msi',
  '.msix',
  '.iso',
  '.img',
  '.zip',
  '.7z',
  '.rar',
  '.tar',
  '.gz',
]);
const SENSITIVE_OR_DATA_EXTS = new Set(['.db', '.sqlite', '.sqlite3', '.bak', '.dat', '.dmp', '.vhd', '.vhdx', '.pst']);

/** 构建热点目录索引的可选参数。 */
export interface BuildCleanupHotspotsOptions {
  /** 参考时间戳（毫秒）；缺省取扫描报告的 `scannedAt`，非法时回退 `Date.now()`。 */
  readonly nowMs?: number;
  /** 总览中展示的最大目录桶数量；缺省 40。 */
  readonly maxBuckets?: number;
}

/** 按需下钻检查目录桶的查询参数。 */
export interface InspectCleanupBucketOptions {
  /** 目标目录桶 ID（与 `dirPrefix` 至少提供一个）。 */
  readonly bucketId?: string;
  /** 按目录路径前缀筛选（未指定 `bucketId` 时在全部已聚类条目中匹配）。 */
  readonly dirPrefix?: string;
  /** 按扩展名筛选（如 `.exe` 或 `tmp`）。 */
  readonly ext?: string;
  /** 仅返回不小于该字节数的条目。 */
  readonly minBytes?: number;
  /** 排序方式：按体积降序、最新优先或最旧优先；缺省 `size`。 */
  readonly sortBy?: 'size' | 'newest' | 'oldest';
  /** 返回条目上限（1..50）；缺省 20。 */
  readonly limit?: number;
  /** 分页偏移；缺省 0。 */
  readonly offset?: number;
}

/** 目录桶下钻检查的结构化结果。 */
export interface InspectCleanupBucketResult {
  readonly bucket?: CleanupBucketSummary;
  readonly totalMatched: number;
  readonly totalMatchedBytes: number;
  readonly returnedCount: number;
  readonly offset: number;
  readonly extBreakdown: readonly { readonly ext: string; readonly count: number; readonly bytes: number }[];
  readonly items: readonly CleanupBucketSample[];
}

/** 分页查询重复文件组的参数。 */
export interface ListCleanupDuplicatesOptions {
  readonly limit?: number;
  readonly offset?: number;
  readonly minWastedBytes?: number;
}

/** 重复文件组下钻查询结果。 */
export interface ListCleanupDuplicatesResult {
  readonly totalGroups: number;
  readonly totalWastedBytes: number;
  readonly returnedCount: number;
  readonly offset: number;
  readonly groups: readonly {
    readonly hash: string;
    readonly sizeBytes: number;
    readonly wastedBytes: number;
    readonly files: readonly { readonly path: string; readonly modifiedAt: string; readonly sizeBytes: number }[];
  }[];
}

/** 解析路径的目录与段列表（同时兼容 Windows 反斜杠与 POSIX 斜杠）。 */
function splitPathSegments(rawPath: string): {
  readonly sep: string;
  readonly root: string;
  readonly segments: readonly string[];
} {
  const isWinStyle = rawPath.includes('\\') || /^[A-Za-z]:/.test(rawPath);
  const sep = isWinStyle ? '\\' : '/';
  const normalized = rawPath.replace(/[\\/]+/g, sep);
  if (isWinStyle) {
    const driveMatch = /^([A-Za-z]:\\?)(.*)$/.exec(normalized);
    if (driveMatch) {
      const root = driveMatch[1].endsWith('\\') ? driveMatch[1] : `${driveMatch[1]}\\`;
      const rest = driveMatch[2].replace(/^\\+|\\+$/g, '');
      return { sep, root, segments: rest ? rest.split('\\') : [] };
    }
  }
  if (normalized.startsWith('/')) {
    const rest = normalized.replace(/^\/+|\/+$/g, '');
    return { sep, root: '/', segments: rest ? rest.split('/') : [] };
  }
  const trimmed = normalized.replace(/[\\/]+$/g, '');
  return { sep, root: '', segments: trimmed ? trimmed.split(sep) : [] };
}

/** 由 root 与目录段重新拼接规范目录路径。 */
function joinSegments(root: string, segments: readonly string[], sep: string): string {
  if (segments.length === 0) return root || '.';
  if (!root) return segments.join(sep);
  return root.endsWith(sep) ? `${root}${segments.join(sep)}` : `${root}${sep}${segments.join(sep)}`;
}

/** 获取文件所在目录（兼容跨平台路径样式）。 */
function dirnameCompat(rawPath: string): string {
  const { sep, root, segments } = splitPathSegments(rawPath);
  if (segments.length <= 1) return root || '.';
  return joinSegments(root, segments.slice(0, -1), sep);
}

/** 获取文件名（兼容跨平台路径样式）。 */
function basenameCompat(rawPath: string): string {
  const { segments } = splitPathSegments(rawPath);
  return segments.length > 0 ? segments[segments.length - 1] : rawPath;
}

/** 提取小写扩展名（无扩展名返回 `(无扩展名)`）。 */
function extensionOf(rawPath: string): string {
  const name = basenameCompat(rawPath);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '(无扩展名)';
  return name.slice(dot).toLowerCase();
}

/** 解析毫秒时间戳；无法解析时返回 `null`。 */
function parseTimeMs(iso: string): number | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : null;
}

/** 生成用于分桶归并的逻辑目录路径（避免 hash 子目录导致目录桶碎片化）。 */
function resolveLogicalBucketDir(item: JunkItem): { readonly anchorDir: string; readonly candidateDir: string } {
  const { sep, root, segments } = splitPathSegments(item.path);
  const dirSegments = segments.length > 1 ? segments.slice(0, -1) : [];
  if (dirSegments.length === 0) {
    const fallback = root || '.';
    return { anchorDir: fallback, candidateDir: fallback };
  }

  // 浏览器缓存与开发缓存：锚定到缓存根目录（如 ...\Code Cache、...\Cache、...\npm-cache）
  if (item.category === 'browser-cache' || item.category === 'dev-cache') {
    for (let i = 0; i < dirSegments.length; i += 1) {
      const segLower = dirSegments[i].toLowerCase();
      if (CACHE_ANCHOR_SEGMENTS.has(segLower)) {
        // 如果锚点是 _cacache 且上级是 npm-cache，则停在 npm-cache 更直观
        if (segLower === '_cacache' && i > 0 && dirSegments[i - 1].toLowerCase() === 'npm-cache') {
          const anchor = joinSegments(root, dirSegments.slice(0, i), sep);
          return { anchorDir: anchor, candidateDir: anchor };
        }
        const anchor = joinSegments(root, dirSegments.slice(0, i + 1), sep);
        return { anchorDir: anchor, candidateDir: anchor };
      }
    }
    const direct = joinSegments(root, dirSegments, sep);
    return { anchorDir: direct, candidateDir: direct };
  }

  // 临时目录与日志目录：锚定在 Temp/Logs 根，保留一级子目录供后续判断是否折叠
  if (item.category === 'temp' || item.category === 'logs') {
    for (let i = dirSegments.length - 1; i >= 0; i -= 1) {
      const segLower = dirSegments[i].toLowerCase();
      if (TEMP_LOG_ANCHOR_SEGMENTS.has(segLower)) {
        const anchor = joinSegments(root, dirSegments.slice(0, i + 1), sep);
        const candidate = i + 1 < dirSegments.length ? joinSegments(root, dirSegments.slice(0, i + 2), sep) : anchor;
        return { anchorDir: anchor, candidateDir: candidate };
      }
    }
  }

  // 大文件、重复文件或其他目录：按真实父目录分组，便于用户与 AI 识别具体业务目录
  const exactDir = joinSegments(root, dirSegments, sep);
  return { anchorDir: exactDir, candidateDir: exactDir };
}

/** 根据来源与目录路径生成可读的中文桶标题。 */
function describeBucketLabel(category: JunkCategory, source: string, dirPath: string): string {
  const lower = `${source} ${dirPath}`.toLowerCase();
  if (category === 'browser-cache') {
    if (lower.includes('edge')) return 'Microsoft Edge 浏览器缓存';
    if (lower.includes('chrome')) return 'Google Chrome 浏览器缓存';
    if (lower.includes('firefox') || lower.includes('mozilla')) return 'Firefox 浏览器缓存';
    if (lower.includes('brave')) return 'Brave 浏览器缓存';
    return '浏览器缓存目录';
  }
  if (category === 'dev-cache') {
    if (lower.includes('pnpm')) return 'pnpm 包缓存';
    if (lower.includes('npm')) return 'npm 包缓存';
    if (lower.includes('yarn')) return 'Yarn 包缓存';
    if (lower.includes('pip')) return 'Python pip 缓存';
    if (lower.includes('uv')) return 'Python uv 缓存';
    if (lower.includes('nuget')) return 'NuGet 包缓存';
    if (lower.includes('gradle')) return 'Gradle 构建缓存';
    if (lower.includes('vscode') || lower.includes('code')) return 'VS Code 编辑器缓存';
    return '开发包管理器缓存';
  }
  if (category === 'temp') {
    const tail = basenameCompat(dirPath);
    if (tail.toLowerCase() === 'temp' || tail.toLowerCase() === 'tmp') {
      return '用户/系统临时目录 (Temp)';
    }
    return `临时子目录 · ${tail}`;
  }
  if (category === 'logs') {
    if (lower.includes('crash') || lower.includes('wer')) return '系统崩溃转储与错误报告';
    return `日志目录 · ${basenameCompat(dirPath)}`;
  }
  if (category === 'duplicates') {
    return `重复文件集中目录 · ${basenameCompat(dirPath)}`;
  }
  if (lower.includes('downloads') || lower.includes('下载')) {
    return `下载目录大文件 · ${basenameCompat(dirPath)}`;
  }
  if (lower.includes('wechat') || lower.includes('weixin') || lower.includes('tencent')) {
    return `聊天软件缓存/文件目录 · ${basenameCompat(dirPath)}`;
  }
  return `大文件目录 · ${basenameCompat(dirPath)}`;
}

/** 构造单个文件样本。 */
function toBucketSample(item: JunkItem): CleanupBucketSample {
  return {
    path: item.path,
    name: basenameCompat(item.path),
    sizeBytes: item.sizeBytes,
    modifiedAt: item.modifiedAt,
    category: item.category,
    source: item.source,
    ...(item.duplicateGroupId ? { duplicateGroupId: item.duplicateGroupId } : {}),
  };
}

/** 汇总文件列表的扩展名 Top 列表。 */
function buildExtBreakdown(
  items: readonly JunkItem[],
  maxEntries: number = 6,
): readonly { readonly ext: string; readonly count: number; readonly bytes: number }[] {
  const stats = new Map<string, { count: number; bytes: number }>();
  for (const item of items) {
    const ext = extensionOf(item.path);
    const prev = stats.get(ext);
    if (prev) {
      prev.count += 1;
      prev.bytes += item.sizeBytes;
    } else {
      stats.set(ext, { count: 1, bytes: item.sizeBytes });
    }
  }
  return [...stats.entries()]
    .map(([ext, info]) => ({ ext, count: info.count, bytes: info.bytes }))
    .sort((a, b) => b.bytes - a.bytes || b.count - a.count || a.ext.localeCompare(b.ext))
    .slice(0, maxEntries);
}

/** 计算目录桶内文件年龄分布。 */
function computeAgeBreakdown(items: readonly JunkItem[], referenceMs: number): CleanupBucketAgeBreakdown {
  let older30dCount = 0;
  let older30dBytes = 0;
  let days7to30Count = 0;
  let days7to30Bytes = 0;
  let days1to7Count = 0;
  let days1to7Bytes = 0;
  let within24hCount = 0;
  let within24hBytes = 0;

  for (const item of items) {
    const ts = parseTimeMs(item.modifiedAt);
    if (ts === null) {
      // 无法解析时间时保守归入近期区间，避免模型盲目按陈旧文件处理
      within24hCount += 1;
      within24hBytes += item.sizeBytes;
      continue;
    }
    const ageMs = Math.max(0, referenceMs - ts);
    if (ageMs >= 30 * MS_PER_DAY) {
      older30dCount += 1;
      older30dBytes += item.sizeBytes;
    } else if (ageMs >= 7 * MS_PER_DAY) {
      days7to30Count += 1;
      days7to30Bytes += item.sizeBytes;
    } else if (ageMs >= MS_PER_DAY) {
      days1to7Count += 1;
      days1to7Bytes += item.sizeBytes;
    } else {
      within24hCount += 1;
      within24hBytes += item.sizeBytes;
    }
  }

  return {
    older30dCount,
    older30dBytes,
    days7to30Count,
    days7to30Bytes,
    days1to7Count,
    days1to7Bytes,
    within24hCount,
    within24hBytes,
  };
}

/** 为目录桶提炼面向 DeepSeek 审查的重点提示标签。 */
function buildBucketFocusHints(
  category: JunkCategory,
  dirPath: string,
  ageBreakdown: CleanupBucketAgeBreakdown,
  topExts: readonly { readonly ext: string; readonly count: number; readonly bytes: number }[],
): readonly string[] {
  const hints: string[] = [];
  if ((category === 'temp' || category === 'logs') && ageBreakdown.within24hCount > 0) {
    hints.push(`含 ${ageBreakdown.within24hCount} 个 24h 内文件（可能正被占用，建议 ageFilter=older-than-24h）`);
  }
  if (category === 'browser-cache') {
    hints.push('浏览器纯缓存目录（不含书签/Cookies/登录密码）');
  }
  if (category === 'dev-cache') {
    hints.push('开发工具缓存（清理安全，但下次安装或构建会重新下载/编译）');
  }
  if (category === 'duplicates') {
    hints.push('重复文件目录，需结合重复组核对并至少保留 1 份原件');
  }
  if (topExts.some((entry) => INSTALLER_OR_ARCHIVE_EXTS.has(entry.ext))) {
    hints.push('包含安装包或压缩归档（.exe/.msi/.iso/.zip 等），需核对是否仍需保留');
  }
  if (topExts.some((entry) => SENSITIVE_OR_DATA_EXTS.has(entry.ext))) {
    hints.push('包含数据库/备份/转储类扩展名，建议先 inspect_bucket 下钻审查');
  }
  const lowerDir = dirPath.toLowerCase();
  if (lowerDir.includes('wechat') || lowerDir.includes('weixin') || lowerDir.includes('tencent')) {
    hints.push('涉及社交软件目录：仅可清理纯 Cache，严禁清理 Msg/File/聊天记录');
  }
  return hints;
}

/**
 * 按年龄过滤策略筛选目录桶内的文件条目。
 *
 * @param items - 桶内全部真实扫描条目。
 * @param ageFilter - 年龄过滤策略（`all` / `older-than-24h` / `older-than-7d` / `older-than-30d`）。
 * @param referenceMs - 参考时间戳（毫秒），默认取当前时间。
 * @returns 满足年龄门槛的条目子集。
 */
export function filterBucketItemsByAge(
  items: readonly JunkItem[],
  ageFilter: CleanupAgeFilter,
  referenceMs: number = Date.now(),
): readonly JunkItem[] {
  if (ageFilter === 'all') return items;
  const minAgeMs =
    ageFilter === 'older-than-24h' ? MS_PER_DAY : ageFilter === 'older-than-7d' ? 7 * MS_PER_DAY : 30 * MS_PER_DAY;
  return items.filter((item) => {
    const ts = parseTimeMs(item.modifiedAt);
    if (ts === null) return false;
    return referenceMs - ts >= minAgeMs;
  });
}

/**
 * 将全量只读扫描报告聚合成紧凑的热点目录索引与总览。
 *
 * 无论扫描报告含 100 条还是 50,000 条文件，生成的 `overview` 体积始终受控，
 * 服务端通过 `bucketItems` 保留全量真实路径映射，避免整包 POST 或撑爆模型上下文。
 *
 * @param report - 只读垃圾扫描报告。
 * @param options - 可选参考时间与桶数量上限。
 * @returns 含紧凑总览与全量桶索引的 {@link CleanupHotspotIndex}。
 */
export function buildCleanupHotspots(
  report: JunkScanReport,
  options: BuildCleanupHotspotsOptions = {},
): CleanupHotspotIndex {
  const referenceMs = options.nowMs ?? parseTimeMs(report.scannedAt) ?? Date.now();
  const maxBuckets = Math.max(1, options.maxBuckets ?? DEFAULT_MAX_OVERVIEW_BUCKETS);

  // 第一阶段：按 (category, source, anchorDir) → candidateDir 粗分，必要时折叠零散小目录防桶爆炸
  interface CandidateGroup {
    readonly category: JunkCategory;
    readonly source: string;
    readonly anchorDir: string;
    readonly dirPath: string;
    items: JunkItem[];
    totalBytes: number;
  }

  const byAnchor = new Map<string, Map<string, CandidateGroup>>();
  for (const item of report.items) {
    const { anchorDir, candidateDir } = resolveLogicalBucketDir(item);
    const anchorKey = `${item.category}\0${item.source}\0${anchorDir.toLowerCase()}`;
    let subMap = byAnchor.get(anchorKey);
    if (!subMap) {
      subMap = new Map<string, CandidateGroup>();
      byAnchor.set(anchorKey, subMap);
    }
    const candKey = candidateDir.toLowerCase();
    let group = subMap.get(candKey);
    if (!group) {
      group = {
        category: item.category,
        source: item.source,
        anchorDir,
        dirPath: candidateDir,
        items: [],
        totalBytes: 0,
      };
      subMap.set(candKey, group);
    }
    group.items.push(item);
    group.totalBytes += item.sizeBytes;
  }

  const finalizedGroups: CandidateGroup[] = [];
  for (const subMap of byAnchor.values()) {
    const groups = [...subMap.values()];
    if (groups.length <= MAX_SUBDIRS_BEFORE_FOLD) {
      finalizedGroups.push(...groups);
      continue;
    }
    // 子目录过多时，把大子目录单独保留，其余零散小目录折叠回 anchorDir
    const kept: CandidateGroup[] = [];
    let anchorBucket: CandidateGroup | null = null;
    for (const grp of groups) {
      const isAnchor = grp.dirPath.toLowerCase() === grp.anchorDir.toLowerCase();
      const isNotableSubdir =
        !isAnchor && (grp.totalBytes >= TINY_SUBDIR_FOLD_BYTES || grp.items.length >= TINY_SUBDIR_FOLD_ITEMS);
      if (isNotableSubdir) {
        kept.push(grp);
      } else {
        if (!anchorBucket) {
          anchorBucket = {
            category: grp.category,
            source: grp.source,
            anchorDir: grp.anchorDir,
            dirPath: grp.anchorDir,
            items: [],
            totalBytes: 0,
          };
        }
        anchorBucket.items.push(...grp.items);
        anchorBucket.totalBytes += grp.totalBytes;
      }
    }
    if (anchorBucket && anchorBucket.items.length > 0) kept.push(anchorBucket);
    finalizedGroups.push(...kept);
  }

  // 按总字节数降序排序，保证空间大户始终排在最前面（b1, b2, ...）
  finalizedGroups.sort(
    (left, right) =>
      right.totalBytes - left.totalBytes ||
      right.items.length - left.items.length ||
      left.dirPath.localeCompare(right.dirPath),
  );

  const bucketItems = new Map<string, readonly JunkItem[]>();
  const bucketById = new Map<string, CleanupBucketSummary>();
  const allSummaries: CleanupBucketSummary[] = [];

  for (let i = 0; i < finalizedGroups.length; i += 1) {
    const grp = finalizedGroups[i];
    const bucketId = `b${i + 1}`;
    const sortedItems = [...grp.items].sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path));
    const ageBreakdown = computeAgeBreakdown(sortedItems, referenceMs);
    const topExtensions = buildExtBreakdown(sortedItems, 5);
    const sampleItems = sortedItems.slice(0, DEFAULT_SAMPLES_PER_BUCKET).map(toBucketSample);
    const focusHints = buildBucketFocusHints(grp.category, grp.dirPath, ageBreakdown, topExtensions);

    const summary: CleanupBucketSummary = {
      bucketId,
      dirPath: grp.dirPath,
      label: describeBucketLabel(grp.category, grp.source, grp.dirPath),
      category: grp.category,
      source: grp.source,
      itemCount: sortedItems.length,
      totalBytes: grp.totalBytes,
      ageBreakdown,
      topExtensions,
      sampleItems,
      focusHints,
    };

    bucketItems.set(bucketId, sortedItems);
    bucketById.set(bucketId, summary);
    allSummaries.push(summary);
  }

  const topLargeFiles = [...report.items]
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path))
    .slice(0, DEFAULT_TOP_LARGE_FILES)
    .map(toBucketSample);

  const totalWastedBytes = report.duplicateGroups.reduce((sum, group) => sum + group.wastedBytes, 0);
  const topGroups = [...report.duplicateGroups]
    .sort((a, b) => b.wastedBytes - a.wastedBytes || b.sizeBytes - a.sizeBytes)
    .slice(0, DEFAULT_TOP_DUPLICATE_GROUPS)
    .map((group) => ({
      hash: group.hash,
      sizeBytes: group.sizeBytes,
      wastedBytes: group.wastedBytes,
      count: group.files.length,
      samplePaths: group.files.slice(0, 4).map((f) => f.path),
    }));

  const detectedFocusAreas: string[] = [];
  for (const cat of report.categories) {
    if (cat.itemCount <= 0) continue;
    if (cat.category === 'temp') detectedFocusAreas.push('系统/用户临时目录（建议优先区分 24h 内活跃文件与陈旧残留）');
    else if (cat.category === 'browser-cache')
      detectedFocusAreas.push('浏览器纯缓存（Cache/Code Cache/GPUCache，安全可重建）');
    else if (cat.category === 'dev-cache')
      detectedFocusAreas.push('开发包管理器缓存（npm/pnpm/pip/uv 等，按使用频率权衡）');
    else if (cat.category === 'logs') detectedFocusAreas.push('旧日志与崩溃转储文件（WER/CrashDumps/旧 log）');
    else if (cat.category === 'large-files')
      detectedFocusAreas.push('大文件热点（需下钻核对安装包/镜像/视频等避免误删）');
    else if (cat.category === 'duplicates') detectedFocusAreas.push('重复文件副本（须至少保留 1 份原始副本）');
  }

  const overview: CleanupHotspotOverview = {
    scannedAt: report.scannedAt,
    totalItems: report.items.length,
    totalBytes: report.totalBytes,
    bucketCount: allSummaries.length,
    categories: report.categories,
    buckets: allSummaries.slice(0, maxBuckets),
    topLargeFiles,
    duplicateSummary: {
      groupCount: report.duplicateGroups.length,
      totalWastedBytes,
      topGroups,
    },
    detectedFocusAreas,
  };

  return {
    overview,
    bucketItems,
    bucketById,
  };
}

/**
 * 按需只读下钻检查单个目录桶或目录前缀内的文件明细（带分页、排序与扩展名统计）。
 *
 * @param index - 由 {@link buildCleanupHotspots} 生成的热点索引。
 * @param options - 桶 ID、目录前缀、扩展名/体积过滤与分页参数。
 * @returns 紧凑的下钻明细结果（单次最多 50 条）。
 */
export function inspectCleanupBucket(
  index: CleanupHotspotIndex,
  options: InspectCleanupBucketOptions,
): InspectCleanupBucketResult {
  const limit = Math.max(1, Math.min(MAX_INSPECT_LIMIT, Math.trunc(options.limit ?? DEFAULT_INSPECT_LIMIT)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const sortBy = options.sortBy ?? 'size';
  const normalizedExt = options.ext?.trim()
    ? options.ext.trim().startsWith('.')
      ? options.ext.trim().toLowerCase()
      : `.${options.ext.trim().toLowerCase()}`
    : undefined;
  const minBytes = options.minBytes !== undefined && options.minBytes > 0 ? options.minBytes : 0;

  let bucket: CleanupBucketSummary | undefined;
  let pool: readonly JunkItem[] = [];

  if (options.bucketId?.trim()) {
    const id = options.bucketId.trim();
    bucket = index.bucketById.get(id);
    pool = index.bucketItems.get(id) ?? [];
  } else if (options.dirPrefix?.trim()) {
    const prefix = path.normalize(options.dirPrefix.trim()).toLowerCase();
    const matched: JunkItem[] = [];
    for (const items of index.bucketItems.values()) {
      for (const item of items) {
        const dir = path.normalize(dirnameCompat(item.path)).toLowerCase();
        if (dir === prefix || dir.startsWith(prefix)) {
          matched.push(item);
        }
      }
    }
    pool = matched;
  }

  let filtered = pool.filter((item) => {
    if (minBytes > 0 && item.sizeBytes < minBytes) return false;
    if (normalizedExt && extensionOf(item.path) !== normalizedExt) return false;
    return true;
  });

  filtered = [...filtered].sort((a, b) => {
    if (sortBy === 'newest') {
      return (parseTimeMs(b.modifiedAt) ?? 0) - (parseTimeMs(a.modifiedAt) ?? 0) || b.sizeBytes - a.sizeBytes;
    }
    if (sortBy === 'oldest') {
      return (
        (parseTimeMs(a.modifiedAt) ?? Number.MAX_SAFE_INTEGER) -
          (parseTimeMs(b.modifiedAt) ?? Number.MAX_SAFE_INTEGER) || b.sizeBytes - a.sizeBytes
      );
    }
    return b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path);
  });

  const totalMatchedBytes = filtered.reduce((sum, item) => sum + item.sizeBytes, 0);
  const page = filtered.slice(offset, offset + limit).map(toBucketSample);

  return {
    ...(bucket ? { bucket } : {}),
    totalMatched: filtered.length,
    totalMatchedBytes,
    returnedCount: page.length,
    offset,
    extBreakdown: buildExtBreakdown(filtered, 8),
    items: page,
  };
}

/**
 * 分页下钻查询扫描报告中的重复文件组（供 DeepSeek 逐组确认应保留哪份原件）。
 *
 * @param report - 只读垃圾扫描报告。
 * @param options - 分页与最小冗余体积过滤参数。
 * @returns 紧凑的重复文件组明细。
 */
export function listCleanupDuplicates(
  report: JunkScanReport,
  options: ListCleanupDuplicatesOptions = {},
): ListCleanupDuplicatesResult {
  const limit = Math.max(1, Math.min(20, Math.trunc(options.limit ?? 10)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const minWasted = options.minWastedBytes !== undefined && options.minWastedBytes > 0 ? options.minWastedBytes : 0;

  const filtered = [...report.duplicateGroups]
    .filter((group) => group.wastedBytes >= minWasted)
    .sort((a, b) => b.wastedBytes - a.wastedBytes || b.sizeBytes - a.sizeBytes);

  const totalWastedBytes = filtered.reduce((sum, group) => sum + group.wastedBytes, 0);
  const slice = filtered.slice(offset, offset + limit).map((group) => ({
    hash: group.hash,
    sizeBytes: group.sizeBytes,
    wastedBytes: group.wastedBytes,
    files: group.files.map((file) => ({
      path: file.path,
      modifiedAt: file.modifiedAt,
      sizeBytes: file.sizeBytes,
    })),
  }));

  return {
    totalGroups: filtered.length,
    totalWastedBytes,
    returnedCount: slice.length,
    offset,
    groups: slice,
  };
}
