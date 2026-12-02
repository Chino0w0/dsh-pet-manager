/**
 * 可恢复隔离日志：先持久化回执，再按原文件身份改名；不写入原文件内容。
 * 重启后仍能列出回执；目标被占用或身份变化时保留隔离文件，不覆盖恢复目的地。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { readFileIdentity, type FileIdentity } from '../discovery/metadata.ts';
import { renameConfirmedFile } from './windows-quarantine.ts';

interface Receipt {
  receiptId: string;
  originalPath: string;
  quarantinePath: string;
  sizeBytes: number;
  identity: FileIdentity;
}
const VALID_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** 只接受服务端生成的回执，不能用恢复接口指定任意文件或新目的地。 */
export function createCleanupQuarantine(dir: string, isProtected: (p: string) => boolean) {
  function receiptPath(id: string) {
    if (!VALID_ID.test(id)) throw new TypeError('隔离回执无效');
    return path.join(dir, id + '.json');
  }
  function quarantinePath(original: string, id: string) {
    return path.join(path.dirname(original), '.dsh-pet-' + id + '.quarantine');
  }
  async function read(id: string): Promise<Receipt> {
    const receipt = JSON.parse(await readFile(receiptPath(id), 'utf8')) as Receipt;
    if (
      receipt.receiptId !== id ||
      !path.isAbsolute(receipt.originalPath) ||
      receipt.quarantinePath !== quarantinePath(receipt.originalPath, id) ||
      receipt.sizeBytes !== receipt.identity.sizeBytes
    )
      throw new TypeError('隔离回执失效');
    return receipt;
  }
  return {
    async move(
      originalPath: string,
      identity: FileIdentity,
      isCurrent: () => boolean,
      keeper?: { path: string; identity: FileIdentity },
    ) {
      const receiptId = randomUUID(),
        target = quarantinePath(originalPath, receiptId);
      await mkdir(dir, { recursive: true });
      const file = await open(receiptPath(receiptId), 'wx', 0o600);
      try {
        await file.writeFile(
          JSON.stringify({ receiptId, originalPath, quarantinePath: target, identity, sizeBytes: identity.sizeBytes }),
        );
        await file.sync();
      } finally {
        await file.close();
      }
      if (!isCurrent() || isProtected(originalPath) || isProtected(target)) {
        await unlink(receiptPath(receiptId));
        throw new TypeError('计划或保护范围已变化');
      }
      // 超时或进程退出时无法证明是否已经完成改名，回执必须保留。
      await renameConfirmedFile(
        originalPath,
        target,
        identity,
        false,
        () => isCurrent() && !isProtected(originalPath) && !isProtected(target),
        keeper,
      );
      return { ok: true, receiptId };
    },
    async list() {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const receipts = [];
      for (const name of names) {
        if (!name.endsWith('.json') || !VALID_ID.test(name.slice(0, -5))) continue;
        const { receiptId, originalPath, quarantinePath, sizeBytes, identity } = await read(name.slice(0, -5));
        // 命令中断后回执可能先于改名存在，不能把这种回执标成已成功隔离。
        const actual = await readFileIdentity(quarantinePath).catch(() => null);
        const available =
          !!actual &&
          actual.dev === identity.dev &&
          actual.ino === identity.ino &&
          actual.sizeBytes === sizeBytes &&
          actual.nlink === 1 &&
          actual.mtimeNs === identity.mtimeNs &&
          actual.windowsAttributes === identity.windowsAttributes;
        receipts.push({ receiptId, originalPath, quarantinePath, sizeBytes, available });
      }
      return receipts;
    },
    async reveal(id: string) {
      const receipt = await read(id);
      if (process.platform !== 'win32' || isProtected(receipt.quarantinePath)) throw new TypeError('无法打开隔离位置');
      const explorer = path.win32.join(process.env.SystemRoot ?? 'C:/Windows', 'explorer.exe');
      await new Promise<void>((resolve, reject) => {
        // 参数只取服务端回执；只选中文件，不调用文件的默认打开动作。
        const child = spawn(explorer, ['/select,', receipt.quarantinePath], {
          shell: false,
          windowsHide: false,
          stdio: 'ignore',
          detached: true,
        });
        child.once('error', reject);
        child.once('spawn', () => {
          child.unref();
          resolve();
        });
      });
    },
    async restore(id: string) {
      const receipt = await read(id);
      if (isProtected(receipt.originalPath) || isProtected(receipt.quarantinePath))
        throw new TypeError('恢复位置受保护');
      await renameConfirmedFile(receipt.quarantinePath, receipt.originalPath, receipt.identity, true);
      await unlink(receiptPath(id));
    },
  };
}
