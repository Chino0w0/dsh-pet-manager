/**
 * 低开销实时系统监控采集服务：支持按指标独立开关、磁盘节流缓存、环形历史缓冲区与监听订阅。
 * 负责周期调度与快照汇总，底层跨平台探针由 `probes.ts` 提供；不负责桌宠气泡决策（归 `linkage.ts`）。
 * 清理顺序：递增世代号 → 停定时器 → 中止在途子进程；`stop()` 后可再次 `start()`。
 * @module dsh-pet/src/manager/monitor/collector
 */
import { cpus as osCpus, freemem as osFreemem, totalmem as osTotalmem } from 'node:os';
import {
  aggregateDiskDrives,
  clampNumber,
  computeCpuUsagePercent,
  defaultExecCommand,
  defaultFileReader,
  probeDisk,
  probeNetworkTotals,
  probeTemperature,
  roundOneDecimal,
  sumCpuTimes,
} from './probes.ts';
import type { CommandExecutor, CpuCoreSample, CpuTotals, FileReader } from './probes.ts';
import { parseMonitorOptions } from './types.ts';
import type {
  CpuMetric,
  DiskMetric,
  MemoryMetric,
  MonitorAlert,
  MonitorOptions,
  MonitorSwitches,
  MonitorThresholds,
  NetworkMetric,
  PartialMonitorOptions,
  SystemSnapshot,
  TemperatureMetric,
} from './types.ts';

/** 首次 CPU 双采样之间的默认等待间隔（毫秒）。 */
const DEFAULT_CPU_INITIAL_SAMPLE_DELAY_MS = 80;

/** 监控采集服务的外部依赖（全部可选注入，便于单元测试隔离真实系统）。 */
export interface CollectorDeps {
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly cpus?: () => readonly CpuCoreSample[];
  readonly totalmem?: () => number;
  readonly freemem?: () => number;
  readonly execCommand?: CommandExecutor;
  readonly fileReader?: FileReader;
  readonly delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 首次采样 CPU 时两次读取 `cpus()` 的间隔（毫秒，默认 80；设为 0 则跳过等待）。 */
  readonly cpuInitialSampleDelayMs?: number;
}

/** 快照监听回调签名。 */
export type SnapshotListener = (snapshot: SystemSnapshot) => void;

/** 用于缓存的磁盘快照条目。 */
interface CachedValue<T> {
  readonly value: T;
  readonly sampledAtMs: number;
}

/** 网络速率计算所需的上一次累计基线。 */
interface NetworkBaseline {
  readonly timestampMs: number;
  readonly rxTotalBytes: number;
  readonly txTotalBytes: number;
}

/** 默认可取消延迟实现，定时器启用 `unref` 避免阻塞进程退出。 */
function defaultDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 提取快照的开关子集，确保对外不可变。 */
function pickSwitches(options: MonitorOptions): MonitorSwitches {
  return {
    enabled: options.enabled,
    cpuEnabled: options.cpuEnabled,
    memoryEnabled: options.memoryEnabled,
    diskEnabled: options.diskEnabled,
    networkEnabled: options.networkEnabled,
    temperatureEnabled: options.temperatureEnabled,
  };
}

/**
 * 依据阈值规则从当前已采集指标中计算活跃告警列表。
 *
 * @param metrics - 本次采样实际获取到的各项指标（关闭的指标为 `undefined`）。
 * @param thresholds - 生效中的告警阈值。
 * @returns 活跃告警数组；无越界指标时返回空数组。
 */
export function evaluateMonitorAlerts(
  metrics: {
    readonly cpu?: CpuMetric;
    readonly memory?: MemoryMetric;
    readonly disk?: DiskMetric;
    readonly temperature?: TemperatureMetric;
  },
  thresholds: MonitorThresholds,
): readonly MonitorAlert[] {
  const alerts: MonitorAlert[] = [];

  if (metrics.cpu && metrics.cpu.usagePercent >= thresholds.cpuPercent) {
    const severity = metrics.cpu.usagePercent >= Math.min(98, thresholds.cpuPercent + 10) ? 'critical' : 'warning';
    alerts.push({
      metric: 'cpu',
      severity,
      value: metrics.cpu.usagePercent,
      threshold: thresholds.cpuPercent,
      message: `CPU 占用率达到 ${metrics.cpu.usagePercent}%（阈值 ${thresholds.cpuPercent}%）`,
    });
  }

  if (metrics.memory && metrics.memory.usedPercent >= thresholds.memoryPercent) {
    const severity = metrics.memory.usedPercent >= Math.min(98, thresholds.memoryPercent + 10) ? 'critical' : 'warning';
    alerts.push({
      metric: 'memory',
      severity,
      value: metrics.memory.usedPercent,
      threshold: thresholds.memoryPercent,
      message: `内存使用率达到 ${metrics.memory.usedPercent}%（阈值 ${thresholds.memoryPercent}%）`,
    });
  }

  if (metrics.disk && metrics.disk.drives.length > 0 && metrics.disk.maxUsedPercent >= thresholds.diskUsedPercent) {
    const severity =
      metrics.disk.maxUsedPercent >= Math.min(98, thresholds.diskUsedPercent + 5) ? 'critical' : 'warning';
    const mount = metrics.disk.hottestMount;
    alerts.push({
      metric: 'disk',
      severity,
      value: metrics.disk.maxUsedPercent,
      threshold: thresholds.diskUsedPercent,
      message: `${mount ? `磁盘 ${mount} ` : '磁盘'}已用 ${metrics.disk.maxUsedPercent}%（阈值 ${thresholds.diskUsedPercent}%）`,
      ...(mount !== undefined ? { mount } : {}),
    });
  }

  if (
    metrics.temperature &&
    metrics.temperature.available &&
    metrics.temperature.celsius !== undefined &&
    metrics.temperature.celsius >= thresholds.tempCelsius
  ) {
    const severity = metrics.temperature.celsius >= thresholds.tempCelsius + 10 ? 'critical' : 'warning';
    alerts.push({
      metric: 'temperature',
      severity,
      value: metrics.temperature.celsius,
      threshold: thresholds.tempCelsius,
      message: `硬件温度达到 ${metrics.temperature.celsius}°C（阈值 ${thresholds.tempCelsius}°C）`,
    });
  }

  return alerts;
}

/** 实时系统监控采集服务：管理周期采样、单项开关、磁盘缓存与环形历史缓冲区。 */
export class SystemMonitorService {
  // 类字段一律 declare + 构造器赋值，避免 es2020 打包产物引入未声明的 @oxc-project/runtime helper。
  /** 当前生效配置。 */
  declare private options: MonitorOptions;
  /** 注入或默认的操作系统依赖。 */
  declare private readonly deps: Required<CollectorDeps>;
  /** 历史快照环形缓冲区（按时间从旧到新）。 */
  declare private history: SystemSnapshot[];
  /** 最近一次快照。 */
  declare private latest: SystemSnapshot | null;
  /** 已注册的快照监听器集合。 */
  declare private readonly listeners: Set<SnapshotListener>;
  /** CPU 上一次累计时间基线。 */
  declare private prevCpuTotals: CpuTotals | null;
  /** 网卡上一次累计收发基线。 */
  declare private prevNetwork: NetworkBaseline | null;
  /** 磁盘采集节流缓存。 */
  declare private diskCache: CachedValue<DiskMetric> | null;
  /** 温度采集节流缓存。 */
  declare private tempCache: CachedValue<TemperatureMetric> | null;
  /** 周期轮询是否处于已启动状态。 */
  declare private running: boolean;
  /** 周期轮询世代号；用于作废迟到的异步回调。 */
  declare private runToken: number;
  /** 下一次采样定时器句柄。 */
  declare private timer: ReturnType<typeof setTimeout> | null;
  /** 周期采样的中止控制器。 */
  declare private abortController: AbortController | null;
  /** 无自定义信号时的在途采样单飞 Promise。 */
  declare private inFlight: Promise<SystemSnapshot> | null;

  constructor(options?: PartialMonitorOptions, deps?: CollectorDeps) {
    this.options = parseMonitorOptions(options);
    this.deps = {
      platform: deps?.platform ?? process.platform,
      now: deps?.now ?? Date.now,
      cpus: deps?.cpus ?? osCpus,
      totalmem: deps?.totalmem ?? osTotalmem,
      freemem: deps?.freemem ?? osFreemem,
      execCommand: deps?.execCommand ?? defaultExecCommand,
      fileReader: deps?.fileReader ?? defaultFileReader,
      delay: deps?.delay ?? defaultDelay,
      cpuInitialSampleDelayMs: deps?.cpuInitialSampleDelayMs ?? DEFAULT_CPU_INITIAL_SAMPLE_DELAY_MS,
    };
    this.history = [];
    this.latest = null;
    this.listeners = new Set<SnapshotListener>();
    this.prevCpuTotals = null;
    this.prevNetwork = null;
    this.diskCache = null;
    this.tempCache = null;
    this.running = false;
    this.runToken = 0;
    this.timer = null;
    this.abortController = null;
    this.inFlight = null;
  }

  /** 启动周期监控采样；幂等调用，当 `enabled` 为 `false` 时仅标记运行态但不拉起定时器。 */
  start(): void {
    if (this.running) return;
    this.running = true;
    if (this.options.enabled) {
      this.beginLoop();
    }
  }

  /** 停止周期监控采样并中止在途子进程。 */
  stop(): void {
    this.running = false;
    this.cancelLoop();
  }

  /** 返回监控服务是否处于运行态。 */
  isRunning(): boolean {
    return this.running;
  }

  /** 返回当前监控配置的只读副本。 */
  getOptions(): MonitorOptions {
    return {
      ...this.options,
      thresholds: { ...this.options.thresholds },
    };
  }

  /** 返回最近一次采集的系统快照；尚未采样时返回 `null`。 */
  getLatest(): SystemSnapshot | null {
    return this.latest;
  }

  /**
   * 获取历史快照列表（按时间从旧到新排序）。
   *
   * @param limit - 可选条数上限；传入时仅返回最新的 `limit` 个点。
   * @returns 不可变快照数组副本。
   */
  getHistory(limit?: number): readonly SystemSnapshot[] {
    if (limit === undefined) return [...this.history];
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const count = Math.floor(limit);
    return this.history.slice(-count);
  }

  /**
   * 增量更新监控选项并立即生效（自动清理被关闭指标的基线缓存并同步周期调度）。
   *
   * @param patch - 需要变更的配置字段。
   * @returns 更新后的完整监控选项。
   */
  updateOptions(patch: PartialMonitorOptions): MonitorOptions {
    const prev = this.options;
    const next = parseMonitorOptions(patch, prev);
    this.options = next;

    if (!next.enabled || !next.cpuEnabled) this.prevCpuTotals = null;
    if (!next.enabled || !next.networkEnabled) this.prevNetwork = null;
    if (!next.enabled || !next.diskEnabled) this.diskCache = null;
    if (!next.enabled || !next.temperatureEnabled) this.tempCache = null;

    if (this.history.length > next.historyLimit) {
      this.history = this.history.slice(-next.historyLimit);
    }

    if (this.running) {
      if (!next.enabled) {
        this.cancelLoop();
      } else if (!prev.enabled || prev.intervalMs !== next.intervalMs) {
        this.cancelLoop();
        this.beginLoop();
      }
    }

    return this.getOptions();
  }

  /**
   * 订阅快照更新事件。
   *
   * @param listener - 每次有效采样完成后的回调函数。
   * @returns 取消该次订阅的 disposer。
   */
  onSnapshot(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 立即执行一次按当前开关裁剪的系统采样。
   * 当 `enabled === false` 时直接返回空快照，绝不触发任何系统调用或子进程。
   *
   * @param signal - 可选中止信号。
   * @returns 本次采集生成的系统快照。
   */
  async sampleNow(signal?: AbortSignal): Promise<SystemSnapshot> {
    const options = this.options;
    if (!options.enabled) {
      return {
        timestampMs: this.deps.now(),
        switches: pickSwitches(options),
        alerts: [],
      };
    }

    if (!signal && this.inFlight) {
      return this.inFlight;
    }

    const run = this.executeSample(options, signal);
    if (!signal) {
      this.inFlight = run;
      try {
        return await run;
      } finally {
        if (this.inFlight === run) this.inFlight = null;
      }
    }
    return run;
  }

  /** 启动新一轮周期轮询，立即采一次再按 `intervalMs` 串行续约。 */
  private beginLoop(): void {
    const token = ++this.runToken;
    const controller = new AbortController();
    this.abortController = controller;

    const tick = async (): Promise<void> => {
      if (!this.running || token !== this.runToken || !this.options.enabled) return;
      try {
        await this.sampleNow(controller.signal);
      } catch {
        // 单次采样容错：单拍异常不中断后续周期采集。
      }
      if (!this.running || token !== this.runToken || !this.options.enabled) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        void tick();
      }, this.options.intervalMs);
      this.timer.unref?.();
    };

    void tick();
  }

  /** 作废当前轮询世代、清理定时器并中止在途采样。 */
  private cancelLoop(): void {
    this.runToken += 1;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.abortController !== null) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  /** 并发执行本次处于开启状态的各项指标探针，写入环形缓冲并通知订阅者。 */
  private async executeSample(options: MonitorOptions, signal?: AbortSignal): Promise<SystemSnapshot> {
    const [cpu, memory, disk, network, temperature] = await Promise.all([
      options.cpuEnabled ? this.sampleCpu(signal) : Promise.resolve(undefined),
      options.memoryEnabled ? Promise.resolve(this.sampleMemory()) : Promise.resolve(undefined),
      options.diskEnabled ? this.sampleDisk(options.diskCacheTtlMs, signal) : Promise.resolve(undefined),
      options.networkEnabled ? this.sampleNetwork(signal) : Promise.resolve(undefined),
      options.temperatureEnabled
        ? this.sampleTemperature(options.temperatureCacheTtlMs, signal)
        : Promise.resolve(undefined),
    ]);

    const timestampMs = this.deps.now();
    const alerts = evaluateMonitorAlerts({ cpu, memory, disk, temperature }, options.thresholds);
    const snapshot: SystemSnapshot = {
      timestampMs,
      switches: pickSwitches(options),
      ...(cpu !== undefined ? { cpu } : {}),
      ...(memory !== undefined ? { memory } : {}),
      ...(disk !== undefined ? { disk } : {}),
      ...(network !== undefined ? { network } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      alerts,
    };

    if (signal?.aborted) {
      return snapshot;
    }

    this.latest = snapshot;
    this.history.push(snapshot);
    if (this.history.length > this.options.historyLimit) {
      this.history.splice(0, this.history.length - this.options.historyLimit);
    }

    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // 隔离单个监听器异常，避免影响其余订阅方或轮询稳定性。
      }
    }

    return snapshot;
  }

  /** 使用 `os.cpus()` 双采样差值计算 CPU 占用率，零子进程开销。 */
  private async sampleCpu(signal?: AbortSignal): Promise<CpuMetric> {
    const firstCores = this.deps.cpus();
    if (firstCores.length === 0) {
      return { usagePercent: 0, cores: 0, model: 'unknown', speedMhz: 0 };
    }

    let prevTotals = this.prevCpuTotals;
    let latestCores = firstCores;
    let nextTotals = sumCpuTimes(firstCores);

    if (prevTotals === null) {
      prevTotals = nextTotals;
      if (this.deps.cpuInitialSampleDelayMs > 0) {
        await this.deps.delay(this.deps.cpuInitialSampleDelayMs, signal);
        latestCores = this.deps.cpus();
        nextTotals = latestCores.length > 0 ? sumCpuTimes(latestCores) : prevTotals;
      }
    }

    this.prevCpuTotals = nextTotals;
    const primaryCore = latestCores[0] ?? firstCores[0];
    return {
      usagePercent: computeCpuUsagePercent(prevTotals, nextTotals),
      cores: latestCores.length || firstCores.length,
      model: primaryCore.model.trim() || 'unknown',
      speedMhz: Math.max(0, Math.round(primaryCore.speed)),
    };
  }

  /** 读取操作系统物理内存使用情况。 */
  private sampleMemory(): MemoryMetric {
    const totalBytes = Math.max(0, this.deps.totalmem());
    const freeBytes = clampNumber(this.deps.freemem(), 0, totalBytes);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPercent = totalBytes > 0 ? roundOneDecimal(clampNumber((usedBytes / totalBytes) * 100, 0, 100)) : 0;
    return { totalBytes, usedBytes, freeBytes, usedPercent };
  }

  /** 采集磁盘空间并应用节流缓存，避免高频拉起子进程。 */
  private async sampleDisk(ttlMs: number, signal?: AbortSignal): Promise<DiskMetric> {
    const nowMs = this.deps.now();
    if (this.diskCache !== null && ttlMs > 0 && nowMs - this.diskCache.sampledAtMs < ttlMs) {
      return { ...this.diskCache.value, cached: true };
    }

    const fresh = await probeDisk(this.deps.platform, this.deps.execCommand, signal);
    if (fresh.drives.length > 0 || this.diskCache === null) {
      this.diskCache = { value: fresh, sampledAtMs: this.deps.now() };
      return fresh;
    }
    return aggregateDiskDrives(this.diskCache.value.drives, true);
  }

  /** 采集网卡累计字节数并按相邻采样差值计算上/下行速率；首次采样速率为 0。 */
  private async sampleNetwork(signal?: AbortSignal): Promise<NetworkMetric> {
    const totals = await probeNetworkTotals(this.deps.platform, this.deps.execCommand, this.deps.fileReader, signal);
    const nowMs = this.deps.now();

    if (totals === null) {
      return {
        rxBytesPerSec: 0,
        txBytesPerSec: 0,
        rxTotalBytes: this.prevNetwork?.rxTotalBytes ?? 0,
        txTotalBytes: this.prevNetwork?.txTotalBytes ?? 0,
        interfaceCount: 0,
      };
    }

    const prev = this.prevNetwork;
    this.prevNetwork = {
      timestampMs: nowMs,
      rxTotalBytes: totals.rxTotalBytes,
      txTotalBytes: totals.txTotalBytes,
    };

    if (prev === null) {
      return {
        rxBytesPerSec: 0,
        txBytesPerSec: 0,
        rxTotalBytes: totals.rxTotalBytes,
        txTotalBytes: totals.txTotalBytes,
        interfaceCount: totals.interfaceCount,
      };
    }

    const elapsedSec = (nowMs - prev.timestampMs) / 1000;
    if (elapsedSec <= 0) {
      return {
        rxBytesPerSec: 0,
        txBytesPerSec: 0,
        rxTotalBytes: totals.rxTotalBytes,
        txTotalBytes: totals.txTotalBytes,
        interfaceCount: totals.interfaceCount,
      };
    }

    const rxDelta = Math.max(0, totals.rxTotalBytes - prev.rxTotalBytes);
    const txDelta = Math.max(0, totals.txTotalBytes - prev.txTotalBytes);
    return {
      rxBytesPerSec: Math.round(rxDelta / elapsedSec),
      txBytesPerSec: Math.round(txDelta / elapsedSec),
      rxTotalBytes: totals.rxTotalBytes,
      txTotalBytes: totals.txTotalBytes,
      interfaceCount: totals.interfaceCount,
    };
  }

  /** 采集硬件温度（仅开关开启时调用），支持可选节流缓存且保证永不抛错。 */
  private async sampleTemperature(ttlMs: number, signal?: AbortSignal): Promise<TemperatureMetric> {
    const nowMs = this.deps.now();
    if (this.tempCache !== null && ttlMs > 0 && nowMs - this.tempCache.sampledAtMs < ttlMs) {
      return this.tempCache.value;
    }

    const metric = await probeTemperature(this.deps.platform, this.deps.execCommand, this.deps.fileReader, signal);
    this.tempCache = { value: metric, sampledAtMs: this.deps.now() };
    return metric;
  }
}
