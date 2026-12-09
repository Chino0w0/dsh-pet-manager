/**
 * AI 文件整理方案规划器的单元测试：验证 Zod 校验、rootDir 沙箱围栏、红线拦截与 Dry-Run 冲突标注。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import type { DirectorySummary } from './everything.ts';
import { generateOrganizePlan, isWithinSandbox } from './planner.ts';

const tempRoots: string[] = [];

async function createTempRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-org-planner-'));
  tempRoots.push(dir);
  return dir;
}

function makeSummary(rootDir: string): DirectorySummary {
  return {
    rootDir,
    backend: 'native',
    coverage: { source: 'native', visited: 0, metadataReads: 0, readBytes: 0, truncated: false, reasons: [] },
    totalFiles: 3,
    totalDirectories: 0,
    totalBytes: 2048,
    extensionDistribution: [{ extension: '.docx', count: 2, totalBytes: 1536 }],
    topSubdirectories: [],
    representativeFiles: [],
    truncated: false,
    generatedAt: '2026-11-21T00:00:00.000Z',
  };
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('isWithinSandbox —— 沙箱边界判断', () => {
  test('精准识别子路径、路径穿越与同级目录前缀误判', () => {
    const root = path.resolve('C:\\Users\\Demo\\Desktop');
    assert.equal(isWithinSandbox(root, path.join(root, '文档', 'a.docx')), true);
    assert.equal(isWithinSandbox(root, root, false), false);
    assert.equal(isWithinSandbox(root, root, true), true);
    assert.equal(isWithinSandbox(root, path.resolve(root, '..', 'DesktopBackup', 'a.docx')), false);
    assert.equal(isWithinSandbox(root, path.resolve(root, '..', 'Documents', 'b.docx')), false);
  });
});

describe('generateOrganizePlan —— 安全围栏与 Dry-Run 冲突预检', () => {
  test('拦截 ../ 路径穿越与受保护路径，并准确标注 target-exists、duplicate-target 与 source-missing', async () => {
    const root = await createTempRoot();
    const docA = path.join(root, 'report-a.docx');
    const docB = path.join(root, 'report-b.docx');
    const guarded = path.join(root, 'keep-protected.txt');
    const existingDir = path.join(root, '工作文档');
    const existingTarget = path.join(existingDir, 'already.docx');

    await fs.writeFile(docA, 'a', 'utf8');
    await fs.writeFile(docB, 'b', 'utf8');
    await fs.writeFile(guarded, 'g', 'utf8');
    await fs.mkdir(existingDir, { recursive: true });
    await fs.writeFile(existingTarget, 'occupied', 'utf8');

    let capturedUserPrompt = '';
    const plan = await generateOrganizePlan({
      rootDir: root,
      summary: makeSummary(root),
      docs: [
        {
          path: path.join(root, '.env'),
          name: '.env',
          extension: '',
          kind: 'sensitive',
          sizeBytes: 32,
          skippedSensitive: true,
          snippet: 'MUST_NOT_SEND_TO_MODEL',
        },
      ],
      instruction: '按工作文档归类',
      isProtectedPath: (target) => target.endsWith('keep-protected.txt'),
      callModel: async (_system, user) => {
        capturedUserPrompt = user;
        return [
          '```json',
          JSON.stringify({
            summary: '将报告归入工作文档目录',
            operations: [
              // 1. 已存在的目录 -> conflict: target-exists
              { op: 'mkdir', to: '工作文档', category: '工作文档', reason: '创建分类目录' },
              // 2. 正常移动至已有同名文件 -> conflict: target-exists
              {
                op: 'move',
                from: 'report-a.docx',
                to: '工作文档/already.docx',
                category: '工作文档',
                reason: '归档报告 A',
              },
              // 3. 另一文件也移到同一目标 -> conflict: duplicate-target
              {
                op: 'move',
                from: 'report-b.docx',
                to: '工作文档/already.docx',
                category: '工作文档',
                reason: '归档报告 B',
              },
              // 4. 缺失源文件 -> conflict: source-missing
              {
                op: 'rename',
                from: 'ghost.docx',
                to: '工作文档/ghost-renamed.docx',
                category: '工作文档',
                reason: '重命名不存在文件',
              },
              // 5. 路径穿越攻击 -> 应被安全围栏拦截
              {
                op: 'move',
                from: 'report-a.docx',
                to: '../outside-escape.docx',
                category: '越界',
                reason: '试图越出沙箱',
              },
              // 6. 命中保护红线 -> 应被拦截
              {
                op: 'move',
                from: 'keep-protected.txt',
                to: '工作文档/keep-protected.txt',
                category: '受保护',
                reason: '试图移动受保护文件',
              },
              // 7. 缺少 from 的 move -> invalid-operation
              {
                op: 'move',
                to: '工作文档/no-source.docx',
                category: '无效',
                reason: '缺少源路径',
              },
            ],
          }),
          '```',
        ].join('\n');
      },
    });

    assert.equal(capturedUserPrompt.includes('MUST_NOT_SEND_TO_MODEL'), false, '敏感文档正文绝不可传给模型');
    assert.ok(!capturedUserPrompt.includes(JSON.stringify(root).slice(1, -1)), '不发送绝对根路径');
    assert.equal(plan.operations.length, 4, '仅 4 条合法沙箱内操作通过围栏');
    assert.equal(plan.rejectedOperations.length, 3, '应拦截越界、受保护与无效操作共 3 条');

    assert.ok(plan.rejectedOperations.some((item) => item.rejection === 'path-escape'));
    assert.ok(plan.rejectedOperations.some((item) => item.rejection === 'protected-path'));
    assert.ok(plan.rejectedOperations.some((item) => item.rejection === 'invalid-operation'));

    assert.equal(plan.operations[0].op, 'mkdir');
    assert.equal(plan.operations[0].conflict, 'target-exists');
    assert.equal(plan.operations[1].conflict, 'target-exists');
    assert.equal(plan.operations[2].conflict, 'duplicate-target');
    assert.equal(plan.operations[3].conflict, 'source-missing');
    assert.equal(plan.conflictCount, 3);
    assert.ok(plan.warnings.some((warning) => warning.includes('安全围栏')));
  });

  test('模型返回非法 schema 时抛出校验错误', async () => {
    const root = await createTempRoot();
    await assert.rejects(
      () =>
        generateOrganizePlan({
          rootDir: root,
          summary: makeSummary(root),
          callModel: async () => JSON.stringify({ operations: [{ op: 'delete', to: 'a.txt' }] }),
        }),
      /格式校验失败/,
    );
  });
});
