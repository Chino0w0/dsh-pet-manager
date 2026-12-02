/** Windows 合成文件实测：原子隔离、无覆盖还原以及回执的重启恢复。 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, unlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readFileIdentity } from '../discovery/metadata.ts';
import { createCleanupQuarantine } from './quarantine.ts';

test(
  'Windows：仅隔离指定身份，目标占用不覆盖，重启后仍可按回执还原',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-strict-quarantine-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const original = path.join(dir, 'fixture.tmp'),
      journal = path.join(dir, 'receipts');
    await writeFile(original, 'synthetic');
    const id = await readFileIdentity(original),
      store = createCleanupQuarantine(journal, () => false);
    const result = await store.move(original, id, () => true);
    const [receipt] = await store.list();
    assert.equal(receipt.receiptId, result.receiptId);
    assert.equal(await readFile(receipt.quarantinePath, 'utf8'), 'synthetic');
    await assert.rejects(readFile(original));
    await writeFile(original, 'unrelated');
    await assert.rejects(store.restore(result.receiptId));
    assert.equal(await readFile(original, 'utf8'), 'unrelated');
    await unlink(original);
    await createCleanupQuarantine(journal, () => false).restore(result.receiptId);
    assert.equal(await readFile(original, 'utf8'), 'synthetic');
    assert.deepEqual(await store.list(), []);
  },
);

test('Windows：锁定后计划失效或保留副本身份变化时不改名', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-quarantine-veto-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const original = path.join(dir, 'tmpA1.tmp'),
    keeper = path.join(dir, 'tmpB2.tmp');
  await writeFile(original, 'synthetic');
  await writeFile(keeper, 'synthetic');
  const identity = await readFileIdentity(original),
    before = await readFileIdentity(keeper),
    store = createCleanupQuarantine(path.join(dir, 'receipts'), () => false);
  let checks = 0;
  await assert.rejects(store.move(original, identity, () => ++checks === 1, { path: keeper, identity: before }));
  assert.equal(checks, 2, '父进程必须在原生文件句柄就绪后再检查一次授权');
  await writeFile(keeper, 'changed');
  await assert.rejects(store.move(original, identity, () => true, { path: keeper, identity: before }));
  assert.equal(await readFile(original, 'utf8'), 'synthetic');
  assert.ok((await store.list()).every((r) => !r.available));
});
