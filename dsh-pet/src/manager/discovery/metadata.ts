/** 受管路径、物理文件身份及无召回哈希；不接受设备路径与网络共享。 */
import { constants, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { windowsMetadataRequest } from './windows-metadata.ts';

/** 扫描时记录的物理文件身份；整数序列化为字符串，避免丢失精度。 */
export interface FileIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly sizeBytes: number;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly nlink: number;
  readonly windowsAttributes: number | null;
}
/** 单条已复核的元数据；仅内部传递物理身份。 */
export interface MetadataEntry {
  path: string;
  name: string;
  isDirectory: boolean;
  sizeBytes: number;
  modifiedAt: string;
  extension: string;
  identity: FileIdentity;
}
/** 仅接受显式本机绝对路径，不把空串或相对路径解释成 cwd。 */
export function localPath(target: string) {
  if (
    typeof target !== 'string' ||
    !target.trim() ||
    target.length > 32767 ||
    !path.isAbsolute(target) ||
    Array.from(target).some((c) => c.charCodeAt(0) < 32) ||
    /^[\\/]{2}/.test(target) ||
    target.split(/[\\/]/).includes('..')
  )
    throw new Error('必须指定有效的本机绝对路径');
  if (
    process.platform === 'win32' &&
    (!/^[a-z]:[\\/]/i.test(target) ||
      /[:*?"<>|]/.test(target.slice(2)) ||
      target
        .slice(3)
        .split(/[\\/]/)
        .some((p) => /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)))
  )
    throw new Error('不允许设备路径、重定向路径或命名流');
  return path.resolve(target);
}
/** 仅匹配严格后代，拒绝根自身、相邻同名前缀与跨盘路径。 */
export function withinRoot(root: string, candidate: string) {
  // Windows 支持按目录区分大小写；规范路径仍需字面前缀匹配，不能只信大小写折叠的 relative。
  if (!candidate.startsWith(root + path.sep)) return false;
  const rel = path.relative(root, candidate);
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
function identity(stat: BigIntStats, windowsAttributes: number | null): FileIdentity {
  if (!stat.ino || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('文件身份不可验证');
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    sizeBytes: Number(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
    nlink: Number(stat.nlink),
    windowsAttributes,
  };
}
async function checkedStat(filePath: string, signal?: AbortSignal) {
  const target = localPath(filePath);
  signal?.throwIfAborted();
  const attributes =
    process.platform === 'win32'
      ? await windowsMetadataRequest({ kind: 'attributes', path: target }, 5000, signal)
      : null;
  if (attributes !== null && typeof attributes !== 'number') throw new Error('未取得文件属性');
  const actual = await fs.realpath(target);
  if (process.platform !== 'win32' && path.relative(target, actual) !== '') throw new Error('不允许链接或重解析路径');
  const stat = await fs.lstat(target, { bigint: true });
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('仅允许常规文件或目录');
  return { stat, attributes, actual };
}
/** 确认根是真实目录；卷根不是受管子目录。 */
export async function checkedRoot(dir: string, protectedPath?: (p: string) => boolean, signal?: AbortSignal) {
  const root = localPath(dir);
  if (root === path.parse(root).root || protectedPath?.(root)) throw new Error('根目录不在允许的管理范围');
  const checked = await checkedStat(root, signal);
  if (!checked.stat.isDirectory() || protectedPath?.(checked.actual)) throw new Error('指定的根不是允许的目录');
  return checked.actual;
}
/** 查询本机当前身份，未知或危险的路径一律失败。 */
export async function readFileIdentity(filePath: string, signal?: AbortSignal): Promise<FileIdentity> {
  const { stat, attributes } = await checkedStat(filePath, signal);
  if (!stat.isFile()) throw new Error('仅允许常规文件');
  return identity(stat, attributes);
}
/** 读取单条元数据，不打开文件内容。 */
export async function readMetadata(filePath: string, signal?: AbortSignal): Promise<MetadataEntry> {
  const { stat, attributes, actual } = await checkedStat(filePath, signal);
  const id = identity(stat, attributes);
  const isDirectory = stat.isDirectory();
  const name = path.basename(filePath);
  return {
    path: actual,
    name,
    isDirectory,
    sizeBytes: isDirectory ? 0 : id.sizeBytes,
    modifiedAt: new Date(Number(stat.mtimeMs)).toISOString(),
    extension: isDirectory ? '' : path.extname(name).toLowerCase(),
    identity: id,
  };
}
function matches(stat: BigIntStats, id: FileIdentity) {
  return (
    stat.isFile() &&
    String(stat.dev) === id.dev &&
    String(stat.ino) === id.ino &&
    Number(stat.size) === id.sizeBytes &&
    String(stat.mtimeNs) === id.mtimeNs &&
    String(stat.ctimeNs) === id.ctimeNs &&
    stat.nlink === 1n
  );
}
/** 仅从未变化、单硬链接的文件句柄读取；局部摘要最多读首尾各 4 KiB。 */
export async function hashCandidate(
  entry: MetadataEntry,
  kind: 'partial' | 'full',
  signal: AbortSignal,
): Promise<string> {
  const id = entry.identity;
  signal.throwIfAborted();
  const current = await checkedStat(entry.path, signal);
  if (!matches(current.stat, id)) throw new Error('文件在扫描后发生变化');
  if (process.platform === 'win32') {
    const value = await windowsMetadataRequest(
      {
        path: entry.path,
        kind,
        ino: id.ino,
        dev: id.dev,
        sizeBytes: id.sizeBytes,
        filetime: String(BigInt(id.mtimeNs) / 100n + 116444736000000000n),
      },
      60000,
      signal,
    );
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('无法安全读取文件');
    return value;
  }
  const handle = await fs.open(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!matches(await handle.stat({ bigint: true }), id)) throw new Error('文件身份改变');
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(65536);
    let pos = 0;
    while (pos < id.sizeBytes) {
      signal.throwIfAborted();
      if (kind === 'partial' && pos === 4096 && id.sizeBytes > 8192) pos = id.sizeBytes - 4096;
      const len = Math.min(kind === 'partial' ? 4096 : buf.length, id.sizeBytes - pos);
      const { bytesRead } = await handle.read(buf, 0, len, pos);
      if (bytesRead !== len) throw new Error('文件读取不完整');
      hash.update(buf.subarray(0, len));
      pos += len;
    }
    if (!matches(await handle.stat({ bigint: true }), id)) throw new Error('文件在读取中发生变化');
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

/** 按发现阶段的同一身份读取有限前缀；禁止硬链接、重解析与占位召回。 */
export async function readSafePrefix(filePath: string, id: FileIdentity, limit: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 524288) throw new Error('正文读取超出安全上限');
  const current = await checkedStat(filePath, signal);
  if (!matches(current.stat, id) || current.attributes !== id.windowsAttributes)
    throw new Error('文件身份或属性已变化，未读正文');
  const length = Math.min(id.sizeBytes, limit);
  if (process.platform === 'win32') {
    const value = await windowsMetadataRequest(
      {
        kind: 'prefix',
        path: filePath,
        ino: id.ino,
        dev: id.dev,
        sizeBytes: id.sizeBytes,
        limit: length,
        filetime: String(BigInt(id.mtimeNs) / 100n + 116444736000000000n),
      },
      5000,
      signal,
    );
    if (typeof value !== 'string') throw new Error('无法安全读取文件');
    const prefix = Buffer.from(value, 'base64');
    if (prefix.length !== length) throw new Error('读取不完整');
    return prefix;
  }
  const handle = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!matches(await handle.stat({ bigint: true }), id)) throw new Error('文件身份已改变');
    const buf = Buffer.alloc(length);
    let off = 0;
    while (off < length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, off, length - off, off);
      if (!bytesRead) throw new Error('读取不完整');
      off += bytesRead;
    }
    if (!matches(await handle.stat({ bigint: true }), id)) throw new Error('文件在读取中变化');
    return buf;
  } finally {
    await handle.close();
  }
}

const discoveredIdentities = new WeakMap<object, FileIdentity>();
/** 将身份绑定至本机快照对象，不向 HTTP 或模型序列化设备号、文件 ID。 */
export function bindIdentity<T extends object>(entry: T, id: FileIdentity): T {
  discoveredIdentities.set(entry, id);
  return entry;
}
/** 从原始本机发现快照取得身份；反序列化的客户端条目没有该能力。 */
export function discoveredIdentity(entry: object) {
  return discoveredIdentities.get(entry);
}
