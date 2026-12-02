/**
 * 日常快捷系统控制与专注/护眼提醒定时器。
 *
 * 提供锁屏、定时关机/取消关机、打开任务管理器与清空剪贴板等快捷动作，所有命令均以参数数组执行；
 * 内置 `FocusReminderService` 维护可开关、暂停、重置的久坐/护眼提醒周期，支持回调桌宠触发伸懒腰互动。
 * 停止或 `dispose()` 后自动取消定时器且不阻止 Node 进程退出（默认 `unref`）；`dispose()` 后实例不可复用。
 * @module dsh-pet/src/manager/control/quick-actions
 */
import { defaultCommandExecutor, isAccessDeniedOutput, runPowerShellScript } from './command-runner.ts';
import {
  FocusReminderConfigSchema,
  MAX_SHUTDOWN_DELAY_SECONDS,
  MIN_SHUTDOWN_DELAY_SECONDS,
  QuickActionIdSchema,
  ScheduleShutdownParamsSchema,
} from './types.ts';
import type {
  CommandExecutor,
  ControlActionResult,
  FocusReminderConfig,
  FocusReminderEvent,
  FocusReminderSnapshot,
  QuickActionId,
  QuickActionParams,
} from './types.ts';

/** 全部支持的日常快捷操作列表（与 `QuickActionIdSchema` 保持同一真源）。 */
export const QUICK_ACTION_IDS: readonly QuickActionId[] = QuickActionIdSchema.options;

/** 专注/护眼提醒器默认配置（由 zod schema 派生，确保唯一真源）。 */
export const DEFAULT_FOCUS_REMINDER_CONFIG: FocusReminderConfig = FocusReminderConfigSchema.parse({});

/** 静态 PowerShell 清空剪贴板脚本。 */
const PS_CLEAR_CLIPBOARD_SCRIPT = 'Set-Clipboard -Value $null';

/** 一分钟对应的毫秒数。 */
const MS_PER_MINUTE = 60_000;

/** 快捷动作执行选项。 */
export interface RunQuickActionOptions {
  /** 可注入的安全命令执行器。 */
  readonly executor?: CommandExecutor;
  /** 运行平台覆写（单测用），默认 `process.platform`。 */
  readonly platform?: NodeJS.Platform;
}

/** 格式化秒数为便于阅读的中文时长描述。 */
function formatShutdownDelay(delaySeconds: number): string {
  const hours = Math.floor(delaySeconds / 3_600);
  const minutes = Math.floor((delaySeconds % 3_600) / 60);
  const seconds = delaySeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0) parts.push(`${minutes} 分钟`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} 秒`);
  return parts.join(' ');
}

/** 执行锁屏命令。 */
async function executeLockScreen(executor: CommandExecutor, platform: NodeJS.Platform): Promise<ControlActionResult> {
  let result;
  if (platform === 'win32') {
    result = await executor('rundll32.exe', ['user32.dll,LockWorkStation']);
  } else if (platform === 'darwin') {
    result = await executor('pmset', ['displaysleepnow']);
  } else {
    result = await executor('loginctl', ['lock-session']);
  }
  if (result.exitCode === 0) return { ok: true, message: '已锁定屏幕' };
  if (isAccessDeniedOutput(result.stderr, result.stdout)) {
    return { ok: false, code: 'access-denied', requiresAdmin: true, message: '权限不足，无法执行锁屏操作' };
  }
  return { ok: false, code: 'command-failed', message: `锁屏失败：${result.stderr.trim() || '未知错误'}` };
}

/** 校验定时关机延时并执行定时关机命令。 */
async function executeScheduleShutdown(
  params: QuickActionParams | undefined,
  executor: CommandExecutor,
  platform: NodeJS.Platform,
): Promise<ControlActionResult> {
  const parsed = ScheduleShutdownParamsSchema.safeParse(params ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid-argument',
      message: `定时关机秒数必须为 ${MIN_SHUTDOWN_DELAY_SECONDS} 到 ${MAX_SHUTDOWN_DELAY_SECONDS} 之间的整数`,
    };
  }
  const { delaySeconds } = parsed.data;
  const result =
    platform === 'win32'
      ? await executor('shutdown.exe', ['/s', '/t', String(delaySeconds)])
      : await executor('shutdown', ['-h', `+${Math.max(1, Math.ceil(delaySeconds / 60))}`]);

  if (result.exitCode === 0) {
    return {
      ok: true,
      message: `已设置定时关机：将在 ${formatShutdownDelay(delaySeconds)}（${delaySeconds} 秒）后关机`,
    };
  }
  if (platform === 'win32' && result.exitCode === 1190) {
    return { ok: false, code: 'command-failed', message: '系统已存在待执行的定时关机计划，请先取消后再重新设置' };
  }
  if (isAccessDeniedOutput(result.stderr, result.stdout)) {
    return { ok: false, code: 'access-denied', requiresAdmin: true, message: '权限不足，设置定时关机需要管理员权限' };
  }
  return {
    ok: false,
    code: 'command-failed',
    message: `设置定时关机失败：${result.stderr.trim() || result.stdout.trim() || '未知错误'}`,
  };
}

/** 取消已设置的定时关机任务。 */
async function executeCancelShutdown(
  executor: CommandExecutor,
  platform: NodeJS.Platform,
): Promise<ControlActionResult> {
  const result = platform === 'win32' ? await executor('shutdown.exe', ['/a']) : await executor('shutdown', ['-c']);

  if (result.exitCode === 0) return { ok: true, message: '已取消定时关机计划' };
  if (
    platform === 'win32' &&
    (result.exitCode === 1116 || /no shutdown was in progress|没有进行关机/i.test(`${result.stderr}\n${result.stdout}`))
  ) {
    return { ok: false, code: 'not-found', message: '当前没有待执行的定时关机计划' };
  }
  if (isAccessDeniedOutput(result.stderr, result.stdout)) {
    return { ok: false, code: 'access-denied', requiresAdmin: true, message: '权限不足，取消定时关机需要管理员权限' };
  }
  return {
    ok: false,
    code: 'command-failed',
    message: `取消定时关机失败：${result.stderr.trim() || result.stdout.trim() || '未知错误'}`,
  };
}

/** 打开系统任务管理器或进程监视器。 */
async function executeOpenTaskManager(
  executor: CommandExecutor,
  platform: NodeJS.Platform,
): Promise<ControlActionResult> {
  let result;
  if (platform === 'win32') {
    result = await executor('taskmgr.exe', [], { detached: true });
  } else if (platform === 'darwin') {
    result = await executor('open', ['-a', 'Activity Monitor'], { detached: true });
  } else {
    result = await executor('gnome-system-monitor', [], { detached: true });
  }
  if (result.exitCode === 0) return { ok: true, message: '已打开任务管理器' };
  return { ok: false, code: 'command-failed', message: `打开任务管理器失败：${result.stderr.trim() || '未知错误'}` };
}

/** 清空系统剪贴板内容。 */
async function executeClearClipboard(
  executor: CommandExecutor,
  platform: NodeJS.Platform,
): Promise<ControlActionResult> {
  let result;
  if (platform === 'win32') {
    result = await runPowerShellScript(executor, PS_CLEAR_CLIPBOARD_SCRIPT);
  } else if (platform === 'darwin') {
    result = await executor('osascript', ['-e', 'set the clipboard to ""']);
  } else {
    result = await executor('xclip', ['-selection', 'clipboard', '/dev/null']);
  }
  if (result.exitCode === 0) return { ok: true, message: '已清空系统剪贴板' };
  return { ok: false, code: 'command-failed', message: `清空剪贴板失败：${result.stderr.trim() || '未知错误'}` };
}

/**
 * 执行日常系统快捷控制操作。
 *
 * @param action - 快捷操作 ID（`lock-screen`、`schedule-shutdown`、`cancel-shutdown`、`open-taskmgr`、`clear-clipboard`）。
 * @param params - 可选动作参数（例如 `schedule-shutdown` 所需的 `delaySeconds`）。
 * @param options - 可注入的命令执行器与平台覆写选项。
 * @returns 结构化操作结果。
 */
export async function runQuickAction(
  action: QuickActionId,
  params?: QuickActionParams,
  options: RunQuickActionOptions = {},
): Promise<ControlActionResult> {
  const parsedAction = QuickActionIdSchema.safeParse(action);
  if (!parsedAction.success) {
    return { ok: false, code: 'invalid-argument', message: `不支持的快捷操作：${String(action)}` };
  }

  const executor = options.executor ?? defaultCommandExecutor;
  const platform = options.platform ?? process.platform;
  switch (parsedAction.data) {
    case 'lock-screen':
      return executeLockScreen(executor, platform);
    case 'schedule-shutdown':
      return executeScheduleShutdown(params, executor, platform);
    case 'cancel-shutdown':
      return executeCancelShutdown(executor, platform);
    case 'open-storage-settings':
    case 'open-apps-settings': {
      if (platform !== 'win32') return { ok: false, code: 'unsupported-platform', message: '此入口仅适用于 Windows' };
      const page = action === 'open-storage-settings' ? 'ms-settings:storagesense' : 'ms-settings:appsfeatures';
      // 仅打开系统自有的设置页，具体清理或卸载交由用户在 Windows 内决定。
      const result = await executor('explorer.exe', [page], { detached: true });
      return result.exitCode === 0
        ? { ok: true, message: '已请求打开 Windows 设置；管家没有更改文件或应用' }
        : { ok: false, code: 'command-failed', message: '无法打开 Windows 设置，请从开始菜单进入' };
    }
    case 'open-taskmgr':
      return executeOpenTaskManager(executor, platform);
    case 'clear-clipboard':
      return executeClearClipboard(executor, platform);
  }
}

/** 提醒事件监听回调。 */
export type FocusReminderListener = (event: FocusReminderEvent) => void;

/** 可注入的定时器句柄（兼容 NodeJS.Timeout 与测试替身）。 */
export type FocusTimerHandle = ReturnType<typeof setTimeout> | number | object;

/** 专注/护眼提醒服务构造选项。 */
export interface FocusReminderServiceOptions {
  /** 初始配置（未填字段采用 schema 默认值）。 */
  readonly config?: Partial<FocusReminderConfig>;
  /** 初始提醒回调（可选，也可后续通过 `subscribe` 订阅）。 */
  readonly onRemind?: FocusReminderListener;
  /** 时钟提供器（单测注入），默认 `Date.now`。 */
  readonly now?: () => number;
  /** 定时器注册器（单测注入），默认使用自动 `unref` 的 `setTimeout`。 */
  readonly setTimer?: (callback: () => void, delayMs: number) => FocusTimerHandle;
  /** 定时器取消器（单测注入），默认 `clearTimeout`。 */
  readonly clearTimer?: (handle: FocusTimerHandle) => void;
}

/** 默认定时器注册：自动 `unref()` 避免阻止 Node 进程正常退出。 */
function defaultSetTimer(callback: () => void, delayMs: number): FocusTimerHandle {
  const handle = setTimeout(callback, delayMs);
  if (typeof handle === 'object' && handle !== null && typeof handle.unref === 'function') {
    handle.unref();
  }
  return handle;
}

/** 默认定时器清理实现。 */
function defaultClearTimer(handle: FocusTimerHandle): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/**
 * 可开关的久坐/专注提醒定时服务。
 *
 * 按配置间隔周期触发休息提醒事件，支持运行中暂停保留剩余倒计时、即时重置与动态修改间隔。
 */
export class FocusReminderService {
  /** 当前已校验生效配置；统一使用 declare + 构造器赋值以兼容 ES2020 打包（不产出 @oxc-project/runtime helper）。 */
  declare private config: FocusReminderConfig;
  /** 已注册的提醒监听器集合。 */
  declare private readonly listeners: Set<FocusReminderListener>;
  /** 时钟注入函数。 */
  declare private readonly now: () => number;
  /** 定时器创建注入函数。 */
  declare private readonly setTimer: (callback: () => void, delayMs: number) => FocusTimerHandle;
  /** 定时器清理注入函数。 */
  declare private readonly clearTimer: (handle: FocusTimerHandle) => void;
  /** 当前活动定时器句柄。 */
  declare private timerHandle: FocusTimerHandle | null;
  /** 定时器世代号，防止旧回调在停止/重置后晚到触发。 */
  declare private timerToken: number;
  /** 是否处于暂停态。 */
  declare private paused: boolean;
  /** 暂停时保存的剩余毫秒数。 */
  declare private pausedRemainingMs: number;
  /** 本轮计时开始时刻（epoch ms）。 */
  declare private cycleStartedAt: number | null;
  /** 计划下次触发时刻（epoch ms）。 */
  declare private nextTriggerAt: number | null;
  /** 累计触发次数。 */
  declare private triggerCount: number;
  /** 最近一次触发时刻（epoch ms）。 */
  declare private lastTriggeredAt: number | null;
  /** 是否已销毁（销毁后不可复用）。 */
  declare private disposed: boolean;

  /**
   * 构造专注/护眼提醒服务；若初始 `config.enabled` 为 true，会立即开始计时。
   *
   * @param options - 初始配置、回调与可注入时钟/定时器。
   */
  constructor(options: FocusReminderServiceOptions = {}) {
    this.config = FocusReminderConfigSchema.parse(options.config ?? {});
    this.listeners = new Set<FocusReminderListener>();
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? defaultSetTimer;
    this.clearTimer = options.clearTimer ?? defaultClearTimer;
    this.timerHandle = null;
    this.timerToken = 0;
    this.paused = false;
    this.pausedRemainingMs = 0;
    this.cycleStartedAt = null;
    this.nextTriggerAt = null;
    this.triggerCount = 0;
    this.lastTriggeredAt = null;
    this.disposed = false;
    if (options.onRemind) {
      this.listeners.add(options.onRemind);
    }
    if (this.config.enabled) {
      this.scheduleNext(this.intervalMs());
    }
  }

  /** 返回当前生效配置副本。 */
  getConfig(): FocusReminderConfig {
    return { ...this.config };
  }

  /** 返回当前运行状态与剩余倒计时快照。 */
  getSnapshot(): FocusReminderSnapshot {
    const running = this.timerHandle !== null && !this.paused && !this.disposed;
    let remainingMs = 0;
    if (this.paused) {
      remainingMs = this.pausedRemainingMs;
    } else if (running && this.nextTriggerAt !== null) {
      remainingMs = Math.max(0, this.nextTriggerAt - this.now());
    }
    return {
      config: { ...this.config },
      running,
      paused: this.paused,
      remainingMs,
      nextTriggerAt: running ? this.nextTriggerAt : null,
      triggerCount: this.triggerCount,
      lastTriggeredAt: this.lastTriggeredAt,
    };
  }

  /**
   * 订阅专注休息提醒事件。
   *
   * @param listener - 每次周期到达时调用的回调函数。
   * @returns 取消该订阅的 disposer。
   */
  subscribe(listener: FocusReminderListener): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 更新提醒配置并同步定时器状态。
   *
   * @param patch - 部分或完整配置字段，经 zod 校验后生效。
   * @returns 更新后的状态快照。
   * @throws {Error} 实例已销毁或配置字段不合法时。
   */
  configure(patch: Partial<FocusReminderConfig>): FocusReminderSnapshot {
    this.assertNotDisposed();
    const nextConfig = FocusReminderConfigSchema.parse({ ...this.config, ...patch });
    const intervalChanged = nextConfig.intervalMinutes !== this.config.intervalMinutes;
    this.config = nextConfig;

    if (!nextConfig.enabled) {
      this.clearActiveTimer();
      this.paused = false;
      this.pausedRemainingMs = 0;
      this.cycleStartedAt = null;
      return this.getSnapshot();
    }

    if (this.paused) {
      if (intervalChanged) {
        this.pausedRemainingMs = Math.min(this.pausedRemainingMs, this.intervalMs());
      }
      return this.getSnapshot();
    }

    if (this.timerHandle === null || intervalChanged) {
      this.scheduleNext(this.intervalMs());
    }
    return this.getSnapshot();
  }

  /** 启动或继续专注提醒计时。 */
  start(): FocusReminderSnapshot {
    this.assertNotDisposed();
    this.config = { ...this.config, enabled: true };
    if (this.paused) {
      return this.resume();
    }
    if (this.timerHandle === null) {
      this.scheduleNext(this.intervalMs());
    }
    return this.getSnapshot();
  }

  /** 暂停当前倒计时并保留剩余时间。 */
  pause(): FocusReminderSnapshot {
    this.assertNotDisposed();
    if (this.timerHandle === null || this.paused) {
      return this.getSnapshot();
    }
    const remaining = this.nextTriggerAt !== null ? Math.max(0, this.nextTriggerAt - this.now()) : this.intervalMs();
    this.clearActiveTimer();
    this.paused = true;
    this.pausedRemainingMs = remaining;
    return this.getSnapshot();
  }

  /** 从暂停状态恢复倒计时。 */
  resume(): FocusReminderSnapshot {
    this.assertNotDisposed();
    if (!this.paused) return this.getSnapshot();
    const delayMs = this.pausedRemainingMs > 0 ? this.pausedRemainingMs : this.intervalMs();
    this.paused = false;
    this.pausedRemainingMs = 0;
    this.config = { ...this.config, enabled: true };
    this.scheduleNext(delayMs);
    return this.getSnapshot();
  }

  /** 立即将倒计时重置为完整间隔（若已启用且未暂停则立刻重新计时）。 */
  reset(): FocusReminderSnapshot {
    this.assertNotDisposed();
    const fullMs = this.intervalMs();
    if (this.paused) {
      this.pausedRemainingMs = fullMs;
      return this.getSnapshot();
    }
    if (this.config.enabled) {
      this.scheduleNext(fullMs);
    }
    return this.getSnapshot();
  }

  /** 关闭提醒开关并停止当前定时器。 */
  stop(): FocusReminderSnapshot {
    this.assertNotDisposed();
    this.config = { ...this.config, enabled: false };
    this.clearActiveTimer();
    this.paused = false;
    this.pausedRemainingMs = 0;
    this.cycleStartedAt = null;
    return this.getSnapshot();
  }

  /** 销毁服务：停止定时器并清空全部监听器，之后实例不可再使用。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearActiveTimer();
    this.paused = false;
    this.pausedRemainingMs = 0;
    this.cycleStartedAt = null;
    this.listeners.clear();
  }

  /** 计算当前配置的间隔毫秒数。 */
  private intervalMs(): number {
    return this.config.intervalMinutes * MS_PER_MINUTE;
  }

  /** 校验实例尚未销毁。 */
  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('FocusReminderService 已销毁，不可继续操作');
    }
  }

  /** 清理活动定时器并递增世代号。 */
  private clearActiveTimer(): void {
    this.timerToken += 1;
    if (this.timerHandle !== null) {
      this.clearTimer(this.timerHandle);
      this.timerHandle = null;
    }
    this.nextTriggerAt = null;
  }

  /** 排程下一轮提醒定时器。 */
  private scheduleNext(delayMs: number): void {
    this.clearActiveTimer();
    const token = this.timerToken;
    const nowMs = this.now();
    this.cycleStartedAt = nowMs;
    this.nextTriggerAt = nowMs + delayMs;
    this.timerHandle = this.setTimer(() => {
      this.handleTimerFired(token);
    }, delayMs);
  }

  /** 处理定时器到达：校验世代号、广播事件并自动排程下一周期。 */
  private handleTimerFired(token: number): void {
    if (this.disposed || token !== this.timerToken || !this.config.enabled || this.paused) return;
    const triggeredAt = this.now();
    const elapsedMs = this.cycleStartedAt !== null ? Math.max(0, triggeredAt - this.cycleStartedAt) : this.intervalMs();
    this.triggerCount += 1;
    this.lastTriggeredAt = triggeredAt;
    this.timerHandle = null;
    this.nextTriggerAt = null;

    const event: FocusReminderEvent = {
      triggeredAt,
      elapsedMs,
      triggerCount: this.triggerCount,
      intervalMinutes: this.config.intervalMinutes,
      breakMinutes: this.config.breakMinutes,
      message: this.config.message,
    };

    // 先自动排程下一周期，允许监听器在回调内部主动 pause() 或 stop() 覆写。
    this.scheduleNext(this.intervalMs());

    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 单个监听器异常不得中断其他监听器或定时循环。
      }
    }
  }
}
