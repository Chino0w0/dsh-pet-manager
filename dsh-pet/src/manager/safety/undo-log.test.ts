/**
 * 撤销日志存储单元测试：验证批次持久化、严格逆序回滚、目标冲突保护、dry-run 与重复回滚拦截。
 * @module dsh-pet/src/manager/safety/undo-log.test
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { UndoLogStore } from './undo-log.ts';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-undo-log-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('manager/safety/undo-log', () => {
  it('记录与逆序回滚：按严格逆序还原重命名、移动并移除新建空目录，阻止二次重复回滚', async () => {
    const dir = createTempDir();
    const workspace = join(dir, 'desktop');
    const logPath = join(dir, 'undo-log.json');
    mkdirSync(workspace, { recursive: true });

    const origReport = join(workspace, 'report.txt');
    writeFileSync(origReport, 'quarterly-report', 'utf8');

    // 模拟整理执行：建目录 → 移入 → 重命名。
    const docsDir = join(workspace, 'Docs');
    const movedReport = join(docsDir, 'report.txt');
    const renamedReport = join(docsDir, 'Q3-report.txt');
    mkdirSync(docsDir);
    renameSync(origReport, movedReport);
    renameSync(movedReport, renamedReport);

    let seq = 0;
    const store = new UndoLogStore(logPath, {
      generateId: () => `batch-${++seq}`,
      now: () => new Date('2026-11-21T03:30:00.000Z'),
    });

    const recorded = await store.recordBatch({
      rootDir: workspace,
      summary: '整理桌面报告文档',
      actions: [
        { op: 'mkdir', to: docsDir },
        { op: 'move', from: origReport, to: movedReport },
        { op: 'rename', from: movedReport, to: renamedReport },
      ],
    });
    assert.equal(recorded.id, 'batch-1');
    assert.equal(recorded.status, 'applied');

    const listed = await store.listBatches();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'batch-1');

    // dryRun 预检不修改真实磁盘状态。
    const preview = await store.rollbackBatch('batch-1', { dryRun: true });
    assert.equal(preview.dryRun, true);
    assert.equal(existsSync(renamedReport), true);
    assert.equal(existsSync(origReport), false);

    // 正式逆序回滚：先 rename 回来，再 move 回原位，最后删除变空的 Docs 目录。
    const rolled = await store.rollbackBatch('batch-1');
    assert.equal(rolled.ok, true);
    assert.equal(rolled.status, 'rolled-back');
    assert.equal(rolled.restoredCount, 3);
    assert.equal(rolled.skippedCount, 0);
    assert.equal(rolled.failedCount, 0);
    assert.equal(existsSync(origReport), true);
    assert.equal(readFileSync(origReport, 'utf8'), 'quarterly-report');
    assert.equal(existsSync(docsDir), false);

    // 二次撤销应被拒绝。
    const again = await store.rollbackBatch('batch-1');
    assert.equal(again.ok, false);
    assert.equal(again.status, 'already-rolled-back');
  });

  it('目标冲突保护：默认 skip 策略拒绝覆盖新文件并保留非空目录；rename 策略安全旁落恢复', async () => {
    const dir = createTempDir();
    const workspace = join(dir, 'downloads');
    const logPath = join(dir, 'undo-log.json');
    mkdirSync(workspace, { recursive: true });

    const origFile = join(workspace, 'notes.md');
    const subDir = join(workspace, 'Archive');
    const movedFile = join(subDir, 'notes.md');
    mkdirSync(subDir);
    writeFileSync(movedFile, 'old-content', 'utf8');
    // 用户在原位置写入了新文件，制造回滚冲突。
    writeFileSync(origFile, 'new-user-content', 'utf8');

    const store = new UndoLogStore(logPath, { generateId: () => 'batch-conflict' });
    await store.recordBatch({
      rootDir: workspace,
      summary: '归档笔记',
      actions: [
        { op: 'mkdir', to: subDir },
        { op: 'move', from: origFile, to: movedFile },
      ],
    });

    const skipResult = await store.rollbackBatch('batch-conflict');
    assert.equal(skipResult.ok, false);
    assert.equal(skipResult.status, 'partial-rollback');
    assert.equal(skipResult.items[0].status, 'skipped-conflict');
    assert.equal(skipResult.items[1].status, 'skipped-non-empty');
    // 原位置新文件与目录中的旧文件均未被破坏。
    assert.equal(readFileSync(origFile, 'utf8'), 'new-user-content');
    assert.equal(readFileSync(movedFile, 'utf8'), 'old-content');

    // 使用 rename 冲突策略再次回滚：旁落恢复为 notes.restored-1.md 且删除空目录。
    const renameResult = await store.rollbackBatch('batch-conflict', { conflictStrategy: 'rename' });
    assert.equal(renameResult.ok, true);
    assert.equal(renameResult.status, 'rolled-back');
    const restoredPath = renameResult.items[0].restoredTo;
    assert.ok(restoredPath && restoredPath.endsWith('notes.restored-1.md'));
    assert.equal(readFileSync(restoredPath, 'utf8'), 'old-content');
    assert.equal(readFileSync(origFile, 'utf8'), 'new-user-content');
    assert.equal(existsSync(subDir), false);
  });

  it('边界处理：未知批次、受保护路径拦截与最大历史条数裁剪', async () => {
    const dir = createTempDir();
    const store = new UndoLogStore(join(dir, 'undo.json'), {
      maxBatches: 2,
      isProtectedPath: (target) => target.includes('PROTECTED'),
    });

    const missing = await store.rollbackBatch('does-not-exist');
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 'not-found');

    await store.recordBatch({ rootDir: dir, summary: 'b1', actions: [] });
    await store.recordBatch({ rootDir: dir, summary: 'b2', actions: [] });
    const latest = await store.recordBatch({
      rootDir: dir,
      summary: 'b3',
      actions: [{ op: 'move', from: join(dir, 'PROTECTED.txt'), to: join(dir, 'moved.txt') }],
    });

    const list = await store.listBatches();
    assert.equal(list.length, 2);
    assert.equal(list[0].summary, 'b3');
    assert.equal(list[1].summary, 'b2');

    const guarded = await store.rollbackBatch(latest.id);
    assert.equal(guarded.ok, false);
    assert.equal(guarded.items[0].status, 'skipped-protected');
  });
});
