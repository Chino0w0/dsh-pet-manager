/** 在单个已授权的本地目录内流式遍历元数据；不跟随链接、跨设备或打开文件内容。 */
import { randomUUID } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { collectPurpose, type SpacePurpose } from './purpose.ts';
import { fileRevision, nodeIdentity } from './archive-identity.ts';
import { SPACE_LIMITS, type SpaceBaseline } from './ledger.ts';

/** 可向调用者展示的范围、授权或任务状态错误。 */
export class SpaceInputError extends Error {}
/** 从协议边界到扫描器都按本机路径比较，避免 Windows 大小写和分隔符差异。 */
export function samePath(left: string, right: string) {
  return relative(left, right) === '';
}
/** 拒绝 UNC、设备路径、整卷以及以链接/联接形式间接授权的根。 */
export async function checkSpaceRoot(raw: string, protectedPath: (path: string) => boolean) {
  const slashPath = raw.split(String.fromCharCode(92)).join('/');
  const invalidWindowsPath = process.platform === 'win32' && !/^[a-z]:[/]/i.test(slashPath);
  if (
    !raw ||
    raw.length > 4096 ||
    !isAbsolute(raw) ||
    slashPath.startsWith('//') ||
    invalidWindowsPath ||
    [...raw].some((char) => char.charCodeAt(0) < 32)
  )
    throw new SpaceInputError('请选择一个本机目录的绝对路径，不支持网络或设备路径。');
  const rootDir = resolve(raw);
  if (samePath(rootDir, parse(rootDir).root) || protectedPath(rootDir))
    throw new SpaceInputError('不支持整卷或受保护目录。');
  try {
    if (!(await lstat(rootDir)).isDirectory() || !samePath(await realpath(rootDir), rootDir)) throw new Error();
  } catch {
    throw new SpaceInputError('目录不存在、不可访问或经过链接，请选择真实目录。');
  }
  return rootDir;
}
/** 一次扫描由调用者持有预算、取消信号和每目录的变更订阅。 */
export interface ScanContext {
  readonly signal: AbortSignal;
  readonly protect: (path: string) => boolean;
  readonly observe: (path: string) => void;
  readonly now: () => number;
  readonly limits?: Partial<Record<'entries' | 'directories' | 'depth' | 'durationMs', number>>;
}
/** 生成目录逻辑字节快照；跳过条目、取消与截断不被当作完整测量。 */
export async function scanSpaceRoot(rootDir: string, ctx: ScanContext): Promise<SpaceBaseline> {
  const budget = { ...SPACE_LIMITS, ...ctx.limits };
  const startedAtMs = ctx.now();
  const result: SpaceBaseline = {
    baselineId: randomUUID(),
    startedAtMs,
    checkedAtMs: startedAtMs,
    totalBytes: 0,
    fileCount: 0,
    directoryCount: 0,
    visitedEntries: 0,
    skippedEntries: 0,
    truncated: false,
    reasons: [],
    largeFiles: [],
    groups: [],
  };
  const reasons = new Set<string>();
  const groups = new Map<string, number>();
  const purposes = new Map<string, SpacePurpose>();
  const rootStat = await lstat(rootDir, { bigint: true });
  const device = rootStat.dev;
  result.directoryId = nodeIdentity(rootStat);
  const queue = [{ path: rootDir, depth: 0 }];
  function budgetExceeded() {
    ctx.signal.throwIfAborted();
    if (ctx.now() - startedAtMs >= budget.durationMs) reasons.add('time-limit');
    if (result.visitedEntries >= budget.entries) reasons.add('entry-limit');
    return reasons.has('time-limit') || reasons.has('entry-limit');
  }
  for (let index = 0; index < queue.length && !budgetExceeded(); index++) {
    const dir = queue[index]!;
    try {
      if (!samePath(await realpath(dir.path), dir.path)) {
        reasons.add('scope-skipped');
        result.skippedEntries++;
        continue;
      }
      ctx.observe(dir.path);
      const handle = await opendir(dir.path);
      result.directoryCount++;
      try {
        while (!budgetExceeded()) {
          const entry = await handle.read();
          if (!entry) break;
          result.visitedEntries++;
          const path = join(dir.path, entry.name);
          if (ctx.protect(path) || entry.isSymbolicLink() || path.length > 4096) {
            result.skippedEntries++;
            continue;
          }
          try {
            const stat = await lstat(path, { bigint: true });
            if (stat.isSymbolicLink() || stat.dev !== device) {
              result.skippedEntries++;
              continue;
            }
            if (stat.isDirectory()) {
              if (dir.depth >= budget.depth) reasons.add('depth-limit');
              else if (queue.length >= budget.directories) reasons.add('directory-limit');
              else queue.push({ path, depth: dir.depth + 1 });
              continue;
            }
            if (!stat.isFile()) {
              result.skippedEntries++;
              continue;
            }
            const sizeBytes = Number(stat.size);
            const relativePath = relative(rootDir, path);
            const name = dir.depth === 0 ? '（根目录文件）' : relativePath.split(sep)[0]!;
            result.totalBytes += sizeBytes;
            collectPurpose(purposes, path, sizeBytes);
            result.fileCount++;
            groups.set(name, (groups.get(name) ?? 0) + sizeBytes);
            const last = result.largeFiles[result.largeFiles.length - 1];
            if (!last || result.largeFiles.length < SPACE_LIMITS.top || sizeBytes >= last.sizeBytes) {
              result.largeFiles.push({
                relativePath,
                sizeBytes,
                modifiedAtMs: Number(stat.mtimeNs) / 1e6,
                revision: fileRevision(stat),
              });
              result.largeFiles.sort(
                (a, b) => b.sizeBytes - a.sizeBytes || a.relativePath.localeCompare(b.relativePath),
              );
              result.largeFiles.splice(SPACE_LIMITS.top);
            }
          } catch {
            result.skippedEntries++;
            reasons.add('unreadable');
          }
        }
      } finally {
        await handle.close();
      }
    } catch {
      ctx.signal.throwIfAborted();
      if (index === 0) throw new SpaceInputError('无法读取授权目录。');
      result.skippedEntries++;
      reasons.add('unreadable');
    }
  }
  ctx.signal.throwIfAborted();
  result.checkedAtMs = ctx.now();
  result.truncated = reasons.size > 0;
  result.reasons = [...reasons];
  result.purposes = [...purposes.values()].sort((a, b) => b.bytes - a.bytes || a.kind.localeCompare(b.kind));
  result.groups = [...groups]
    .map(([name, bytes]) => ({ name, bytes }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, SPACE_LIMITS.top);
  return result;
}
