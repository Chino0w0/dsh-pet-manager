/**
 * 实时系统监控引擎统一入口：集中再导出采集服务、桌宠状态联动引擎、电脑体检评分及全部领域类型。
 * 仅做命名再导出，不承载业务逻辑或运行期副作用。
 * @module dsh-pet/src/manager/monitor
 */
export { SystemMonitorService, evaluateMonitorAlerts } from './collector.ts';
export type { CollectorDeps, SnapshotListener } from './collector.ts';

export { HEALTH_WEIGHTS, computeHealthReport } from './health.ts';
export type {
  HealthActionId,
  HealthCategory,
  HealthCheckInput,
  HealthCheckItem,
  HealthGrade,
  HealthItemStatus,
  HealthReport,
  HealthSuggestion,
} from './health.ts';

export {
  DEFAULT_PET_LINKAGE_OPTIONS,
  PET_LINKAGE_ALERT_ANIM,
  PET_LINKAGE_RECOVERED_ANIM,
  PetLinkageOptionsSchema,
  PetMonitorLinkage,
} from './linkage.ts';
export type {
  PartialPetLinkageOptions,
  PetLinkageDirective,
  PetLinkageKind,
  PetLinkageOptions,
  PetLinkageWorkState,
  SnapshotSubscribable,
} from './linkage.ts';

export {
  PROBE_TIMEOUT_MS,
  aggregateDiskDrives,
  computeCpuUsagePercent,
  parseDarwinNetstatOutput,
  parseLinuxProcNetDev,
  parsePosixDfOutput,
  parseWindowsDiskJson,
  parseWindowsNetStatsJson,
  parseWindowsTemperatureJson,
  probeDisk,
  probeNetworkTotals,
  probeTemperature,
  sumCpuTimes,
} from './probes.ts';
export type {
  CommandExecResult,
  CommandExecutor,
  CpuCoreSample,
  CpuTotals,
  FileReader,
  NetworkTotals,
} from './probes.ts';

export {
  DEFAULT_MONITOR_OPTIONS,
  DEFAULT_MONITOR_THRESHOLDS,
  MonitorOptionsSchema,
  MonitorSwitchesSchema,
  MonitorThresholdsSchema,
  parseMonitorOptions,
} from './types.ts';
export type {
  CpuMetric,
  DiskDriveMetric,
  DiskMetric,
  MemoryMetric,
  MonitorAlert,
  MonitorAlertMetric,
  MonitorAlertSeverity,
  MonitorOptions,
  MonitorSwitches,
  MonitorThresholds,
  NetworkMetric,
  PartialMonitorOptions,
  SystemSnapshot,
  TemperatureMetric,
} from './types.ts';
