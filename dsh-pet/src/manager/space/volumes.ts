/**
 * 卷视图仅针对账本位置与已有基线的根，不查找磁盘或挂载点。
 * 从元数据的设备号归组；路径前缀或盘符不证明属于同一设备。
 * 容量只在短期缓存失效时按已知位置查询，不枚举目录，不将不同卷的数值相加。
 */
import { lstat, realpath, stat, statfs } from 'node:fs/promises';
import { dirname, parse, relative } from 'node:path';
import type { SpaceRoot } from './ledger.ts';

/** 单卷容量读数带独立时间，失败时保留原读数时间或返回 null。 */
export interface VolumeCapacity {
  readonly path: string;
  readonly totalBytes: number;
  readonly freeBytes: number;
  readonly checkedAtMs: number;
}
/** 条件候选来自实际清理预览；没有证据为 null，不是估算为零。 */
export interface VolumeSummary {
  volumeId: string;
  label: string;
  capacity: VolumeCapacity | null;
  rootIds: string[];
  verifiedFreedBytes: number;
  potentialBytes: number | null;
}
/** 已有基线设备号是归组依据，空根与旧版无身份的根不冒认某个卷。 */
export function rootVolumeId(root: SpaceRoot) {
  const dev = root.baseline?.directoryId?.split(':')[0];
  return dev && /^[0-9]+$/.test(dev) ? 'vol-' + dev : null;
}
async function readCapacity(path: string, now: () => number) {
  const fs = await statfs(path);
  return { path, totalBytes: fs.blocks * fs.bsize, freeBytes: fs.bavail * fs.bsize, checkedAtMs: now() };
}
/** 仅账本目录可能尚未创建；只向上找到第一个存在的位置，不枚举路径。 */
async function defaultLocation(path: string): Promise<{ path: string; device: string }> {
  try {
    return { path, device: (await stat(path, { bigint: true })).dev.toString() };
  } catch (error) {
    const parent = dirname(path);
    if (parent === path || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return defaultLocation(parent);
  }
}
/** 创建有界的逐卷容量缓存；离线/被重新挂载的卷不会借用另一个卷的容量。 */
export function createVolumeView(ledgerPath: string, now: () => number, probe: typeof readCapacity = readCapacity) {
  const cache = new Map<string, { last: VolumeCapacity | null; attempt: number }>();
  let home: Awaited<ReturnType<typeof defaultLocation>> | null = null;
  function label(path: string) {
    return process.platform === 'win32' ? parse(path).root : path;
  }
  async function observe(id: string, path: string, expected: string | null) {
    const stored = cache.get(id);
    const age = stored ? now() - stored.attempt : Infinity;
    if (stored && age >= 0 && age < 30_000) return stored.last;
    let last = stored?.last ?? null;
    try {
      if (expected !== null) {
        if (
          relative(await realpath(path), path) !== '' ||
          (await lstat(path, { bigint: true })).dev.toString() !== expected
        )
          throw new Error('卷身份已变化');
      }
      const read = await probe(path, now);
      last = { ...read, path: label(path) };
    } catch {
      /* 过期容量只能保留原时间，不能附上本次查询时间。 */
    }
    cache.set(id, { attempt: now(), last });
    return last;
  }
  return async function read(roots: readonly SpaceRoot[], potentials: ReadonlyMap<string, number>) {
    if (!home) {
      try {
        home = await defaultLocation(dirname(ledgerPath));
      } catch {
        /* 默认卷不可查询时仍可显示账本内的历史范围。 */
      }
    }
    const defaultId = home ? 'vol-' + home.device : 'ledger-volume';
    const groups = new Map<string, { path: string; device: string | null; rootIds: string[] }>();
    groups.set(defaultId, { path: home?.path ?? dirname(ledgerPath), device: home?.device ?? null, rootIds: [] });
    for (const root of roots) {
      const id = rootVolumeId(root);
      if (!id) continue;
      const entry = groups.get(id) ?? { path: root.rootDir, device: id.slice(4), rootIds: [] };
      entry.rootIds.push(root.rootId);
      groups.set(id, entry);
    }
    for (const key of cache.keys()) if (!groups.has(key)) cache.delete(key);
    const volumes = await Promise.all(
      [...groups.entries()].map(async ([volumeId, group]): Promise<VolumeSummary> => {
        const estimate = group.device === null ? null : (potentials.get(group.device) ?? null);
        return {
          volumeId,
          label: label(group.path),
          capacity: group.device === null ? null : await observe(volumeId, group.path, group.device),
          rootIds: group.rootIds,
          verifiedFreedBytes: 0,
          potentialBytes: estimate !== null && Number.isSafeInteger(estimate) && estimate >= 0 ? estimate : null,
        };
      }),
    );
    return { defaultId, volumes };
  };
}
