/**
 * 文件整理安全执行器的单元测试：验证自动建目录、冲突安全后缀防覆盖、二次围栏校验与完整 UndoAction 回滚还原。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { executeOrganizePlan } from './executor.ts';
import type { OrganizePlan } from './planner.ts';

const tempRoots: string[] = [];

async function createTempRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-org-exec-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('executeOrganizePlan —— 自动建目录、防覆盖与可回滚记录', () => {
  test('dryRun 准确模拟冲突后缀分配且不触碰磁盘、不产出 undoActions', async () => {
    const root = await createTempRoot();
    const docsDir = path.join(root, '文档');
    await fs.mkdir(docsDir, { recursive: true });
    await fs.writeFile(path.join(docsDir, 'report.txt'), 'existing-content', 'utf8');
    await fs.writeFile(path.join(root, 'incoming-1.txt'), 'first', 'utf8');
    await fs.writeFile(path.join(root, 'incoming-2.txt'), 'second', 'utf8');

    const plan: OrganizePlan = {
      rootDir: root,
      summary: 'dry-run test',
      operations: [
        {
          op: 'mkdir',
          to: path.join(root, '软件快捷方式'),
          category: '软件',
          reason: '新建分类目录',
          conflict: 'none',
        },
        {
          op: 'move',
          from: path.join(root, 'incoming-1.txt'),
          to: path.join(docsDir, 'report.txt'),
          category: '文档',
          reason: '归档 1',
          conflict: 'target-exists',
        },
        {
          op: 'move',
          from: path.join(root, 'incoming-2.txt'),
          to: path.join(docsDir, 'report.txt'),
          category: '文档',
          reason: '归档 2',
          conflict: 'duplicate-target',
        },
      ],
      rejectedOperations: [],
      conflictCount: 2,
      warnings: [],
    };

    const result = await executeOrganizePlan({
      plan,
      rootDir: root,
      isProtectedPath: () => false,
      dryRun: true,
    });

    assert.equal(result.dryRun, true);
    assert.equal(result.appliedCount, 3);
    assert.equal(result.renamedOnConflictCount, 2);
    assert.equal(result.undoActions.length, 0, 'dryRun 不应产生回滚记录');
    assert.equal(result.items[1].actualTo, path.join(docsDir, 'report (1).txt'));
    assert.equal(result.items[2].actualTo, path.join(docsDir, 'report (2).txt'));

    // 确认磁盘毫发无损
    assert.equal(await fs.readFile(path.join(root, 'incoming-1.txt'), 'utf8'), 'first');
    await assert.rejects(() => fs.stat(path.join(root, '软件快捷方式')));
  });

  test('实际执行自动建目录、冲突追加安全后缀绝不覆盖，且按 undoActions 逆序可完整还原', async () => {
    const root = await createTempRoot();
    const docsDir = path.join(root, '工作文档');
    await fs.mkdir(docsDir, { recursive: true });
    const originalOccupied = path.join(docsDir, 'summary.md');
    const srcA = path.join(root, 'a.md');
    const srcB = path.join(root, 'b.md');
    const srcApp = path.join(root, 'App.lnk');
    const guarded = path.join(root, 'system-guarded.cfg');

    await fs.writeFile(originalOccupied, 'ORIGINAL_MUST_SURVIVE', 'utf8');
    await fs.writeFile(srcA, 'CONTENT_A', 'utf8');
    await fs.writeFile(srcB, 'CONTENT_B', 'utf8');
    await fs.writeFile(srcApp, 'LNK_BIN', 'utf8');
    await fs.writeFile(guarded, 'GUARDED', 'utf8');

    const plan: OrganizePlan = {
      rootDir: root,
      summary: 'execute test',
      operations: [
        // 自动创建嵌套分类目录并移动快捷方式
        {
          op: 'move',
          from: srcApp,
          to: path.join(root, '快捷方式', '常用工具', 'App.lnk'),
          category: '软件快捷方式',
          reason: '归类软件快捷方式',
          conflict: 'none',
        },
        // 连续两个冲突移动，测试自动追加 (1)、(2) 且绝不覆盖原文件
        {
          op: 'move',
          from: srcA,
          to: originalOccupied,
          category: '工作文档',
          reason: '归档 A',
          conflict: 'target-exists',
        },
        {
          op: 'rename',
          from: srcB,
          to: originalOccupied,
          category: '工作文档',
          reason: '归档 B',
          conflict: 'duplicate-target',
        },
        // 绕过 planner 伪造的越界与红线操作，执行器必须二次拦截
        {
          op: 'move',
          from: srcA,
          to: path.resolve(root, '..', 'escaped.md'),
          category: '恶意',
          reason: '测试二次围栏',
          conflict: 'none',
        },
        {
          op: 'move',
          from: guarded,
          to: path.join(docsDir, 'guarded.cfg'),
          category: '受保护',
          reason: '测试二次红线',
          conflict: 'none',
        },
      ],
      rejectedOperations: [],
      conflictCount: 2,
      warnings: [],
    };

    const result = await executeOrganizePlan({
      plan,
      rootDir: root,
      isProtectedPath: (target) => target.endsWith('system-guarded.cfg'),
      dryRun: false,
    });

    assert.equal(result.appliedCount, 3);
    assert.equal(result.skippedCount, 2, '越界与红线操作应被执行器二次拦截');
    assert.equal(result.failedCount, 0);
    assert.equal(result.renamedOnConflictCount, 2);

    // 验证原有文件未被覆盖，两份冲突文件均已安全落盘
    assert.equal(await fs.readFile(originalOccupied, 'utf8'), 'ORIGINAL_MUST_SURVIVE');
    assert.equal(await fs.readFile(path.join(docsDir, 'summary (1).md'), 'utf8'), 'CONTENT_A');
    assert.equal(await fs.readFile(path.join(docsDir, 'summary (2).md'), 'utf8'), 'CONTENT_B');
    assert.equal(await fs.readFile(path.join(root, '快捷方式', '常用工具', 'App.lnk'), 'utf8'), 'LNK_BIN');
    assert.equal(await fs.readFile(guarded, 'utf8'), 'GUARDED', '受保护文件不得被移动');

    // 验证 undoActions 包含新建的两级目录与三次文件移动，且逆序回滚可精确恢复现场
    assert.equal(result.undoActions.length, 5);
    for (const action of [...result.undoActions].reverse()) {
      if (action.op === 'mkdir') {
        await fs.rmdir(action.to);
      } else if (action.from) {
        await fs.rename(action.to, action.from);
      }
    }

    assert.equal(await fs.readFile(srcA, 'utf8'), 'CONTENT_A');
    assert.equal(await fs.readFile(srcB, 'utf8'), 'CONTENT_B');
    assert.equal(await fs.readFile(srcApp, 'utf8'), 'LNK_BIN');
    assert.equal(await fs.readFile(originalOccupied, 'utf8'), 'ORIGINAL_MUST_SURVIVE');
    await assert.rejects(() => fs.stat(path.join(root, '快捷方式')));
  });
});
