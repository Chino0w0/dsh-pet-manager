/**
 * 电脑体检与健康评分纯函数单元测试：覆盖权重总和、等级边界、各维度分段扣分与异常输入兜底。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HEALTH_WEIGHTS, computeHealthReport } from './health.ts';
import type { SystemSnapshot } from './types.ts';

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

function makeFullSnapshot(opts: {
  cpuPercent: number;
  memoryPercent: number;
  diskUsedPercent: number;
  tempCelsius?: number;
  tempAvailable?: boolean;
  tempReason?: string;
}): SystemSnapshot {
  return {
    timestampMs: 123_456,
    switches: {
      enabled: true,
      cpuEnabled: true,
      memoryEnabled: true,
      diskEnabled: true,
      networkEnabled: false,
      temperatureEnabled: true,
    },
    cpu: { usagePercent: opts.cpuPercent, cores: 8, model: 'Mock CPU', speedMhz: 3600 },
    memory: {
      totalBytes: 16 * GIB,
      usedBytes: Math.round((opts.memoryPercent / 100) * 16 * GIB),
      freeBytes: Math.round(((100 - opts.memoryPercent) / 100) * 16 * GIB),
      usedPercent: opts.memoryPercent,
    },
    disk: {
      drives: [
        {
          mount: 'C:',
          totalBytes: 500 * GIB,
          usedBytes: Math.round((opts.diskUsedPercent / 100) * 500 * GIB),
          freeBytes: Math.round(((100 - opts.diskUsedPercent) / 100) * 500 * GIB),
          usedPercent: opts.diskUsedPercent,
        },
      ],
      totalBytes: 500 * GIB,
      usedBytes: Math.round((opts.diskUsedPercent / 100) * 500 * GIB),
      freeBytes: Math.round(((100 - opts.diskUsedPercent) / 100) * 500 * GIB),
      usedPercent: opts.diskUsedPercent,
      maxUsedPercent: opts.diskUsedPercent,
      hottestMount: 'C:',
      cached: false,
    },
    temperature:
      opts.tempAvailable === false
        ? { available: false, reason: opts.tempReason ?? '无权限读取传感器' }
        : { available: true, celsius: opts.tempCelsius ?? 45, source: 'LibreHardwareMonitor' },
    alerts: [],
  };
}

describe('computeHealthReport —— 权重、边界与纯函数确定性', () => {
  test('清单项没有性能权重，其余项目参与归一化', () => {
    const sum = Object.values(HEALTH_WEIGHTS).reduce((acc, w) => acc + w, 0);
    assert.equal(sum, 80);
    assert.equal(HEALTH_WEIGHTS.contextMenu, 0);
  });

  test('空输入 → 不伪造满分，七项均未观测', () => {
    const report = computeHealthReport();
    assert.equal(report.score, null);
    assert.equal(report.checkedCount, 0);
    assert.equal(report.grade, 'unknown');
    assert.equal(report.issueCount, 0);
    assert.equal(report.checkedAtMs, 0);
    assert.equal(report.items.length, 7);
    assert.ok(report.items.every((item) => item.status === 'skipped' && item.deduction === 0 && !item.suggestion));
  });

  test('全部维度健康 → 满分 100 (excellent)，7 项均 ok 且无优化建议', () => {
    const input = {
      snapshot: makeFullSnapshot({ cpuPercent: 18, memoryPercent: 42, diskUsedPercent: 55, tempCelsius: 48 }),
      junkBytes: 50 * MIB,
      startupCount: 4,
      contextMenuCount: 5,
    };
    const r1 = computeHealthReport(input);
    const r2 = computeHealthReport(input);

    assert.deepEqual(r1, r2, '纯函数相同输入必须产出完全一致的报告');
    assert.equal(r1.score, 100);
    assert.equal(r1.grade, 'excellent');
    assert.equal(r1.issueCount, 0);
    assert.equal(r1.checkedAtMs, 123_456);
    assert.ok(r1.items.every((item) => item.status === 'ok' && item.deduction === 0 && !item.suggestion));
  });

  test('全部维度触达临界值 → 0 分 (warning)，只有五项实测压力触发建议', () => {
    const report = computeHealthReport({
      snapshot: makeFullSnapshot({ cpuPercent: 96, memoryPercent: 95, diskUsedPercent: 96, tempCelsius: 92 }),
      junkBytes: 8 * GIB,
      startupCount: 25,
      contextMenuCount: 24,
      checkedAtMs: 999_000,
    });

    assert.equal(report.score, 0);
    assert.equal(report.grade, 'warning');
    assert.equal(report.issueCount, 5);
    assert.equal(report.checkedAtMs, 999_000);
    assert.ok(
      report.items
        .filter((item) => item.maxDeduction > 0)
        .every((item) => item.status === 'critical' && item.deduction === item.maxDeduction),
    );
    assert.ok(
      report.items
        .filter((item) => item.maxDeduction > 0)
        .every((item) => item.suggestion !== undefined && item.suggestion.label.length > 0),
    );

    const actions = new Set(report.items.flatMap((item) => (item.suggestion ? [item.suggestion.actionId] : [])));
    assert.deepEqual(actions, new Set(['open-processes', 'clean-junk', 'check-cooling']));
  });

  test('菜单与启动项数量不能说明电脑卡顿，不触发优化建议', () => {
    const inventory = computeHealthReport({ startupCount: 100, contextMenuCount: 100 });
    assert.equal(inventory.score, null);
    assert.equal(inventory.checkedCount, 2);
    assert.equal(inventory.issueCount, 0);
    const measured = {
      snapshot: makeFullSnapshot({ cpuPercent: 85, memoryPercent: 30, diskUsedPercent: 40, tempCelsius: 45 }),
    };
    assert.equal(
      computeHealthReport(measured).score,
      computeHealthReport({ ...measured, contextMenuCount: 80, startupCount: 40 }).score,
    );
  });

  test('温度不可用与非法数值（负数 / NaN / Infinity）安全降级不扣分', () => {
    const report = computeHealthReport({
      snapshot: makeFullSnapshot({
        cpuPercent: 20,
        memoryPercent: 30,
        diskUsedPercent: 40,
        tempAvailable: false,
        tempReason: '需要管理员权限',
      }),
      junkBytes: -500,
      startupCount: Number.NaN,
      contextMenuCount: Number.POSITIVE_INFINITY,
    });

    assert.equal(report.score, 100);
    assert.equal(report.grade, 'excellent');
    const tempItem = report.items.find((item) => item.category === 'temperature');
    const junkItem = report.items.find((item) => item.category === 'junk');
    const startupItem = report.items.find((item) => item.category === 'startup');
    const menuItem = report.items.find((item) => item.category === 'contextMenu');

    assert.equal(tempItem?.status, 'skipped');
    assert.equal(tempItem?.summary, '需要管理员权限');
    assert.equal(junkItem?.status, 'ok');
    assert.equal(junkItem?.deduction, 0);
    assert.equal(startupItem?.status, 'skipped');
    assert.equal(menuItem?.status, 'skipped');
  });

  test('各维度中档警告阈值精确扣分', () => {
    const report = computeHealthReport({
      snapshot: makeFullSnapshot({ cpuPercent: 65, memoryPercent: 70, diskUsedPercent: 78, tempCelsius: 70 }),
      junkBytes: 300 * MIB,
      startupCount: 8,
      contextMenuCount: 9,
    });
    // 仅按五项可判断的数据归一化；清单数量不扣分。
    assert.equal(report.score, 69);
    assert.equal(report.grade, 'attention');
    assert.equal(report.issueCount, 5);
    assert.ok(report.items.filter((item) => item.maxDeduction > 0).every((item) => item.status === 'warning'));
  });
});
