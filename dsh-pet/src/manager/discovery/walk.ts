/** 有界的本机元数据发现；索引只交付候选路径，所有候选使用相同的授权与身份复核。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkedRoot, localPath, readMetadata, withinRoot, type MetadataEntry } from './metadata.ts';

/** 返回项数以外的独立工作预算；未传或非法数值不能取消硬上限。 */
export interface DiscoveryOptions {
  maxDepth?: number;
  maxVisited?: number;
  maxMetadataReads?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  isProtectedPath?: (p: string) => boolean;
}
/** 仅描述本次扫描覆盖的范围：索引不是磁盘完整性证明。 */
export interface DiscoveryCoverage {
  source: 'native' | 'cli' | 'http';
  visited: number;
  metadataReads: number;
  readBytes: number;
  truncated: boolean;
  reasons: string[];
}
/** 索引和原生遍历统一交付的本机证据。 */
export interface DiscoveryResult {
  /** 经实际目录验证的规范根；根验证超时时没有任何候选。 */
  rootDir?: string;
  entries: MetadataEntry[];
  coverage: DiscoveryCoverage;
  fallbackReason?: string;
}
/** 有限整数预算；非法值拒绝，不允许 NaN 关闭限制。 */
export function bounded(value: number | undefined, otherwise: number, max: number, min = 1) {
  if (value === undefined) return otherwise;
  if (!Number.isSafeInteger(value) || value < min) throw new TypeError('扫描预算无效');
  return Math.min(value, max);
}
/** 以目录条目数（含跳过项）、元数据请求数与时间为上限；索引候选在任何本机 IO 前先裁剪。 */
export async function discover(
  rootDir: string,
  options: DiscoveryOptions = {},
  index?: { paths: readonly string[]; source: 'cli' | 'http'; capped: boolean },
): Promise<DiscoveryResult> {
  const visitedLimit = bounded(options.maxVisited, 10000, 20000),
    readLimit = bounded(options.maxMetadataReads, 20000, 40000),
    depth = bounded(options.maxDepth, 8, 32, 0);
  const timeout = AbortSignal.timeout(bounded(options.timeoutMs, 10000, 60000));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  const coverage: DiscoveryCoverage = {
    source: index?.source ?? 'native',
    visited: 0,
    metadataReads: 1,
    readBytes: 0,
    truncated: false,
    reasons: [],
  };
  let root: string;
  try {
    root = await checkedRoot(rootDir, options.isProtectedPath, signal);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!timeout.aborted) throw error;
    return { entries: [], coverage: { ...coverage, truncated: true, reasons: ['time-budget'] } };
  }
  const blocked = (target: string) => {
    for (let p = target; withinRoot(root, p); p = path.dirname(p)) {
      if (options.isProtectedPath?.(p) || options.isProtectedPath?.(path.join(rootDir, path.relative(root, p))))
        return true;
    }
    return false;
  };
  const entries: MetadataEntry[] = [];
  const identities = new Set<string>();
  const skipped = (reason: string) => {
    coverage.truncated = true;
    if (!coverage.reasons.includes(reason)) coverage.reasons.push(reason);
  };
  const stop = () => {
    options.signal?.throwIfAborted();
    if (timeout.aborted) {
      skipped('time-budget');
      return true;
    }
    if (coverage.visited >= visitedLimit) {
      skipped('visited-budget');
      return true;
    }
    if (coverage.metadataReads >= readLimit) {
      skipped('metadata-budget');
      return true;
    }
    return false;
  };
  const accept = async (raw: string) => {
    coverage.visited++;
    try {
      const target = localPath(raw);
      if (!withinRoot(root, target) || blocked(target)) {
        skipped('scope-filtered');
        return;
      }
      const level = path.relative(root, target).split(path.sep).length - 1;
      if (level > depth) {
        skipped('depth-limit');
        return;
      }
      coverage.metadataReads++;
      const entry = await readMetadata(target, signal);
      if (!withinRoot(root, entry.path) || blocked(entry.path)) {
        skipped('scope-filtered');
        return;
      }
      const key = entry.identity.dev + ':' + entry.identity.ino;
      if (identities.has(key)) return;
      identities.add(key);
      entries.push(entry);
      return entry;
    } catch {
      options.signal?.throwIfAborted();
      skipped(timeout.aborted ? 'time-budget' : 'unsafe-or-inaccessible');
      return;
    }
  };
  if (index) {
    if (index.capped) skipped('index-limit');
    for (const target of index.paths) {
      if (stop()) break;
      await accept(target);
    }
    return { rootDir: root, entries, coverage };
  }
  const dirs = [root];
  for (let cursor = 0; cursor < dirs.length && !stop(); cursor++) {
    const dir = dirs[cursor];
    try {
      coverage.metadataReads++;
      await checkedRoot(dir, options.isProtectedPath, signal);
      const handle = await fs.opendir(dir, { bufferSize: 1 });
      try {
        while (!stop()) {
          const item = await handle.read();
          if (!item) break;
          const entry = await accept(path.join(dir, item.name));
          if (entry?.isDirectory) {
            if (path.relative(root, entry.path).split(path.sep).length <= depth) dirs.push(entry.path);
            else skipped('depth-limit');
          }
        }
      } finally {
        await handle.close();
      }
    } catch {
      options.signal?.throwIfAborted();
      skipped(timeout.aborted ? 'time-budget' : 'unsafe-or-inaccessible');
    }
  }
  return { rootDir: root, entries, coverage };
}
