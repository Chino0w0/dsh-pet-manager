/**
 * 分步式 AI 磁盘清理审查 Agent 的离线单元测试：
 * 覆盖多轮 investigate → 并行只读子任务执行 → finalize 落定、红线拦截、幻觉剔除、
 * 年龄过滤去重空间计算、畸形输出自动修复重试与单轮模型兼容。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, test } from 'node:test';
import { runStagedCleanupAgent } from './agent-cleanup.ts';
import type { CleanupAgentStep, JunkScanReport } from './types.ts';

const NOW_ISO = '2026-11-23T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function hoursAgo(hours: number): string {
  return new Date(NOW_MS - hours * 3_600_000).toISOString();
}

function makeRichReport(): JunkScanReport {
  const tempOld = path.resolve('C:\\Users\\Alice\\AppData\\Local\\Temp\\stale-setup.tmp');
  const tempFresh = path.resolve('C:\\Users\\Alice\\AppData\\Local\\Temp\\active.lock');
  const protectedWin = path.resolve('C:\\Windows\\System32\\drivers\\etc\\hosts');
  const dlInstaller = path.resolve('D:\\Downloads\\old-tool-setup.exe');
  const dupOrig = path.resolve('D:\\Docs\\report.pdf');
  const dupCopy = path.resolve('D:\\Downloads\\report (1).pdf');

  const items = [
    { path: tempOld, category: 'temp' as const, sizeBytes: 10_000, modifiedAt: hoursAgo(72), source: 'windows-temp' },
    { path: tempFresh, category: 'temp' as const, sizeBytes: 2_000, modifiedAt: hoursAgo(1), source: 'windows-temp' },
    {
      path: protectedWin,
      category: 'logs' as const,
      sizeBytes: 4_000,
      modifiedAt: hoursAgo(90),
      source: 'system-logs',
    },
    {
      path: dlInstaller,
      category: 'large-files' as const,
      sizeBytes: 50_000,
      modifiedAt: hoursAgo(240),
      source: 'large-files',
    },
    {
      path: dupOrig,
      category: 'duplicates' as const,
      sizeBytes: 8_000,
      modifiedAt: hoursAgo(500),
      source: 'duplicates',
      duplicateGroupId: 'dup-1',
    },
    {
      path: dupCopy,
      category: 'duplicates' as const,
      sizeBytes: 8_000,
      modifiedAt: hoursAgo(20),
      source: 'duplicates',
      duplicateGroupId: 'dup-1',
    },
  ];

  return {
    scannedAt: NOW_ISO,
    durationMs: 30,
    items,
    categories: [
      { category: 'large-files', itemCount: 1, totalBytes: 50_000 },
      { category: 'duplicates', itemCount: 2, totalBytes: 16_000 },
      { category: 'temp', itemCount: 2, totalBytes: 12_000 },
      { category: 'logs', itemCount: 1, totalBytes: 4_000 },
    ],
    duplicateGroups: [
      {
        hash: 'dup-1',
        sizeBytes: 8_000,
        wastedBytes: 8_000,
        files: [items[4], items[5]],
      },
    ],
    totalBytes: 82_000,
    warnings: [],
  };
}

describe('runStagedCleanupAgent —— 分步调查与强护栏落定', () => {
  test('多轮 ReAct：首轮并行下钻目录桶/重复组/周边检索，次轮输出去重空间与红线兜底方案', async () => {
    const report = makeRichReport();
    const steps: CleanupAgentStep[] = [];
    const seenUserPrompts: string[] = [];
    let callCount = 0;

    const plan = await runStagedCleanupAgent({
      report,
      nowMs: NOW_MS,
      skillPrompt: 'TEST_PC_CLEANUP_SKILL',
      userInstruction: '重点清理临时文件，保留原件',
      isProtectedPath: (target) => target.toLowerCase().includes('\\windows\\'),
      onStep: (step) => steps.push(step),
      callModel: async (system, user) => {
        callCount += 1;
        seenUserPrompts.push(user);
        assert.ok(!user.includes('Alice') && !user.includes('report.pdf') && !user.includes('stale-setup.tmp'));
        assert.ok(system.includes('TEST_PC_CLEANUP_SKILL'));

        if (callCount === 1) {
          // Turn 1：派发 3 个并行只读下钻任务
          return JSON.stringify({
            action: 'investigate',
            thought: '先并行下钻大文件目录桶、重复文件组与周边上下文',
            tasks: [
              { tool: 'inspect_bucket', args: { bucketId: 'b1', sortBy: 'size', limit: 10 } },
              { tool: 'list_duplicates', args: { limit: 5 } },
              { tool: 'search_files', args: { query: 'old-tool', limit: 5 } },
            ],
          });
        }

        // Turn 2：收到前序下钻结果后输出最终分级方案
        assert.ok(user.includes('已完成的前序下钻审查结果'), '第 2 轮应携带前序只读调查证据');
        // 找出 Temp 桶与 Windows 保护目录桶的实际 bucketId
        const overviewMatch = /"buckets":\s*(\[[\s\S]*?\])\s*,\s*"topLargeFiles"/.exec(user);
        assert.ok(overviewMatch);
        const buckets = JSON.parse(overviewMatch[1]) as Array<{ bucketId: string; category: string }>;
        const tempBucket = buckets.find((b) => b.category === 'temp')!;
        const winBucket = buckets.find((b) => b.category === 'logs')!;

        return JSON.stringify({
          action: 'finalize',
          thought: '已核对所有重点目录与重复文件原件',
          summary: '建议安全清理 24 小时前的 Temp 陈旧残留，重复文件仅保留原件',
          buckets: [
            {
              bucketId: tempBucket.bucketId,
              risk: 'safe',
              recommended: true,
              ageFilter: 'older-than-24h',
              reason: '仅清理 24h 前陈旧临时文件，保留活跃锁文件',
            },
            {
              bucketId: winBucket.bucketId,
              risk: 'safe',
              recommended: true,
              ageFilter: 'all',
              reason: '模型误判系统目录为安全日志',
            },
            {
              bucketId: 'b999-hallucinated',
              risk: 'safe',
              recommended: true,
              reason: '幻觉目录桶应被过滤',
            },
          ],
          items: [
            // 与 Temp 桶重叠的推荐项，用于验证 estimatedReclaimBytes 不重复累加
            { path: 'f1', risk: 'safe', recommended: true, reason: '重复引用的陈旧临时文件' },
            { path: 'f5', risk: 'do-not-delete', recommended: true, reason: '保留原始报告' },
            { path: 'f6', risk: 'caution', recommended: true, reason: '重复下载副本可移入回收站' },
            { path: 'C:\\Fake\\not-in-scan.tmp', risk: 'safe', recommended: true, reason: '幻觉文件路径' },
          ],
        });
      },
    });

    assert.equal(callCount, 2);
    assert.equal(steps[1].toolCalls.find((call) => call.tool === 'search_files')?.resultCount, 0);
    assert.equal(plan.mode, 'staged-agent');
    assert.equal(plan.totalScannedItems, 6);
    assert.deepEqual(
      steps.map((s) => s.phase),
      ['cluster', 'investigate', 'done'],
    );
    assert.equal(steps[1].toolCalls.length, 3, '第 1 轮应记录 3 个并行只读子任务轨迹');

    // 验证幻觉过滤（1 个假桶 + 1 条假路径 = 2）与红线强覆盖（Windows 桶）
    assert.equal(plan.droppedHallucinatedCount, 2);
    assert.equal(plan.protectedOverrideCount, 1);

    const tempAdvice = plan.buckets?.find((b) => b.category === 'temp');
    assert.ok(tempAdvice);
    assert.equal(tempAdvice.ageFilter, 'older-than-24h');
    assert.equal(tempAdvice.matchedItemCount, 1, '应排除 1 小时前创建的 active.lock');
    assert.equal(tempAdvice.matchedBytes, 10_000);
    assert.equal(tempAdvice.recommended, true);

    const winAdvice = plan.buckets?.find((b) => b.category === 'logs');
    assert.equal(winAdvice?.risk, 'do-not-delete');
    assert.equal(winAdvice?.recommended, false);
    assert.equal(winAdvice?.matchedItemCount, 0);

    const origItem = plan.items.find((it) => it.path === report.items[4].path);
    assert.equal(origItem?.risk, 'do-not-delete');
    assert.equal(origItem?.recommended, false, 'do-not-delete 强制不可推荐');

    // 去重空间估算：Temp 陈旧文件 10_000（不重复算）+ 重复副本 8_000 = 18_000
    assert.equal(plan.estimatedReclaimBytes, 18_000);
  });

  test('格式错误自动带提示修复重试，并兼容省略 action 的单轮模型输出', async () => {
    const report = makeRichReport();
    let turns = 0;

    const plan = await runStagedCleanupAgent({
      report,
      nowMs: NOW_MS,
      maxSteps: 3,
      callModel: async (_system, user) => {
        turns += 1;
        if (turns === 1) {
          return '抱歉我忘了输出 JSON';
        }
        assert.ok(user.includes('上一轮输出格式有误'), '重试轮次应附带格式纠错提示');
        return JSON.stringify({
          summary: '直接单轮输出兼容模式',
          items: [{ path: 'f1', risk: 'safe', recommended: true, reason: '过期临时文件' }],
        });
      },
    });

    assert.equal(turns, 2);
    assert.equal(plan.items.length, 1);
    assert.equal(plan.estimatedReclaimBytes, 10_000);
  });

  test('超过 maxSteps 仍未 finalize 时抛出清晰错误并记录异常步骤', async () => {
    const report = makeRichReport();
    const steps: CleanupAgentStep[] = [];

    await assert.rejects(
      () =>
        runStagedCleanupAgent({
          report,
          nowMs: NOW_MS,
          maxSteps: 2,
          onStep: (step) => steps.push(step),
          callModel: async () =>
            JSON.stringify({
              action: 'investigate',
              thought: '继续查',
              tasks: [{ tool: 'inspect_bucket', args: { bucketId: 'b1' } }],
            }),
        }),
      /未输出最终清理方案/,
    );
    assert.equal(steps[steps.length - 1]?.phase, 'error');
  });
});
