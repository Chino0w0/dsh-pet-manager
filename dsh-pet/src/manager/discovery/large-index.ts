/** 大文件候选发现：验证索引窗口，生成不携带操作权限的相对路径清单。 */
import path from 'node:path';
import { withinRoot } from './metadata.ts';
import { bounded, type DiscoveryOptions, type DiscoveryResult } from './walk.ts';

/** 调用者选定的本机根；阈值为逻辑文件长度，不代表潜在释放量。 */
export interface LargeFileRequest {
  rootDir: string;
  minBytes?: number;
  limit?: number;
  signal?: AbortSignal;
}
/** 已解析的索引行；大小未知不能作为排序证据。 */
export interface RankedRow {
  path: string;
  size: number;
}
/** 排序探针读取同范围的两个方向；相同响应、缺少大小或方向错误均不信任。 */
export function validateRankedWindows(
  root: string,
  descending: readonly RankedRow[],
  ascending: readonly RankedRow[],
  limit: number,
) {
  const ordered = (rows: readonly RankedRow[], direction: number) =>
    rows.every(
      (row, i) =>
        withinRoot(root, row.path) &&
        Number.isSafeInteger(row.size) &&
        row.size >= 0 &&
        (i === 0 || (row.size - rows[i - 1].size) * direction >= 0),
    );
  if (
    !descending.length ||
    descending.length > limit ||
    !ascending.length ||
    ascending.length > 2 ||
    !ordered(descending, -1) ||
    !ordered(ascending, 1) ||
    ascending[0].size >= descending[0].size
  )
    throw new Error('无法验证限定范围的大小排序');
}
/** 扫描后再次对照本机元数据，索引过期、文件已替换或大小乱序不作为经验证窗口。 */
export function validateRankedMetadata(found: DiscoveryResult, rows: readonly RankedRow[], ascending = false) {
  const sizes = new Map(rows.map((row) => [row.path, row.size]));
  if (
    !found.entries.length ||
    found.entries.some(
      (entry, i) =>
        entry.isDirectory ||
        sizes.get(entry.path) !== entry.sizeBytes ||
        (i > 0 && (entry.sizeBytes - found.entries[i - 1].sizeBytes) * (ascending ? -1 : 1) > 0),
    )
  )
    throw new Error('排序索引与本机元数据不符');
}
/** 固定小窗口复核元数据；原生回退继续使用独立的工作预算。 */
export async function listLargeCandidates(
  request: LargeFileRequest,
  discoverRanked: (root: string, settings: DiscoveryOptions, window: number) => Promise<DiscoveryResult>,
) {
  const min = bounded(request.minBytes, 50 * 1024 * 1024, Number.MAX_SAFE_INTEGER, 0);
  const limit = bounded(request.limit, 20, 100);
  const found = await discoverRanked(
    request.rootDir,
    { maxVisited: 4096, maxMetadataReads: 8192, timeoutMs: 6000, signal: request.signal },
    Math.min(256, Math.max(8, limit * 2)),
  );
  const { coverage } = found;
  const root = found.rootDir;
  const matches = found.entries
    .filter((e) => !!root && withinRoot(root, e.path) && !e.isDirectory && e.sizeBytes >= min)
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path));
  if (matches.length > limit) {
    coverage.truncated = true;
    if (!coverage.reasons.includes('result-limit')) coverage.reasons.push('result-limit');
  }
  const partial = coverage.source !== 'native' || coverage.truncated;
  const explanation = [
    found.fallbackReason,
    coverage.source === 'native' ? '按本机元数据降序列出。' : '仅覆盖已经索引并在本机核实的大小降序候选。',
    partial ? '仅部分覆盖。' : undefined,
    '文件长度不等于可释放容量；不是容量基线或删除授权。',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    backend: coverage.source,
    coverage,
    partial,
    explanation,
    items: matches
      .slice(0, limit)
      .map((e) => ({ relativePath: path.relative(root!, e.path), sizeBytes: e.sizeBytes, modifiedAt: e.modifiedAt })),
  };
}
