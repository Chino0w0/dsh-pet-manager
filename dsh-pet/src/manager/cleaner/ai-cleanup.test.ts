/**
 * AI 清理方案生成器的单元测试：验证 JSON 提取、Zod 校验、幻觉路径强过滤与红线路径强制降级。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, test } from 'node:test';
import { extractJsonFromModelOutput, generateAiCleanupPlan } from './ai-cleanup.ts';
import type { JunkScanReport } from './types.ts';

/** 构造用于测试的最小扫描报告。 */
function makeReport(): JunkScanReport {
  const tempFile = path.resolve('C:\\Users\\Demo\\AppData\\Local\\Temp\\stale.tmp');
  const protectedFile = path.resolve('C:\\Windows\\Temp\\kernel.log');
  const dupKeep = path.resolve('C:\\Users\\Demo\\Downloads\\archive.zip');
  return {
    scannedAt: '2026-11-21T00:00:00.000Z',
    durationMs: 12,
    items: [
      {
        path: tempFile,
        category: 'temp',
        sizeBytes: 1024,
        modifiedAt: '2026-11-20T00:00:00.000Z',
        source: 'windows-temp',
      },
      {
        path: protectedFile,
        category: 'logs',
        sizeBytes: 4096,
        modifiedAt: '2026-11-20T00:00:00.000Z',
        source: 'system-logs',
      },
      {
        path: dupKeep,
        category: 'duplicates',
        sizeBytes: 8192,
        modifiedAt: '2026-11-20T00:00:00.000Z',
        source: 'duplicates',
        duplicateGroupId: 'abc123',
      },
    ],
    categories: [
      { category: 'temp', itemCount: 1, totalBytes: 1024 },
      { category: 'logs', itemCount: 1, totalBytes: 4096 },
      { category: 'duplicates', itemCount: 1, totalBytes: 8192 },
    ],
    duplicateGroups: [],
    totalBytes: 13312,
    warnings: [],
  };
}

describe('extractJsonFromModelOutput —— 稳健 JSON 提取', () => {
  test('从 markdown json code fence 中提取对象', () => {
    const raw = '以下是清理建议：\n```json\n{"summary":"ok","items":[]}\n```\n请确认后执行。';
    assert.deepEqual(extractJsonFromModelOutput(raw), { summary: 'ok', items: [] });
  });

  test('从无 fence 的前后叙述包裹文本中提取配平 JSON', () => {
    const raw = '分析完毕 {"summary":"包含 {花括号} 的文本","items":[]} 结束';
    assert.deepEqual(extractJsonFromModelOutput(raw), { summary: '包含 {花括号} 的文本', items: [] });
  });

  test('空文本或非法内容抛错', () => {
    assert.throws(() => extractJsonFromModelOutput('   '), /为空/);
    assert.throws(() => extractJsonFromModelOutput('没有 JSON 内容'), /未找到合法 JSON/);
  });
});

describe('generateAiCleanupPlan —— 强过滤与安全红线兜底', () => {
  test('丢弃模型幻觉路径，并对受保护路径强制标为 do-not-delete 且 recommended=false', async () => {
    const report = makeReport();
    const [tempItem, protectedItem, dupItem] = report.items;
    let receivedSystem = '';
    let receivedUser = '';

    const plan = await generateAiCleanupPlan({
      report,
      skillPrompt: 'CUSTOM_CLEANUP_SKILL',
      userInstruction: '只清理安全缓存',
      isProtectedPath: (target) => target.toLowerCase().includes('\\windows\\'),
      callModel: async (system, user) => {
        receivedSystem = system;
        receivedUser = user;
        return [
          '```json',
          JSON.stringify({
            summary: '建议清理临时文件',
            items: [
              {
                path: tempItem.path,
                risk: 'safe',
                recommended: true,
                reason: '常规临时文件可安全清理',
              },
              {
                path: protectedItem.path,
                risk: 'safe',
                recommended: true,
                reason: '模型误判为可删日志',
              },
              {
                path: dupItem.path,
                risk: 'do-not-delete',
                recommended: true, // 故意制造模型自相矛盾，应被强制纠正为 false
                reason: '保留原始压缩包',
              },
              {
                path: 'C:\\Users\\Demo\\Documents\\thesis-hallucinated.docx',
                risk: 'safe',
                recommended: true,
                reason: '模型幻觉编造路径',
              },
              {
                path: tempItem.path,
                risk: 'caution',
                recommended: false,
                reason: '重复条目应被去重',
              },
            ],
          }),
          '```',
        ].join('\n');
      },
    });

    assert.equal(receivedSystem, 'CUSTOM_CLEANUP_SKILL');
    assert.ok(receivedUser.includes('只清理安全缓存'), '用户附加要求应传给模型');
    assert.equal(plan.droppedHallucinatedCount, 1, '应丢弃 1 条幻觉路径');
    assert.equal(plan.protectedOverrideCount, 1, '应强制覆盖 1 条受保护路径');
    assert.equal(plan.items.length, 3, '重复条目已去重，幻觉路径已移除');

    const safeAdvice = plan.items.find((item) => item.path === tempItem.path);
    assert.equal(safeAdvice?.risk, 'safe');
    assert.equal(safeAdvice?.recommended, true);
    assert.equal(safeAdvice?.sizeBytes, 1024);

    const protectedAdvice = plan.items.find((item) => item.path === protectedItem.path);
    assert.equal(protectedAdvice?.risk, 'do-not-delete', '红线路径必须被强制改写为 do-not-delete');
    assert.equal(protectedAdvice?.recommended, false, '红线路径必须禁止推荐删除');

    const dupAdvice = plan.items.find((item) => item.path === dupItem.path);
    assert.equal(dupAdvice?.risk, 'do-not-delete');
    assert.equal(dupAdvice?.recommended, false, 'do-not-delete 的 recommended 必须强制为 false');

    assert.equal(plan.estimatedReclaimBytes, 1024, '仅统计真正 recommended 且非 do-not-delete 的字节数');
    assert.ok(plan.warnings.some((warning) => warning.includes('幻觉路径')));
    assert.ok(plan.warnings.some((warning) => warning.includes('保护红线')));
  });

  test('模型返回不符合 Zod 结构的 JSON 时抛出明确错误', async () => {
    const report = makeReport();
    await assert.rejects(
      () =>
        generateAiCleanupPlan({
          report,
          callModel: async () => JSON.stringify({ summary: 'bad', items: [{ path: 'a', risk: 'unknown-risk' }] }),
        }),
      /格式校验失败/,
    );
  });
});
