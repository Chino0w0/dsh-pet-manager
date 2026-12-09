/** 有界归档复制：源只读，目标同卷临时文件经回读 SHA-256 验证后以不覆盖硬链接发布。 */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileRevision, nodeIdentity } from './archive-identity.ts';
import { samePath, SpaceInputError } from './traverse.ts';

/** 归档输入来自已校验的内存预览，浏览器不能直接提交两个路径。 */
export interface VerifiedCopy {
  readonly source: string;
  readonly target: string;
  readonly revision: string;
  readonly directoryId: string;
  readonly bytes: number;
  readonly signal: AbortSignal;
  readonly recheck: () => Promise<void>;
}
async function checkedDirectory(copy: VerifiedCopy) {
  const dir = dirname(copy.target);
  if (!samePath(await realpath(dir), dir) || nodeIdentity(await lstat(dir, { bigint: true })) !== copy.directoryId)
    throw new SpaceInputError('归档目标目录身份已变化。');
}
async function checkedSource(handle: FileHandle, copy: VerifiedCopy) {
  const stat = await handle.stat({ bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || fileRevision(stat) !== copy.revision)
    throw new SpaceInputError('原文件已变化或不是独立的普通文件。');
}
async function digestOrCopy(input: FileHandle, copy: VerifiedCopy, output?: FileHandle) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(512 * 1024);
  let offset = 0;
  while (offset < copy.bytes) {
    copy.signal.throwIfAborted();
    const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, copy.bytes - offset), offset);
    if (!bytesRead) throw new SpaceInputError('文件长度已变化，未发布归档。');
    hash.update(buffer.subarray(0, bytesRead));
    if (output) {
      let written = 0;
      while (written < bytesRead) {
        copy.signal.throwIfAborted();
        const chunk = await output.write(buffer, written, bytesRead - written, offset + written);
        if (!chunk.bytesWritten) throw new Error('归档写入未前进');
        written += chunk.bytesWritten;
      }
    }
    offset += bytesRead;
  }
  return hash.digest('hex');
}
/** 取消和失败均不移动源；仅尝试清理仍属于本请求的临时文件。 */
export async function verifiedCopy(copy: VerifiedCopy) {
  copy.signal.throwIfAborted();
  await checkedDirectory(copy);
  const source = await open(copy.source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const stage = join(dirname(copy.target), '.dsh-archive-' + randomUUID() + '.partial');
  let staged: FileHandle | undefined;
  let stageId: string | undefined;
  try {
    await checkedSource(source, copy);
    await copy.recheck();
    copy.signal.throwIfAborted();
    staged = await open(stage, 'wx+', 0o600);
    stageId = nodeIdentity(await staged.stat({ bigint: true }));
    const expected = await digestOrCopy(source, copy, staged);
    await staged.sync();
    const actual = await digestOrCopy(staged, copy);
    if (actual !== expected || (await staged.stat({ bigint: true })).size !== BigInt(copy.bytes))
      throw new SpaceInputError('副本校验不一致，未发布归档。');
    await checkedSource(source, copy);
    await copy.recheck();
    await checkedDirectory(copy);
    if (nodeIdentity(await lstat(stage, { bigint: true })) !== stageId)
      throw new SpaceInputError('临时副本身份已变化。');
    copy.signal.throwIfAborted();
    // rename 在目标已存在时可能覆盖。硬链接为排他发布，不支持的卷明确失败，不退回覆盖式复制。
    try {
      await link(stage, copy.target);
    } catch {
      throw new SpaceInputError('未发布归档：目标已存在、权限不足或卷不支持排他硬链接。原件保留。');
    }
    if (nodeIdentity(await lstat(copy.target, { bigint: true })) !== stageId)
      throw new SpaceInputError('发布后目标身份异常，请核对目标目录；原件保留。');
    return { sha256: actual, copiedBytes: copy.bytes, sourceRetained: true as const, releasedBytes: 0 as const };
  } finally {
    try {
      await staged?.close();
    } finally {
      await source.close();
    }
    if (stageId) {
      try {
        await checkedDirectory(copy);
        if (nodeIdentity(await lstat(stage, { bigint: true })) === stageId) await unlink(stage);
      } catch {
        /* 路径或文件身份不可证实时宁留临时副本，不删除未知文件。 */
      }
    }
  }
}
