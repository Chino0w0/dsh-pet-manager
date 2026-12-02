/**
 * 日常快捷控制与专注/护眼提醒服务单元测试。
 *
 * 快捷命令 100% 走 mock 执行器；定时器测试使用可控虚拟时钟与调度器，无任何真实 sleep 与系统副作用。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  DEFAULT_FOCUS_REMINDER_CONFIG,
  FocusReminderService,
  QUICK_ACTION_IDS,
  runQuickAction,
} from './quick-actions.ts';
import type { CommandExecOptions, CommandExecutor, FocusReminderEvent, QuickActionId } from './types.ts';

interface RecordedCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options?: CommandExecOptions;
}

/** 可控虚拟时钟与定时器调度器，用于精确验证提醒周期、暂停与重置。 */
function createFakeScheduler(initialNow = 1_700_000_000_000) {
  let currentNow = initialNow;
  let nextHandleId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();

  const setTimer = (callback: () => void, delayMs: number): number => {
    const id = nextHandleId;
    nextHandleId += 1;
    timers.set(id, { runAt: currentNow + delayMs, callback });
    return id;
  };

  const clearTimer = (handle: unknown): void => {
    if (typeof handle === 'number') timers.delete(handle);
  };

  const advanceBy = (ms: number): void => {
    const targetTime = currentNow + ms;
    while (true) {
      let nextId: number | null = null;
      let earliestRunAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of timers.entries()) {
        if (entry.runAt <= targetTime && entry.runAt < earliestRunAt) {
          earliestRunAt = entry.runAt;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = timers.get(nextId)!;
      timers.delete(nextId);
      currentNow = entry.runAt;
      entry.callback();
    }
    currentNow = targetTime;
  };

  return {
    now: () => currentNow,
    setTimer,
    clearTimer,
    advanceBy,
    activeTimerCount: () => timers.size,
  };
}

describe('runQuickAction —— 日常快捷控制命令', () => {
  test('Windows 下五种快捷动作均通过参数数组安全调用', async () => {
    assert.deepEqual(QUICK_ACTION_IDS, [
      'lock-screen',
      'schedule-shutdown',
      'cancel-shutdown',
      'open-taskmgr',
      'clear-clipboard',
      'open-storage-settings',
      'open-apps-settings',
    ]);
    const calls: RecordedCall[] = [];
    const executor: CommandExecutor = async (command, args, options) => {
      calls.push({ command, args, options });
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    assert.equal((await runQuickAction('lock-screen', undefined, { platform: 'win32', executor })).ok, true);
    assert.equal(
      (await runQuickAction('schedule-shutdown', { delaySeconds: 600 }, { platform: 'win32', executor })).ok,
      true,
    );
    assert.equal((await runQuickAction('cancel-shutdown', undefined, { platform: 'win32', executor })).ok, true);
    assert.equal((await runQuickAction('open-taskmgr', undefined, { platform: 'win32', executor })).ok, true);
    assert.equal((await runQuickAction('clear-clipboard', undefined, { platform: 'win32', executor })).ok, true);

    assert.equal(calls[0].command, 'rundll32.exe');
    assert.deepEqual(calls[0].args, ['user32.dll,LockWorkStation']);

    assert.equal(calls[1].command, 'shutdown.exe');
    assert.deepEqual(calls[1].args, ['/s', '/t', '600']);

    assert.equal(calls[2].command, 'shutdown.exe');
    assert.deepEqual(calls[2].args, ['/a']);

    assert.equal(calls[3].command, 'taskmgr.exe');
    assert.deepEqual(calls[3].args, []);
    assert.equal(calls[3].options?.detached, true);

    assert.equal(calls[4].command, 'powershell.exe');
    assert.equal(calls[4].args[calls[4].args.length - 1], 'Set-Clipboard -Value $null');
  });

  test('系统瘦身入口只打开固定设置页，不接受任意命令或在非 Windows 上启动程序', async () => {
    const calls: string[][] = [];
    const executor: CommandExecutor = async (file, args) => {
      calls.push([file, ...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    for (const action of ['open-storage-settings', 'open-apps-settings'] as const) {
      assert.equal((await runQuickAction(action, undefined, { executor, platform: 'win32' })).ok, true);
      assert.equal((await runQuickAction(action, undefined, { executor, platform: 'linux' })).ok, false);
    }
    assert.deepEqual(calls, [
      ['explorer.exe', 'ms-settings:storagesense'],
      ['explorer.exe', 'ms-settings:appsfeatures'],
    ]);
  });

  test('schedule-shutdown 严格校验秒数区间 60..86400，非法值绝不触发命令执行', async () => {
    const calls: RecordedCall[] = [];
    const executor: CommandExecutor = async (command, args, options) => {
      calls.push({ command, args, options });
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    for (const badParams of [
      undefined,
      {},
      { delaySeconds: 59 },
      { delaySeconds: 86_401 },
      { delaySeconds: 120.5 },
      { delaySeconds: Number.NaN },
    ]) {
      const res = await runQuickAction('schedule-shutdown', badParams, { platform: 'win32', executor });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'invalid-argument');
    }
    assert.equal(calls.length, 0);

    // 边界值 60 与 86400 均合法
    assert.equal(
      (await runQuickAction('schedule-shutdown', { delaySeconds: 60 }, { platform: 'win32', executor })).ok,
      true,
    );
    assert.equal(
      (await runQuickAction('schedule-shutdown', { delaySeconds: 86_400 }, { platform: 'win32', executor })).ok,
      true,
    );
    assert.equal(calls.length, 2);
  });

  test('处理 cancel-shutdown 1116 无任务、未知动作与 POSIX 平台分支', async () => {
    const noPlanExecutor: CommandExecutor = async () => ({
      exitCode: 1116,
      stdout: '',
      stderr: 'Unable to abort the system shutdown because no shutdown was in progress.(1116)',
    });
    const noPlan = await runQuickAction('cancel-shutdown', undefined, { platform: 'win32', executor: noPlanExecutor });
    assert.equal(noPlan.ok, false);
    assert.equal(noPlan.code, 'not-found');

    const unknown = await runQuickAction('format-c' as QuickActionId, undefined, {
      platform: 'win32',
      executor: noPlanExecutor,
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'invalid-argument');

    const posixCalls: RecordedCall[] = [];
    const posixExecutor: CommandExecutor = async (command, args, options) => {
      posixCalls.push({ command, args, options });
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    await runQuickAction('lock-screen', undefined, { platform: 'linux', executor: posixExecutor });
    await runQuickAction('schedule-shutdown', { delaySeconds: 90 }, { platform: 'linux', executor: posixExecutor });
    assert.deepEqual(posixCalls[0].command, 'loginctl');
    assert.deepEqual(posixCalls[1].args, ['-h', '+2']);
  });
});

describe('FocusReminderService —— 专注/护眼提醒周期、暂停、重置与清理', () => {
  test('默认配置关闭且间隔 45 分钟，开启后按周期连续触发并支持暂停/恢复/重置', () => {
    assert.equal(DEFAULT_FOCUS_REMINDER_CONFIG.enabled, false);
    assert.equal(DEFAULT_FOCUS_REMINDER_CONFIG.intervalMinutes, 45);

    const scheduler = createFakeScheduler();
    const events: FocusReminderEvent[] = [];
    const service = new FocusReminderService({
      config: { enabled: true, intervalMinutes: 45, breakMinutes: 5 },
      onRemind: (event) => events.push(event),
      now: scheduler.now,
      setTimer: scheduler.setTimer,
      clearTimer: scheduler.clearTimer,
    });

    assert.equal(service.getSnapshot().running, true);
    assert.equal(service.getSnapshot().remainingMs, 45 * 60_000);

    // 经过 20 分钟后暂停，剩余时间应锁定为 25 分钟
    scheduler.advanceBy(20 * 60_000);
    const pausedSnap = service.pause();
    assert.equal(pausedSnap.paused, true);
    assert.equal(pausedSnap.running, false);
    assert.equal(pausedSnap.remainingMs, 25 * 60_000);
    assert.equal(scheduler.activeTimerCount(), 0);

    // 暂停期间时间流逝 1 小时不会触发提醒
    scheduler.advanceBy(60 * 60_000);
    assert.equal(events.length, 0);

    // 恢复后只需再过 25 分钟触发第 1 次提醒
    service.resume();
    scheduler.advanceBy(24 * 60_000);
    assert.equal(events.length, 0);
    scheduler.advanceBy(1 * 60_000);
    assert.equal(events.length, 1);
    assert.equal(events[0].triggerCount, 1);
    assert.equal(events[0].intervalMinutes, 45);
    assert.equal(events[0].breakMinutes, 5);

    // 经过 10 分钟后手动重置，需重新等待完整 45 分钟才触发第 2 次
    scheduler.advanceBy(10 * 60_000);
    service.reset();
    scheduler.advanceBy(44 * 60_000);
    assert.equal(events.length, 1);
    scheduler.advanceBy(1 * 60_000);
    assert.equal(events.length, 2);
    assert.equal(events[1].triggerCount, 2);

    // 暂停状态下 reset 会重置保留的剩余时间但不自动恢复运行
    service.pause();
    scheduler.advanceBy(5 * 60_000);
    const resetWhilePaused = service.reset();
    assert.equal(resetWhilePaused.paused, true);
    assert.equal(resetWhilePaused.remainingMs, 45 * 60_000);
    assert.equal(scheduler.activeTimerCount(), 0);

    service.dispose();
    assert.equal(scheduler.activeTimerCount(), 0);
  });

  test('动态配置校验、subscribe 退订、监听器容错与 dispose 后禁止复用', () => {
    const scheduler = createFakeScheduler();
    const received: number[] = [];
    const service = new FocusReminderService({
      now: scheduler.now,
      setTimer: scheduler.setTimer,
      clearTimer: scheduler.clearTimer,
    });

    const offBroken = service.subscribe(() => {
      throw new Error('listener boom');
    });
    const offHealthy = service.subscribe((event) => {
      received.push(event.triggerCount);
    });

    // 非法间隔抛出校验异常且不污染旧配置
    assert.throws(() => service.configure({ intervalMinutes: 0 }));
    assert.equal(service.getConfig().intervalMinutes, 45);

    // 动态开启并改为 10 分钟间隔
    service.configure({ enabled: true, intervalMinutes: 10, message: '站起来喝口水' });
    scheduler.advanceBy(10 * 60_000);
    assert.deepEqual(received, [1]);

    // 退订后不再接收
    offBroken();
    offHealthy();
    scheduler.advanceBy(10 * 60_000);
    assert.deepEqual(received, [1]);

    // stop 后清除活动定时器
    const stopped = service.stop();
    assert.equal(stopped.running, false);
    assert.equal(stopped.config.enabled, false);
    assert.equal(scheduler.activeTimerCount(), 0);

    // dispose 后再调用方法报错
    service.dispose();
    assert.throws(() => service.start());
  });
});
