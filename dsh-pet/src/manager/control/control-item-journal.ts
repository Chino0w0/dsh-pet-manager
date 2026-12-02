/**
 * 将具体目标快照与恢复日志绑定，并串行化同一日志的修改。
 * 锁和日志与配置同目录；异常退出遗留锁时拒绝接管，避免覆盖未决事务。
 * 只有介质写入并读回核对成功后，调用方才可确认操作完成。
 */
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ControlActionResult } from './types.ts';

/** 生成只适用于当前条目状态和记录的预览修订号。 */
export function previewRevision(...fields: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

/** 状态不再匹配时保留当前系统状态和现有备份。 */
export function conflict(message = '条目或恢复记录已变化，请刷新并重新预览；不会覆盖现有状态。'): ControlActionResult {
  return { ok: false, code: 'state-conflict', message };
}

/** 备份介质或系统调用失败时不删除恢复记录。 */
export async function withJournalLock(
  journalPath: string,
  run: () => Promise<ControlActionResult>,
): Promise<ControlActionResult> {
  const lockPath = journalPath + '.lock';
  try {
    await mkdir(dirname(lockPath), { recursive: true });
    const lock = await open(lockPath, 'wx', 0o600);
    try {
      return await run();
    } finally {
      await lock.close();
      await unlink(lockPath);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return conflict('恢复日志正在使用或上次操作未结束，请检查后再试。');
    return {
      ok: false,
      code: 'command-failed',
      message: '无法完成操作或核对恢复记录，请保留日志、检查读取权限并刷新。',
    };
  }
}

/** 区分文件不存在和内容为 null 的损坏清单；后者不能当作空备份覆盖。 */
export async function readControlJournal(filePath: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
