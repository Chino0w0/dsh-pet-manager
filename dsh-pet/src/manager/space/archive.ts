/**
 * 归档服务只接受特定基线的榜单行，显式选择另一个已授权目录。
 * 预览不读内容，不创建文件；确认令牌仅驻内存、单次、限时，执行期间可取消。
 * 归档副本不代表源卷可释放空间，本服务无移除源文件的能力。
 * @module dsh-pet/src/manager/space/archive
 */
import { randomUUID } from 'node:crypto';
import { lstat, realpath, statfs } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { verifiedCopy } from './archive-copy.ts';
import { fileRevision, nodeIdentity } from './archive-identity.ts';
import type { SpaceRoot } from './ledger.ts';
import type { SpaceFreshness } from './snapshot.ts';
import { checkSpaceRoot, samePath, SpaceInputError } from './traverse.ts';

const PREVIEW_MS = 120_000,
  COPY_TIMEOUT_MS = 300_000,
  MAX_ARCHIVE_BYTES = 8 * 1024 ** 3,
  RESERVE_BYTES = 64 * 1024 ** 2;
/** 版本及行号共同构成固定文件 ID，不能用任意文件路径替代。 */
export interface ArchiveSelection {
  readonly rootId: string;
  readonly baselineId: string;
  readonly row: number;
  readonly destinationRootId: string;
}
/** 表明复制成本与两卷关系，不把副本的字节数记为源卷收益。 */
export interface ArchivePreview {
  readonly previewId: string;
  readonly expiresAtMs: number;
  readonly sourceRelativePath: string;
  readonly destinationRootDir: string;
  readonly destinationName: string;
  readonly crossVolume: boolean;
  readonly bytes: number;
  readonly freeBytes: number;
  readonly reserveBytes: number;
  readonly maxBytes: number;
  readonly releasedBytes: 0;
}
type RootView = SpaceRoot & { freshness: SpaceFreshness };
async function freeSpace(dir: string) {
  const volume = await statfs(dir, { bigint: true });
  return Number(volume.bavail * volume.bsize);
}
/** 仅由主空间服务注入授权真源、时钟与测试替身。 */
export interface ArchiveOptions {
  readonly root: (id: string) => RootView;
  readonly now: () => number;
  readonly protect: (path: string) => boolean;
  readonly free?: typeof freeSpace;
  readonly copy?: typeof verifiedCopy;
}
async function requireAbsent(path: string) {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new SpaceInputError('归档目标已存在，不会覆盖；请选择其他授权目录。');
}
async function resolveSelection(selection: ArchiveSelection, options: ArchiveOptions) {
  const from = options.root(selection.rootId),
    to = options.root(selection.destinationRootId);
  if (from.rootId === to.rootId || to.ignored || !to.baseline)
    throw new SpaceInputError('请选择另一个已授权、未忽略且有基线的目标目录。');
  if (from.freshness !== 'fresh' || from.baseline?.baselineId !== selection.baselineId)
    throw new SpaceInputError('源基线已失效；请重新核对目录并选择当前文件。');
  const row = from.baseline.largeFiles[selection.row - 1];
  if (!Number.isInteger(selection.row) || !row?.revision)
    throw new SpaceInputError('本期未找到可验证的榜单行，请重新核对。');
  if (row.sizeBytes > MAX_ARCHIVE_BYTES) throw new SpaceInputError('单次副本超过 8 GiB 安全预算。');
  const dir = await checkSpaceRoot(to.rootDir, options.protect);
  await checkSpaceRoot(from.rootDir, options.protect);
  const source = resolve(from.rootDir, row.relativePath),
    suffix = relative(from.rootDir, source);
  const target = join(dir, basename(source));
  if (
    !suffix ||
    suffix === '..' ||
    suffix.startsWith('..' + sep) ||
    isAbsolute(suffix) ||
    options.protect(source) ||
    options.protect(target) ||
    !samePath(await realpath(source), source)
  )
    throw new SpaceInputError('文件越出授权范围或经过链接。');
  const original = await lstat(source, { bigint: true });
  const dest = await lstat(dir, { bigint: true });
  if (
    nodeIdentity(dest) !== to.baseline.directoryId ||
    nodeIdentity(await lstat(from.rootDir, { bigint: true })) !== from.baseline.directoryId
  )
    throw new SpaceInputError('授权目录身份已变化，请重新核对目录。');
  if (
    !original.isFile() ||
    original.nlink !== 1n ||
    original.ino === 0n ||
    dest.ino === 0n ||
    fileRevision(original) !== row.revision ||
    Number(original.size) !== row.sizeBytes
  )
    throw new SpaceInputError('原文件身份或版本已变化，请重新核对。');
  return {
    source,
    target,
    directoryId: nodeIdentity(dest),
    revision: row.revision,
    bytes: row.sizeBytes,
    crossVolume: original.dev !== dest.dev,
    relativePath: row.relativePath,
    dir,
  };
}
/** 建立短期单次确认，并将复制工作委派给只读源的校验适配器。 */
export function createArchiveService(options: ArchiveOptions) {
  const previews = new Map<
    string,
    { selection: ArchiveSelection; directoryId: string; revision: string; expiresAtMs: number }
  >();
  let active: { id: string; controller: AbortController } | null = null,
    disposed = false;
  function live() {
    if (disposed) throw new SpaceInputError('归档服务已关闭。');
  }
  async function capacity(dir: string, bytes: number) {
    const free = await (options.free ?? freeSpace)(dir);
    if (!Number.isFinite(free) || free < bytes + RESERVE_BYTES)
      throw new SpaceInputError('目标卷空间不足：需容纳完整副本，并额外保留 64 MiB。');
    return free;
  }
  return {
    async preview(selection: ArchiveSelection): Promise<ArchivePreview> {
      live();
      const src = await resolveSelection(selection, options);
      await requireAbsent(src.target);
      const freeBytes = await capacity(src.dir, src.bytes);
      live();
      for (const [id, record] of previews) if (record.expiresAtMs <= options.now()) previews.delete(id);
      if (previews.size >= 16) previews.delete(previews.keys().next().value!);
      const previewId = randomUUID(),
        expiresAtMs = options.now() + PREVIEW_MS;
      previews.set(previewId, {
        selection: { ...selection },
        directoryId: src.directoryId,
        revision: src.revision,
        expiresAtMs,
      });
      return {
        previewId,
        expiresAtMs,
        sourceRelativePath: src.relativePath,
        destinationRootDir: src.dir,
        destinationName: basename(src.target),
        crossVolume: src.crossVolume,
        bytes: src.bytes,
        freeBytes,
        reserveBytes: RESERVE_BYTES,
        maxBytes: MAX_ARCHIVE_BYTES,
        releasedBytes: 0,
      };
    },
    async execute(id: string, confirmed: boolean, signal?: AbortSignal) {
      live();
      if (confirmed !== true) throw new SpaceInputError('请先核对归档预览并明确确认。');
      if (active) throw new SpaceInputError('已有副本正在归档，请稍后再试。');
      const preview = previews.get(id);
      previews.delete(id);
      if (!preview || preview.expiresAtMs <= options.now()) throw new SpaceInputError('归档预览已过期或已使用。');
      const controller = new AbortController();
      active = { id, controller };
      const deadline = AbortSignal.timeout(COPY_TIMEOUT_MS);
      const combined = AbortSignal.any([controller.signal, deadline, ...(signal ? [signal] : [])]);
      try {
        const src = await resolveSelection(preview.selection, options);
        const check = (candidate: typeof src) => {
          if (candidate.revision !== preview.revision || candidate.directoryId !== preview.directoryId)
            throw new SpaceInputError('源或目标身份与预览不一致。');
        };
        check(src);
        await requireAbsent(src.target);
        await capacity(src.dir, src.bytes);
        combined.throwIfAborted();
        const receipt = await (options.copy ?? verifiedCopy)({
          ...src,
          signal: combined,
          recheck: async () => {
            check(await resolveSelection(preview.selection, options));
          },
        });
        return {
          ...receipt,
          previewId: id,
          destinationName: basename(src.target),
          destinationRootDir: src.dir,
          crossVolume: src.crossVolume,
          message: '已校验归档副本，原件保留。未释放源卷空间。',
        };
      } catch (error) {
        if (combined.aborted) throw new SpaceInputError('归档已取消或超时，原件保留。');
        throw error;
      } finally {
        active = null;
      }
    },
    cancel(id: string) {
      previews.delete(id);
      if (active?.id === id) active.controller.abort();
    },
    dispose() {
      disposed = true;
      previews.clear();
      active?.controller.abort();
    },
  };
}
