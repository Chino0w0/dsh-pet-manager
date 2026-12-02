/**
 * 桌宠系统监控状态联动引擎：通过连续超阈值防抖、恢复滞回与冷却期生成标准桌宠互动指令。
 * 只负责根据 `SystemSnapshot` 产出声明式指令，不直接操作渲染层或宿主路由。
 * 当 `petLinkageEnabled === false` 或对应监控指标开关关闭时保持完全静默。
 * @module dsh-pet/src/manager/monitor/linkage
 */
import { z } from 'zod';
import { DEFAULT_MONITOR_OPTIONS, DEFAULT_MONITOR_THRESHOLDS, MonitorThresholdsSchema } from './types.ts';
import type { MonitorAlert, MonitorAlertMetric, MonitorThresholds, SystemSnapshot } from './types.ts';

/** 高负载告警时对应的桌宠工作状态动画名（与 `assets/config.jsonc` `events.workStatus[5]` 对齐）。 */
export const PET_LINKAGE_ALERT_ANIM = '工作状态-垂头叹气冒汗';

/** 负载回落恢复正常时对应的桌宠工作状态动画名（与 `assets/config.jsonc` `events.workStatus[4]` 对齐）。 */
export const PET_LINKAGE_RECOVERED_ANIM = '工作状态-雀跃庆祝';

/** 参与桌宠状态联动的全部指标顺序。 */
const LINKAGE_METRICS: readonly MonitorAlertMetric[] = ['cpu', 'memory', 'disk', 'temperature'];

/** 桌宠联动指令类型。 */
export type PetLinkageKind = 'alert' | 'recovered';

/** 桌宠联动映射的工作状态档位。 */
export type PetLinkageWorkState = 'error' | 'success';

/** 桌宠状态联动标准指令。 */
export interface PetLinkageDirective {
  readonly kind: PetLinkageKind;
  readonly workState: PetLinkageWorkState;
  /** 建议播放的桌宠动画名。 */
  readonly anim?: string;
  /** 面向用户的贴心中文提示文案。 */
  readonly text: string;
  /** 关联的系统监控指标。 */
  readonly metric: MonitorAlertMetric;
  /** 触发或恢复时的当前观测值（百分比或摄氏度）。 */
  readonly value?: number;
  /** 对应告警阈值。 */
  readonly threshold?: number;
  /** 关联磁盘挂载点（仅 `disk` 指标可能存在）。 */
  readonly mount?: string;
  /** 指令产出时间戳（Unix 毫秒）。 */
  readonly timestampMs: number;
}

/** 桌宠状态联动引擎配置。 */
export interface PetLinkageOptions {
  /** 是否启用桌宠状态联动提醒；关闭时完全静默。 */
  readonly petLinkageEnabled: boolean;
  /** 同一指标两次告警指令之间的最小冷却期（毫秒，默认 120000）。 */
  readonly cooldownMs: number;
  /** 连续超阈值多少次才触发告警（防抖次数，默认 3）。 */
  readonly alertConsecutiveCount: number;
  /** 告警激活后连续正常多少次才触发恢复庆祝（默认 2）。 */
  readonly recoverConsecutiveCount: number;
  /** 恢复判定的滞回余量（防止阈值边缘反复抖动，默认 5；设为 0 关闭滞回）。 */
  readonly recoveryHysteresis: number;
  /** 各项指标的参考阈值。 */
  readonly thresholds: MonitorThresholds;
}

/** 联动配置局部更新类型。 */
export type PartialPetLinkageOptions = Partial<Omit<PetLinkageOptions, 'thresholds'>> & {
  readonly thresholds?: Partial<MonitorThresholds>;
};

/** 可订阅快照更新的最小监控源接口（避免运行时反向依赖 `collector.ts`）。 */
export interface SnapshotSubscribable {
  onSnapshot(listener: (snapshot: SystemSnapshot) => void): () => void;
}

/** 桌宠状态联动默认配置。 */
export const DEFAULT_PET_LINKAGE_OPTIONS: PetLinkageOptions = Object.freeze({
  petLinkageEnabled: DEFAULT_MONITOR_OPTIONS.petLinkageEnabled,
  cooldownMs: DEFAULT_MONITOR_OPTIONS.cooldownMs,
  alertConsecutiveCount: 3,
  recoverConsecutiveCount: 2,
  recoveryHysteresis: 5,
  thresholds: DEFAULT_MONITOR_THRESHOLDS,
});

/** 桌宠状态联动配置的 Zod 校验 schema。 */
export const PetLinkageOptionsSchema = z.object({
  petLinkageEnabled: z.boolean().default(DEFAULT_PET_LINKAGE_OPTIONS.petLinkageEnabled),
  cooldownMs: z.number().int().min(0).max(3_600_000).default(DEFAULT_PET_LINKAGE_OPTIONS.cooldownMs),
  alertConsecutiveCount: z.number().int().min(1).max(60).default(DEFAULT_PET_LINKAGE_OPTIONS.alertConsecutiveCount),
  recoverConsecutiveCount: z.number().int().min(1).max(60).default(DEFAULT_PET_LINKAGE_OPTIONS.recoverConsecutiveCount),
  recoveryHysteresis: z.number().finite().min(0).max(50).default(DEFAULT_PET_LINKAGE_OPTIONS.recoveryHysteresis),
  thresholds: MonitorThresholdsSchema.default(DEFAULT_MONITOR_THRESHOLDS),
});

/** 单个指标的内部状态机记录。 */
interface MetricLinkageState {
  alertActive: boolean;
  breachStreak: number;
  recoverStreak: number;
  lastAlertAtMs: number;
  activeThreshold?: number;
  activeMount?: string;
}

/** 从快照读取指定指标是否启用及其当前观测值。 */
function extractMetricReading(
  snapshot: SystemSnapshot,
  metric: MonitorAlertMetric,
): { readonly enabled: boolean; readonly value?: number; readonly mount?: string } {
  switch (metric) {
    case 'cpu':
      return snapshot.switches.cpuEnabled && snapshot.cpu !== undefined
        ? { enabled: true, value: snapshot.cpu.usagePercent }
        : { enabled: false };
    case 'memory':
      return snapshot.switches.memoryEnabled && snapshot.memory !== undefined
        ? { enabled: true, value: snapshot.memory.usedPercent }
        : { enabled: false };
    case 'disk':
      return snapshot.switches.diskEnabled && snapshot.disk !== undefined && snapshot.disk.drives.length > 0
        ? { enabled: true, value: snapshot.disk.maxUsedPercent, mount: snapshot.disk.hottestMount }
        : { enabled: false };
    case 'temperature':
      return snapshot.switches.temperatureEnabled &&
        snapshot.temperature !== undefined &&
        snapshot.temperature.available &&
        snapshot.temperature.celsius !== undefined
        ? { enabled: true, value: snapshot.temperature.celsius }
        : { enabled: false };
  }
}

/** 根据指标类型读取配置中的对应阈值。 */
function thresholdForMetric(thresholds: MonitorThresholds, metric: MonitorAlertMetric): number {
  switch (metric) {
    case 'cpu':
      return thresholds.cpuPercent;
    case 'memory':
      return thresholds.memoryPercent;
    case 'disk':
      return thresholds.diskUsedPercent;
    case 'temperature':
      return thresholds.tempCelsius;
  }
}

/** 生成告警时的桌宠贴心提醒文案。 */
function formatAlertText(metric: MonitorAlertMetric, value: number, mount?: string): string {
  switch (metric) {
    case 'cpu':
      return `CPU 占用飙到 ${value}% 啦，电脑有点喘不过气，要不要看看后台进程？`;
    case 'memory':
      return `内存已经用到 ${value}% 咯，有点拥挤，关掉几个闲置标签页会轻松很多~`;
    case 'disk':
      return `${mount ? `${mount} 盘` : '磁盘'}空间已用 ${value}% 啦，快装不下咯，要不要清理下垃圾？`;
    case 'temperature':
      return `硬件温度升到 ${value}°C 啦，机身好烫，记得留意散热哦！`;
  }
}

/** 生成恢复正常时的桌宠庆祝文案。 */
function formatRecoveredText(metric: MonitorAlertMetric, value: number | undefined, mount?: string): string {
  const reading = value !== undefined ? `${value}` : '';
  switch (metric) {
    case 'cpu':
      return reading ? `CPU 占用回落到 ${reading}% 啦，电脑重新轻快起来咯~` : 'CPU 负载恢复正常啦，电脑轻快多咯~';
    case 'memory':
      return reading ? `内存压力降到 ${reading}% 啦，空间宽敞多咯！` : '内存占用恢复正常啦，可以安心继续工作！';
    case 'disk':
      return reading
        ? `${mount ? `${mount} 盘` : '磁盘'}空间恢复充裕啦（已用 ${reading}%），干得漂亮！`
        : '磁盘可用空间恢复充裕啦，干得漂亮！';
    case 'temperature':
      return reading ? `硬件温度降回 ${reading}°C 啦，凉快下来真舒服~` : '硬件温度回落到安全范围啦，真舒服~';
  }
}

/** 解析并合并桌宠联动配置。 */
function parsePetLinkageOptions(
  raw?: PartialPetLinkageOptions,
  base: PetLinkageOptions = DEFAULT_PET_LINKAGE_OPTIONS,
): PetLinkageOptions {
  if (!raw) return PetLinkageOptionsSchema.parse(base);
  return PetLinkageOptionsSchema.parse({
    ...base,
    ...raw,
    thresholds: {
      ...base.thresholds,
      ...raw.thresholds,
    },
  });
}

/** 创建空闲初始状态的指标状态机映射。 */
function createInitialStates(): Record<MonitorAlertMetric, MetricLinkageState> {
  const blank = (): MetricLinkageState => ({
    alertActive: false,
    breachStreak: 0,
    recoverStreak: 0,
    lastAlertAtMs: Number.NEGATIVE_INFINITY,
  });
  return {
    cpu: blank(),
    memory: blank(),
    disk: blank(),
    temperature: blank(),
  };
}

/** 桌宠状态联动引擎：对系统监控快照进行防抖、冷却与恢复判定，产出标准桌宠互动指令。 */
export class PetMonitorLinkage {
  // 类字段一律 declare + 构造器赋值，避免 es2020 打包产物引入未声明的 @oxc-project/runtime helper。
  /** 当前生效配置。 */
  declare private options: PetLinkageOptions;
  /** 各指标独立防抖与冷却状态。 */
  declare private states: Record<MonitorAlertMetric, MetricLinkageState>;

  constructor(options?: PartialPetLinkageOptions) {
    this.options = parsePetLinkageOptions(options);
    this.states = createInitialStates();
  }

  /** 返回当前联动配置的只读副本。 */
  getOptions(): PetLinkageOptions {
    return {
      ...this.options,
      thresholds: { ...this.options.thresholds },
    };
  }

  /**
   * 增量更新联动配置；关闭 `petLinkageEnabled` 时会清空所有连续计数以防重开瞬间误报。
   *
   * @param patch - 需要修改的配置项。
   * @returns 更新后的完整联动配置。
   */
  updateOptions(patch: PartialPetLinkageOptions): PetLinkageOptions {
    this.options = parsePetLinkageOptions(patch, this.options);
    if (!this.options.petLinkageEnabled) {
      this.clearTransientStreaks();
    }
    return this.getOptions();
  }

  /** 返回当前仍处于活跃告警态的指标列表。 */
  getActiveAlertMetrics(): readonly MonitorAlertMetric[] {
    return LINKAGE_METRICS.filter((metric) => this.states[metric].alertActive);
  }

  /** 重置全部指标的防抖、告警态与冷却计时。 */
  reset(): void {
    this.states = createInitialStates();
  }

  /**
   * 消费一条系统快照并产出需要触发的桌宠联动指令。
   *
   * @param snapshot - 本次采集的系统监控快照。
   * @param nowMs - 可选当前时间戳（毫秒，默认取 `snapshot.timestampMs`）。
   * @returns 本拍应下发给桌宠的指令列表（静默或冷却期内返回空数组）。
   */
  evaluate(snapshot: SystemSnapshot, nowMs: number = snapshot.timestampMs): readonly PetLinkageDirective[] {
    if (!this.options.petLinkageEnabled || !snapshot.switches.enabled) {
      if (!snapshot.switches.enabled) {
        this.clearAllActive();
      } else {
        this.clearTransientStreaks();
      }
      return [];
    }

    const alertsByMetric = new Map<MonitorAlertMetric, MonitorAlert>();
    for (const alert of snapshot.alerts) {
      alertsByMetric.set(alert.metric, alert);
    }

    const directives: PetLinkageDirective[] = [];
    for (const metric of LINKAGE_METRICS) {
      const directive = this.evaluateMetric(metric, snapshot, alertsByMetric.get(metric), nowMs);
      if (directive !== null) directives.push(directive);
    }
    return directives;
  }

  /**
   * 将联动引擎直接挂接到 `SystemMonitorService`，自动转发产出的联动指令。
   *
   * @param source - 提供 `onSnapshot` 的监控服务实例。
   * @param onDirective - 指令回调处理器。
   * @returns 解除挂接的 disposer。
   */
  attach(source: SnapshotSubscribable, onDirective: (directive: PetLinkageDirective) => void): () => void {
    return source.onSnapshot((snapshot) => {
      const directives = this.evaluate(snapshot);
      for (const directive of directives) {
        onDirective(directive);
      }
    });
  }

  /** 推进单个指标的防抖 / 冷却 / 恢复状态机。 */
  private evaluateMetric(
    metric: MonitorAlertMetric,
    snapshot: SystemSnapshot,
    alert: MonitorAlert | undefined,
    nowMs: number,
  ): PetLinkageDirective | null {
    const state = this.states[metric];
    const reading = extractMetricReading(snapshot, metric);
    if (!reading.enabled) {
      // 指标开关关闭或传感器不可用时静默清空状态，绝不伪造恢复庆祝。
      state.alertActive = false;
      state.breachStreak = 0;
      state.recoverStreak = 0;
      state.activeThreshold = undefined;
      state.activeMount = undefined;
      return null;
    }

    if (alert !== undefined) {
      state.recoverStreak = 0;
      state.breachStreak += 1;
      if (state.alertActive || state.breachStreak < this.options.alertConsecutiveCount) {
        return null;
      }
      if (nowMs - state.lastAlertAtMs < this.options.cooldownMs) {
        return null;
      }
      state.alertActive = true;
      state.lastAlertAtMs = nowMs;
      state.activeThreshold = alert.threshold;
      state.activeMount = alert.mount ?? reading.mount;
      return {
        kind: 'alert',
        workState: 'error',
        anim: PET_LINKAGE_ALERT_ANIM,
        text: formatAlertText(metric, alert.value, state.activeMount),
        metric,
        value: alert.value,
        threshold: alert.threshold,
        ...(state.activeMount !== undefined ? { mount: state.activeMount } : {}),
        timestampMs: nowMs,
      };
    }

    state.breachStreak = 0;
    if (!state.alertActive) {
      state.recoverStreak = 0;
      return null;
    }

    const refThreshold = state.activeThreshold ?? thresholdForMetric(this.options.thresholds, metric);
    const belowHysteresis =
      reading.value === undefined ||
      this.options.recoveryHysteresis <= 0 ||
      reading.value <= refThreshold - this.options.recoveryHysteresis;

    if (!belowHysteresis) {
      state.recoverStreak = 0;
      return null;
    }

    state.recoverStreak += 1;
    if (state.recoverStreak < this.options.recoverConsecutiveCount) {
      return null;
    }

    const mount = reading.mount ?? state.activeMount;
    state.alertActive = false;
    state.recoverStreak = 0;
    state.activeThreshold = undefined;
    state.activeMount = undefined;

    return {
      kind: 'recovered',
      workState: 'success',
      anim: PET_LINKAGE_RECOVERED_ANIM,
      text: formatRecoveredText(metric, reading.value, mount),
      metric,
      ...(reading.value !== undefined ? { value: reading.value } : {}),
      threshold: refThreshold,
      ...(mount !== undefined ? { mount } : {}),
      timestampMs: nowMs,
    };
  }

  /** 清空连续防抖计数但保留冷却与激活记录。 */
  private clearTransientStreaks(): void {
    for (const metric of LINKAGE_METRICS) {
      this.states[metric].breachStreak = 0;
      this.states[metric].recoverStreak = 0;
    }
  }

  /** 监控总开关关闭时清空全部激活态与防抖计数（保留冷却时间戳防止开关抖动刷屏）。 */
  private clearAllActive(): void {
    for (const metric of LINKAGE_METRICS) {
      const state = this.states[metric];
      state.alertActive = false;
      state.breachStreak = 0;
      state.recoverStreak = 0;
      state.activeThreshold = undefined;
      state.activeMount = undefined;
    }
  }
}
