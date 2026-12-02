/** 有界本地账本：校验磁盘版本和字段，原子替换成功后才发布内存快照。 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { purposeSchema } from './purpose.ts';

/** 有限根数与榜单容量让快照、监听器和持久化开销有界。 */
export const SPACE_LIMITS = {
  roots: 12,
  entries: 8000,
  directories: 96,
  depth: 16,
  durationMs: 8000,
  top: 16,
  ttlMs: 300_000,
} as const;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const row = z.object({
  relativePath: z.string().min(1).max(4096),
  sizeBytes: count,
  modifiedAtMs: z.number().finite(),
  revision: z.string().max(256).optional(),
});
const baseline = z.object({
  baselineId: z.string().uuid(),
  purposes: z.array(purposeSchema).max(8).optional(),
  directoryId: z.string().max(128).optional(),
  startedAtMs: count,
  checkedAtMs: count,
  totalBytes: count,
  fileCount: count,
  directoryCount: count,
  visitedEntries: count,
  skippedEntries: count,
  truncated: z.boolean(),
  reasons: z.array(z.string().max(64)).max(12),
  largeFiles: z.array(row).max(SPACE_LIMITS.top),
  groups: z.array(z.object({ name: z.string().max(4096), bytes: count })).max(SPACE_LIMITS.top),
});
const root = z.object({
  rootId: z.string().uuid(),
  rootDir: z.string().min(1).max(4096),
  ignored: z.boolean(),
  baseline: baseline.nullable(),
  previousCheckedAtMs: count.optional(),
  deltaBytes: z.number().int().nullable(),
  explanation: z.string().max(4608),
});
const ledger = z.object({
  stateVersion: z.literal(1),
  volumeTargets: z.record(z.string().max(80), z.number().min(0).max(1e6)).optional(),
  targetGb: z.number().min(0).max(1000000),
  roots: z.array(root).max(SPACE_LIMITS.roots),
});
/** 只包含本次有界遍历的文件元数据，不保存文件内容。 */
export type SpaceBaseline = z.infer<typeof baseline>;
/** 已授权的根及其最近一次完成的测量。 */
export type SpaceRoot = z.infer<typeof root>;
/** 读取或原子提交单个版本化 JSON；不枚举账本目录。 */
export class SpaceLedger {
  readonly #path: string;
  #current?: z.infer<typeof ledger>;
  constructor(path: string) {
    this.#path = path;
  }
  read() {
    if (this.#current) return this.#current;
    let fd: number;
    try {
      fd = openSync(this.#path, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return (this.#current = { stateVersion: 1, targetGb: 0, roots: [] });
    }
    try {
      if (fstatSync(fd).size > 4 * 1024 * 1024) throw new Error('空间账本超限');
      return (this.#current = ledger.parse(JSON.parse(readFileSync(fd, 'utf8'))));
    } finally {
      closeSync(fd);
    }
  }
  write(next: z.infer<typeof ledger>) {
    const encoded = JSON.stringify(ledger.parse(next));
    if (Buffer.byteLength(encoded) > 4 * 1024 * 1024) throw new Error('空间账本超限');
    mkdirSync(dirname(this.#path), { recursive: true });
    const staging = this.#path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(staging, encoded, { flag: 'wx', mode: 0o600 });
      renameSync(staging, this.#path);
    } catch (error) {
      try {
        unlinkSync(staging);
      } catch {
        /* 写入前即失败时没有临时文件。 */
      }
      throw error;
    }
    this.#current = next;
  }
}
