/** 启动文件夹只操作已核对的普通快捷方式；移动目标必须不存在。 */
import { createHash } from 'node:crypto';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runPowerShellScript } from './command-runner.ts';
import type { CommandExecutor } from './types.ts';
import { MOVE_VERIFIED_SHORTCUT_SCRIPT } from './startup-shortcut-move.ts';
import type { StartupControlOptions } from './startup.ts';
/**
 * 推导当前用户与公共启动文件夹路径。
 *
 * @param options - 路径覆写或环境变量。
 * @returns 用户启动目录与公共启动目录（环境变量缺失时为 null）。
 */
export function resolveStartupFolders(
  options: Pick<StartupControlOptions, 'userStartupDir' | 'commonStartupDir' | 'env'> = {},
): { readonly userDir: string | null; readonly commonDir: string | null } {
  const env = options.env ?? process.env;
  const userDir =
    options.userStartupDir ??
    (env.APPDATA ? join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : null);
  const commonDir =
    options.commonStartupDir ??
    (env.ProgramData ? join(env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'StartUp') : null);
  return { userDir, commonDir };
}

/** 目录缺失与拒绝读取不是“目录中没有启动项”。 */
export async function readStartupFolder(dir: string | null) {
  if (!dir) throw new Error('无法定位登录启动文件夹，扫描不完整。');
  try {
    if (resolve(await realpath(dir)).toLowerCase() !== resolve(dir).toLowerCase()) throw new Error('映射目录不可管理');
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter(
        (entry) =>
          !entry.isDirectory() && !['desktop.ini', 'thumbs.db', '.ds_store'].includes(entry.name.toLowerCase()),
      )
      .map((entry) => ({ name: entry.name, regular: entry.isFile() && !entry.isSymbolicLink() }));
  } catch {
    throw new Error('登录启动文件夹读取不完整，请检查目录及权限后刷新。');
  }
}

/** 限定小型普通快捷方式，用文件身份与内容共同识别外部替换。 */
export async function fingerprintShortcut(filePath: string): Promise<string | undefined> {
  const metadata = await lstat(filePath, { bigint: true });
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 1024n * 1024n) return undefined;
  const handle = await open(filePath, 'r');
  try {
    const before = await handle.stat({ bigint: true });
    if (metadata.dev !== before.dev || metadata.ino !== before.ino || before.size > 1024n * 1024n) return undefined;
    const content = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (offset !== Number(before.size) || after.mtimeNs !== before.mtimeNs) throw new Error('快捷方式在读取时变化。');
    return [
      after.dev,
      after.ino,
      after.mtimeNs,
      createHash('sha256').update(content.subarray(0, offset)).digest('hex'),
    ].join(':');
  } finally {
    await handle.close();
  }
}

/** 在同一文件句柄核实身份和内容后才允许不可覆盖改名。 */
export async function moveShortcut(source: string, target: string, fingerprint: string, executor: CommandExecutor) {
  const res = await runPowerShellScript(executor, MOVE_VERIFIED_SHORTCUT_SCRIPT, {
    DSH_MOVE_FROM: source,
    DSH_MOVE_TO: target,
    DSH_MOVE_EXPECTED: fingerprint,
  });
  return res.exitCode;
}
