/**
 * 实时系统监控领域类型与配置校验 schema 的唯一归属地。
 * 本模块仅依赖 `zod`，不引入节点 IO 或其他子系统，保证单向依赖与零导入环。
 * @module dsh-pet/src/manager/monitor/types
 */
import { z } from 'zod';

/** 单项系统指标的独立采集开关。 */
export interface MonitorSwitches {
  /** 监控总开关；关闭后停止周期采样且跳过全部探针。 */
  readonly enabled: boolean;
  /** CPU 占用率采集开关。 */
  readonly cpuEnabled: boolean;
  /** 内存占用率采集开关。 */
  readonly memoryEnabled: boolean;
  /** 磁盘空间采集开关。 */
  readonly diskEnabled: boolean;
  /** 网络收发速率采集开关。 */
  readonly networkEnabled: boolean;
  /** 硬件温度采集开关；关闭时完全跳过，不拉起任何探测子进程。 */
  readonly temperatureEnabled: boolean;
}

/** 实时监控告警阈值集合。 */
export interface MonitorThresholds {
  /** CPU 占用告警阈值（百分比，1–100）。 */
  readonly cpuPercent: number;
  /** 内存使用率告警阈值（百分比，1–100）。 */
  readonly memoryPercent: number;
  /** 磁盘已用率告警阈值（百分比，1–100）。 */
  readonly diskUsedPercent: number;
  /** 硬件温度告警阈值（摄氏度，30–130）。 */
  readonly tempCelsius: number;
}

/** 系统监控服务运行配置（含各项独立开关、采样周期与阈值）。 */
export interface MonitorOptions extends MonitorSwitches {
  /** 周期采样间隔（毫秒，500–300000）。 */
  readonly intervalMs: number;
  /** 桌宠状态联动告警冷却期（毫秒，0–3600000）。 */
  readonly cooldownMs: number;
  /** 是否启用桌宠状态联动提醒。 */
  readonly petLinkageEnabled: boolean;
  /** 各项指标的告警阈值。 */
  readonly thresholds: MonitorThresholds;
  /** 历史快照环形缓冲区容量（点数，1–3600；默认 60）。 */
  readonly historyLimit: number;
  /** 磁盘采集节流缓存时长（毫秒，0–600000；默认 30000）。 */
  readonly diskCacheTtlMs: number;
  /** 温度采集节流缓存时长（毫秒，0–600000；默认 0 即不缓存）。 */
  readonly temperatureCacheTtlMs: number;
}

/** 用于增量更新监控选项的局部补丁类型。 */
export type PartialMonitorOptions = Partial<Omit<MonitorOptions, 'thresholds'>> & {
  readonly thresholds?: Partial<MonitorThresholds>;
};

/** 监控告警阈值默认配置。 */
export const DEFAULT_MONITOR_THRESHOLDS: MonitorThresholds = Object.freeze({
  cpuPercent: 85,
  memoryPercent: 85,
  diskUsedPercent: 90,
  tempCelsius: 80,
});

/** 监控服务默认配置；温度检测默认关闭以免默认拉起硬件探针。 */
export const DEFAULT_MONITOR_OPTIONS: MonitorOptions = Object.freeze({
  enabled: true,
  cpuEnabled: true,
  memoryEnabled: true,
  diskEnabled: true,
  networkEnabled: false,
  temperatureEnabled: false,
  intervalMs: 15_000,
  cooldownMs: 120_000,
  petLinkageEnabled: true,
  thresholds: DEFAULT_MONITOR_THRESHOLDS,
  historyLimit: 60,
  diskCacheTtlMs: 30_000,
  temperatureCacheTtlMs: 0,
});

/** 单项采集开关的 Zod 校验 schema。 */
export const MonitorSwitchesSchema = z.object({
  enabled: z.boolean().default(DEFAULT_MONITOR_OPTIONS.enabled),
  cpuEnabled: z.boolean().default(DEFAULT_MONITOR_OPTIONS.cpuEnabled),
  memoryEnabled: z.boolean().default(DEFAULT_MONITOR_OPTIONS.memoryEnabled),
  diskEnabled: z.boolean().default(DEFAULT_MONITOR_OPTIONS.diskEnabled),
  networkEnabled: z.boolean().default(DEFAULT_MONITOR_OPTIONS.networkEnabled),
  temperatureEnabled: z.boolean().default(DEFAULT_MONITOR_OPTIONS.temperatureEnabled),
});

/** 监控告警阈值的 Zod 校验 schema。 */
export const MonitorThresholdsSchema = z.object({
  cpuPercent: z.number().finite().min(1).max(100).default(DEFAULT_MONITOR_THRESHOLDS.cpuPercent),
  memoryPercent: z.number().finite().min(1).max(100).default(DEFAULT_MONITOR_THRESHOLDS.memoryPercent),
  diskUsedPercent: z.number().finite().min(1).max(100).default(DEFAULT_MONITOR_THRESHOLDS.diskUsedPercent),
  tempCelsius: z.number().finite().min(30).max(130).default(DEFAULT_MONITOR_THRESHOLDS.tempCelsius),
});

/** 完整监控配置的 Zod 校验 schema。 */
export const MonitorOptionsSchema = MonitorSwitchesSchema.extend({
  intervalMs: z.number().int().min(500).max(300_000).default(DEFAULT_MONITOR_OPTIONS.intervalMs),
  cooldownMs: z.number().int().min(0).max(3_600_000).default(DEFAULT_MONITOR_OPTIONS.cooldownMs),
  petLinkageEnabled: z.boolean().default(DEFAULT_MONITOR_OPTIONS.petLinkageEnabled),
  thresholds: MonitorThresholdsSchema.default(DEFAULT_MONITOR_THRESHOLDS),
  historyLimit: z.number().int().min(1).max(3600).default(DEFAULT_MONITOR_OPTIONS.historyLimit),
  diskCacheTtlMs: z.number().int().min(0).max(600_000).default(DEFAULT_MONITOR_OPTIONS.diskCacheTtlMs),
  temperatureCacheTtlMs: z.number().int().min(0).max(600_000).default(DEFAULT_MONITOR_OPTIONS.temperatureCacheTtlMs),
});

/**
 * 解析并规范化监控选项；缺失字段自动补齐默认值。
 *
 * @param raw - 外部传入的原始选项或局部补丁。
 * @param base - 可选基线选项；用于增量更新时保留未修改字段。
 * @returns 已校验的完整监控选项对象。
 */
export function parseMonitorOptions(raw?: unknown, base: MonitorOptions = DEFAULT_MONITOR_OPTIONS): MonitorOptions {
  if (raw === undefined || raw === null) {
    return MonitorOptionsSchema.parse(base);
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('监控选项必须是对象');
  }
  const input = raw as Record<string, unknown>;
  const rawThresholds = input.thresholds;
  if (
    rawThresholds !== undefined &&
    (typeof rawThresholds !== 'object' || rawThresholds === null || Array.isArray(rawThresholds))
  ) {
    throw new TypeError('监控阈值 thresholds 必须是对象');
  }
  const merged = {
    ...base,
    ...input,
    thresholds: {
      ...base.thresholds,
      ...(rawThresholds as Record<string, unknown> | undefined),
    },
  };
  return MonitorOptionsSchema.parse(merged);
}

/** CPU 采样指标。 */
export interface CpuMetric {
  /** CPU 总占用率（百分比，0–100，保留一位小数）。 */
  readonly usagePercent: number;
  /** 逻辑处理器核心数。 */
  readonly cores: number;
  /** 处理器型号名称。 */
  readonly model: string;
  /** 处理器标称主频（MHz）。 */
  readonly speedMhz: number;
}

/** 物理内存采样指标。 */
export interface MemoryMetric {
  /** 总物理内存（字节）。 */
  readonly totalBytes: number;
  /** 已用物理内存（字节）。 */
  readonly usedBytes: number;
  /** 可用物理内存（字节）。 */
  readonly freeBytes: number;
  /** 已用内存占比（百分比，0–100，保留一位小数）。 */
  readonly usedPercent: number;
}

/** 单个固定磁盘分区指标。 */
export interface DiskDriveMetric {
  /** 挂载点或盘符（如 `C:`、`/`）。 */
  readonly mount: string;
  /** 卷标名称（若系统提供）。 */
  readonly label?: string;
  /** 分区总容量（字节）。 */
  readonly totalBytes: number;
  /** 分区已用容量（字节）。 */
  readonly usedBytes: number;
  /** 分区可用容量（字节）。 */
  readonly freeBytes: number;
  /** 分区已用占比（百分比，0–100，保留一位小数）。 */
  readonly usedPercent: number;
}

/** 磁盘空间聚合采样指标。 */
export interface DiskMetric {
  /** 各固定磁盘分区明细。 */
  readonly drives: readonly DiskDriveMetric[];
  /** 所有分区总容量之和（字节）。 */
  readonly totalBytes: number;
  /** 所有分区已用容量之和（字节）。 */
  readonly usedBytes: number;
  /** 所有分区可用容量之和（字节）。 */
  readonly freeBytes: number;
  /** 整体已用占比（百分比，0–100，保留一位小数）。 */
  readonly usedPercent: number;
  /** 所有分区中最高的已用占比（百分比，0–100）。 */
  readonly maxUsedPercent: number;
  /** 已用占比最高的分区挂载点或盘符。 */
  readonly hottestMount?: string;
  /** 本次结果是否命中节流缓存。 */
  readonly cached: boolean;
}

/** 网络吞吐采样指标。 */
export interface NetworkMetric {
  /** 下行接收速率（字节/秒；首次采样为 0）。 */
  readonly rxBytesPerSec: number;
  /** 上行发送速率（字节/秒；首次采样为 0）。 */
  readonly txBytesPerSec: number;
  /** 累计接收总字节数。 */
  readonly rxTotalBytes: number;
  /** 累计发送总字节数。 */
  readonly txTotalBytes: number;
  /** 参与汇总的活跃网卡数。 */
  readonly interfaceCount: number;
}

/** 硬件温度采样指标；传感器不可用时通过 `available: false` 优雅降级。 */
export interface TemperatureMetric {
  /** 是否成功采集到有效温度读数。 */
  readonly available: boolean;
  /** 硬件温度（摄氏度，保留一位小数）；`available` 为 `true` 时存在。 */
  readonly celsius?: number;
  /** 传感器来源标识（如 `LibreHardwareMonitor`、`MSAcpi_ThermalZoneTemperature`）。 */
  readonly source?: string;
  /** 无法读取温度时的可读降级说明；`available` 为 `false` 时存在。 */
  readonly reason?: string;
}

/** 支持告警与桌宠联动的监控指标类别。 */
export type MonitorAlertMetric = 'cpu' | 'memory' | 'disk' | 'temperature';

/** 监控告警严重级别。 */
export type MonitorAlertSeverity = 'warning' | 'critical';

/** 单条实时监控告警记录。 */
export interface MonitorAlert {
  readonly metric: MonitorAlertMetric;
  readonly severity: MonitorAlertSeverity;
  /** 当前观测值（百分比或摄氏度）。 */
  readonly value: number;
  /** 对应的告警阈值（百分比或摄氏度）。 */
  readonly threshold: number;
  /** 人类可读的中文告警说明。 */
  readonly message: string;
  /** 触发磁盘告警的具体挂载点或盘符（仅 `disk` 指标可能存在）。 */
  readonly mount?: string;
}

/** 一次完整系统采样的不可变快照。 */
export interface SystemSnapshot {
  /** 采样完成时间戳（Unix 毫秒）。 */
  readonly timestampMs: number;
  /** 本次采样实际生效的开关快照。 */
  readonly switches: MonitorSwitches;
  /** CPU 指标；`cpuEnabled` 关闭时为 `undefined`。 */
  readonly cpu?: CpuMetric;
  /** 内存指标；`memoryEnabled` 关闭时为 `undefined`。 */
  readonly memory?: MemoryMetric;
  /** 磁盘指标；`diskEnabled` 关闭时为 `undefined`。 */
  readonly disk?: DiskMetric;
  /** 网络指标；`networkEnabled` 关闭时为 `undefined`。 */
  readonly network?: NetworkMetric;
  /** 温度指标；`temperatureEnabled` 关闭时为 `undefined`。 */
  readonly temperature?: TemperatureMetric;
  /** 根据当前阈值计算出的活跃告警列表。 */
  readonly alerts: readonly MonitorAlert[];
}
