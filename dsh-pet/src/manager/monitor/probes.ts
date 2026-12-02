/**
 * 系统指标底层探针与跨平台输出解析器（CPU / 磁盘 / 网络 / 硬件温度）。
 * 所有子进程命令均使用固定常量脚本与参数数组调用，绝不拼接外部输入；温度探测遇异常一律优雅降级。
 * 不负责周期调度与缓存，由 `collector.ts` 编排调用。
 * @module dsh-pet/src/manager/monitor/probes
 */
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import type { DiskDriveMetric, DiskMetric, TemperatureMetric } from './types.ts';

/** 单次探针子进程超时上限（毫秒）。 */
export const PROBE_TIMEOUT_MS = 5_000;

/** 子进程标准输出最大缓冲字节数（512 KiB），防止异常输出耗尽内存。 */
const MAX_OUTPUT_BYTES = 512 * 1024;

/** 传感器温度合理区间下限（摄氏度）。 */
const MIN_VALID_TEMP_C = -20;

/** 传感器温度合理区间上限（摄氏度）。 */
const MAX_VALID_TEMP_C = 150;

/** 忽略的 POSIX 伪文件系统前缀或名称。 */
const IGNORED_POSIX_FS = new Set(['tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'udev', 'none', 'devfs']);

/** Windows 固定磁盘查询脚本（固定常量，零输入拼接）。 */
const WIN_DISK_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$d = @(Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DriveType=3" | Select-Object DeviceID, VolumeName, Size, FreeSpace)',
  'ConvertTo-Json -InputObject $d -Compress',
].join('; ');

/** Windows 网卡流量统计脚本（固定常量，零输入拼接）。 */
const WIN_NETWORK_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$n = @(Get-NetAdapterStatistics | Select-Object Name, ReceivedBytes, SentBytes)',
  'ConvertTo-Json -InputObject $n -Compress',
].join('; ');

/** Windows 温度多级探测脚本：依次尝试 LibreHardwareMonitor、OpenHardwareMonitor 与 MSAcpi_ThermalZoneTemperature。 */
const WIN_TEMPERATURE_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$ErrorActionPreference = "SilentlyContinue"',
  'foreach ($ns in @("root/LibreHardwareMonitor", "root/OpenHardwareMonitor")) {',
  '  try {',
  '    $sensors = @(Get-CimInstance -Namespace $ns -ClassName Sensor -ErrorAction Stop | Where-Object { $_.SensorType -eq "Temperature" -and $null -ne $_.Value })',
  '    if ($sensors.Count -gt 0) {',
  '      $cpu = @($sensors | Where-Object { $_.Name -match "CPU|Package|Core|Tctl|Tdie" })',
  '      $pick = if ($cpu.Count -gt 0) { $cpu } else { $sensors }',
  '      $maxVal = ($pick | Measure-Object -Property Value -Maximum).Maximum',
  '      ConvertTo-Json -InputObject @{ source = ($ns -replace "^root/", ""); celsius = [double]$maxVal } -Compress',
  '      exit 0',
  '    }',
  '  } catch {}',
  '}',
  'try {',
  '  $zones = @(Get-CimInstance -Namespace "root/wmi" -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop | Where-Object { $null -ne $_.CurrentTemperature -and $_.CurrentTemperature -gt 0 })',
  '  if ($zones.Count -gt 0) {',
  '    $maxRaw = ($zones | Measure-Object -Property CurrentTemperature -Maximum).Maximum',
  '    $c = [math]::Round(($maxRaw / 10.0) - 273.15, 1)',
  '    ConvertTo-Json -InputObject @{ source = "MSAcpi_ThermalZoneTemperature"; celsius = $c } -Compress',
  '    exit 0',
  '  }',
  '} catch {',
  '  $msg = $_.Exception.Message',
  '  if ($msg -match "Access|Denied|权限|拒绝") {',
  '    ConvertTo-Json -InputObject @{ available = $false; reason = "需要管理员权限才能读取 Windows WMI 温度传感器" } -Compress',
  '    exit 0',
  '  }',
  '}',
  'ConvertTo-Json -InputObject @{ available = $false; reason = "未检测到可用的硬件温度传感器" } -Compress',
].join('\n');

/** 子进程命令执行结果。 */
export interface CommandExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

/** 可注入的命令执行器签名。 */
export type CommandExecutor = (
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
) => Promise<CommandExecResult>;

/** 可注入的只读文件访问接口（供 Linux sysfs/procfs 与单测使用）。 */
export interface FileReader {
  readText(filePath: string): Promise<string>;
  listDir(dirPath: string): Promise<readonly string[]>;
}

/** 单个 CPU 核心时间结构（兼容 `os.cpus()`）。 */
export interface CpuCoreSample {
  readonly model: string;
  readonly speed: number;
  readonly times: {
    readonly user: number;
    readonly nice: number;
    readonly sys: number;
    readonly idle: number;
    readonly irq: number;
  };
}

/** 聚合后的 CPU 时间累计值。 */
export interface CpuTotals {
  readonly idle: number;
  readonly total: number;
}

/** 网卡累计收发总量。 */
export interface NetworkTotals {
  readonly rxTotalBytes: number;
  readonly txTotalBytes: number;
  readonly interfaceCount: number;
}

/** 保留一位小数。 */
export function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 将数值夹取到 `[min, max]` 区间。 */
export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/** 汇总全部 CPU 核心的空闲时间与总时间。 */
export function sumCpuTimes(cores: readonly CpuCoreSample[]): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const core of cores) {
    const times = core.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

/** 根据两次 CPU 累计时间差值计算占用百分比（0–100）。 */
export function computeCpuUsagePercent(prev: CpuTotals, next: CpuTotals): number {
  const deltaTotal = next.total - prev.total;
  const deltaIdle = next.idle - prev.idle;
  if (deltaTotal <= 0) return 0;
  const busyRatio = (deltaTotal - Math.max(0, deltaIdle)) / deltaTotal;
  return roundOneDecimal(clampNumber(busyRatio * 100, 0, 100));
}

/** 默认子进程执行器：采用参数数组启动，隐藏 Windows 控制台窗口并支持超时与中止。 */
export function defaultExecCommand(
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<CommandExecResult> {
  return new Promise<CommandExecResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('监控探针已取消'));
      return;
    }

    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk;
    });

    let settled = false;
    const finish = (err: Error | null, result?: CommandExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(result ?? { stdout, stderr, exitCode: 0 });
    };

    const onAbort = (): void => {
      child.kill();
      finish(new Error('监控探针已取消'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`监控探针执行超时 (${options.timeoutMs}ms)`));
    }, options.timeoutMs);
    timer.unref?.();

    child.once('error', (err) => finish(err));
    child.once('close', (code) => finish(null, { stdout, stderr, exitCode: code ?? 1 }));
  });
}

/** 默认文件系统只读访问器。 */
export const defaultFileReader: FileReader = {
  readText: (filePath: string) => readFile(filePath, 'utf8'),
  listDir: (dirPath: string) => readdir(dirPath),
};

/** 去除 UTF-8 BOM 并解析 JSON；非法输入返回 `null`。 */
function parseJsonSafe(raw: string): unknown {
  const cleaned = raw.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

/** 把单个对象或数组统一归一化为数组。 */
function toRecordArray(parsed: unknown): readonly Record<string, unknown>[] {
  if (Array.isArray(parsed)) {
    return parsed.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null);
  }
  if (typeof parsed === 'object' && parsed !== null) {
    return [parsed as Record<string, unknown>];
  }
  return [];
}

/** 将未知值转换为有限非负数字，非法时返回 `null`。 */
function toNonNegativeNumber(raw: unknown): number | null {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(num) && num >= 0 ? num : null;
}

/** 汇总多个固定磁盘分区为统一 `DiskMetric`。 */
export function aggregateDiskDrives(drives: readonly DiskDriveMetric[], cached: boolean): DiskMetric {
  let totalBytes = 0;
  let usedBytes = 0;
  let freeBytes = 0;
  let maxUsedPercent = 0;
  let hottestMount: string | undefined;

  for (const drive of drives) {
    totalBytes += drive.totalBytes;
    usedBytes += drive.usedBytes;
    freeBytes += drive.freeBytes;
    if (hottestMount === undefined || drive.usedPercent > maxUsedPercent) {
      maxUsedPercent = drive.usedPercent;
      hottestMount = drive.mount;
    }
  }

  const usedPercent = totalBytes > 0 ? roundOneDecimal(clampNumber((usedBytes / totalBytes) * 100, 0, 100)) : 0;
  return {
    drives,
    totalBytes,
    usedBytes,
    freeBytes,
    usedPercent,
    maxUsedPercent,
    ...(hottestMount !== undefined ? { hottestMount } : {}),
    cached,
  };
}

/** 解析 Windows `Win32_LogicalDisk` JSON 输出为固定磁盘分区列表。 */
export function parseWindowsDiskJson(stdout: string): readonly DiskDriveMetric[] {
  const records = toRecordArray(parseJsonSafe(stdout));
  const drives: DiskDriveMetric[] = [];
  for (const row of records) {
    const mount = typeof row.DeviceID === 'string' ? row.DeviceID.trim() : '';
    const totalBytes = toNonNegativeNumber(row.Size);
    const freeBytes = toNonNegativeNumber(row.FreeSpace);
    if (!mount || totalBytes === null || totalBytes <= 0 || freeBytes === null) continue;
    const clampedFree = Math.min(freeBytes, totalBytes);
    const usedBytes = Math.max(0, totalBytes - clampedFree);
    const label = typeof row.VolumeName === 'string' && row.VolumeName.trim() ? row.VolumeName.trim() : undefined;
    drives.push({
      mount,
      ...(label !== undefined ? { label } : {}),
      totalBytes,
      usedBytes,
      freeBytes: clampedFree,
      usedPercent: roundOneDecimal(clampNumber((usedBytes / totalBytes) * 100, 0, 100)),
    });
  }
  return drives;
}

/** 解析 POSIX `df -kP` 标准输出为固定磁盘分区列表。 */
export function parsePosixDfOutput(stdout: string): readonly DiskDriveMetric[] {
  const lines = stdout.split(/\r?\n/).slice(1);
  const seenMounts = new Set<string>();
  const drives: DiskDriveMetric[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    const fsName = match[1];
    if (IGNORED_POSIX_FS.has(fsName) || fsName.startsWith('map ')) continue;
    const mount = match[5].trim();
    if (!mount || seenMounts.has(mount)) continue;

    const totalBytes = Number(match[2]) * 1024;
    const usedBytes = Number(match[3]) * 1024;
    const freeBytes = Number(match[4]) * 1024;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) continue;

    seenMounts.add(mount);
    drives.push({
      mount,
      totalBytes,
      usedBytes: clampNumber(usedBytes, 0, totalBytes),
      freeBytes: clampNumber(freeBytes, 0, totalBytes),
      usedPercent: roundOneDecimal(clampNumber((usedBytes / totalBytes) * 100, 0, 100)),
    });
  }
  return drives;
}

/** 采集磁盘空间指标；命令失败时返回空分区结果，不向上抛出。 */
export async function probeDisk(
  platform: NodeJS.Platform,
  execCommand: CommandExecutor,
  signal?: AbortSignal,
): Promise<DiskMetric> {
  try {
    if (platform === 'win32') {
      const res = await execCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_DISK_SCRIPT], {
        timeoutMs: PROBE_TIMEOUT_MS,
        signal,
      });
      if (res.exitCode !== 0) return aggregateDiskDrives([], false);
      return aggregateDiskDrives(parseWindowsDiskJson(res.stdout), false);
    }
    const res = await execCommand('df', ['-kP'], { timeoutMs: PROBE_TIMEOUT_MS, signal });
    if (res.exitCode !== 0) return aggregateDiskDrives([], false);
    return aggregateDiskDrives(parsePosixDfOutput(res.stdout), false);
  } catch {
    return aggregateDiskDrives([], false);
  }
}

/** 解析 Windows `Get-NetAdapterStatistics` JSON 输出为总流量计数。 */
export function parseWindowsNetStatsJson(stdout: string): NetworkTotals {
  const records = toRecordArray(parseJsonSafe(stdout));
  let rxTotalBytes = 0;
  let txTotalBytes = 0;
  let interfaceCount = 0;

  for (const row of records) {
    const rx = toNonNegativeNumber(row.ReceivedBytes);
    const tx = toNonNegativeNumber(row.SentBytes);
    if (rx === null || tx === null) continue;
    rxTotalBytes += rx;
    txTotalBytes += tx;
    interfaceCount += 1;
  }
  return { rxTotalBytes, txTotalBytes, interfaceCount };
}

/** 解析 Linux `/proc/net/dev` 文本为非回环网卡总流量计数。 */
export function parseLinuxProcNetDev(content: string): NetworkTotals {
  const lines = content.split(/\r?\n/).slice(2);
  let rxTotalBytes = 0;
  let txTotalBytes = 0;
  let interfaceCount = 0;

  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const iface = line.slice(0, colonIdx).trim();
    if (!iface || iface === 'lo') continue;
    const fields = line
      .slice(colonIdx + 1)
      .trim()
      .split(/\s+/);
    if (fields.length < 9) continue;
    const rx = toNonNegativeNumber(fields[0]);
    const tx = toNonNegativeNumber(fields[8]);
    if (rx === null || tx === null) continue;
    rxTotalBytes += rx;
    txTotalBytes += tx;
    interfaceCount += 1;
  }
  return { rxTotalBytes, txTotalBytes, interfaceCount };
}

/** 解析 macOS `netstat -ibn` 输出为非回环网卡总流量计数。 */
export function parseDarwinNetstatOutput(stdout: string): NetworkTotals {
  const lines = stdout.split(/\r?\n/).slice(1);
  const seen = new Set<string>();
  let rxTotalBytes = 0;
  let txTotalBytes = 0;

  for (const line of lines) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    const iface = cols[0];
    if (!iface || iface.startsWith('lo') || !cols[2].startsWith('<Link#') || seen.has(iface)) continue;
    const rx = toNonNegativeNumber(cols[6]);
    const tx = toNonNegativeNumber(cols[9]);
    if (rx === null || tx === null) continue;
    seen.add(iface);
    rxTotalBytes += rx;
    txTotalBytes += tx;
  }
  return { rxTotalBytes, txTotalBytes, interfaceCount: seen.size };
}

/** 采集网卡累计收发字节数；失败时返回 `null`。 */
export async function probeNetworkTotals(
  platform: NodeJS.Platform,
  execCommand: CommandExecutor,
  fileReader: FileReader,
  signal?: AbortSignal,
): Promise<NetworkTotals | null> {
  try {
    if (platform === 'win32') {
      const res = await execCommand(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WIN_NETWORK_SCRIPT],
        { timeoutMs: PROBE_TIMEOUT_MS, signal },
      );
      if (res.exitCode !== 0) return null;
      return parseWindowsNetStatsJson(res.stdout);
    }
    if (platform === 'linux') {
      const content = await fileReader.readText('/proc/net/dev');
      return parseLinuxProcNetDev(content);
    }
    if (platform === 'darwin') {
      const res = await execCommand('netstat', ['-ibn'], { timeoutMs: PROBE_TIMEOUT_MS, signal });
      if (res.exitCode !== 0) return null;
      return parseDarwinNetstatOutput(res.stdout);
    }
    return null;
  } catch {
    return null;
  }
}

/** 校验并构造可用温度读数；超出合理物理区间时降级为不可用。 */
function buildValidatedTemperature(celsius: number, source: string): TemperatureMetric {
  if (!Number.isFinite(celsius) || celsius < MIN_VALID_TEMP_C || celsius > MAX_VALID_TEMP_C) {
    return { available: false, reason: '温度传感器读数超出合理范围' };
  }
  return { available: true, celsius: roundOneDecimal(celsius), source };
}

/** 解析 Windows 温度探针 JSON（兼容封装结果及原始 WMI 传感器数组）。 */
export function parseWindowsTemperatureJson(stdout: string): TemperatureMetric {
  const parsed = parseJsonSafe(stdout);
  if (parsed === null) {
    return { available: false, reason: '未能解析 Windows 温度传感器输出' };
  }

  if (!Array.isArray(parsed) && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>;
    if (record.available === false) {
      const reason =
        typeof record.reason === 'string' && record.reason.trim() ? record.reason.trim() : '温度传感器不可用';
      return { available: false, reason };
    }
    if (typeof record.celsius === 'number') {
      const source = typeof record.source === 'string' && record.source.trim() ? record.source.trim() : 'windows-wmi';
      return buildValidatedTemperature(record.celsius, source);
    }
  }

  const records = toRecordArray(parsed);
  const wmiKelvin = records
    .map((row) => toNonNegativeNumber(row.CurrentTemperature))
    .filter((kelvin): kelvin is number => kelvin !== null && kelvin > 0);
  if (wmiKelvin.length > 0) {
    const maxRaw = Math.max(...wmiKelvin);
    return buildValidatedTemperature(maxRaw / 10 - 273.15, 'MSAcpi_ThermalZoneTemperature');
  }

  const sensorTemps = records
    .filter((row) => row.SensorType === undefined || row.SensorType === 'Temperature')
    .map((row) => (typeof row.Value === 'number' ? row.Value : NaN))
    .filter((reading) => Number.isFinite(reading));
  if (sensorTemps.length > 0) {
    return buildValidatedTemperature(Math.max(...sensorTemps), 'HardwareMonitor');
  }

  return { available: false, reason: '未检测到可用的硬件温度传感器' };
}

/** 探测 Linux `/sys/class/thermal/thermal_zone*` 温度读数。 */
async function probeLinuxTemperature(fileReader: FileReader): Promise<TemperatureMetric> {
  let entries: readonly string[];
  try {
    entries = await fileReader.listDir('/sys/class/thermal');
  } catch {
    return { available: false, reason: '无法访问 /sys/class/thermal 温度接口' };
  }

  const zones = entries.filter((name) => /^thermal_zone\d+$/.test(name)).sort();
  if (zones.length === 0) {
    return { available: false, reason: '系统未暴露 thermal_zone 温度传感器' };
  }

  const readings: { celsius: number; source: string; isCpu: boolean }[] = [];
  for (const zone of zones) {
    const zoneDir = `/sys/class/thermal/${zone}`;
    try {
      const rawTemp = Number((await fileReader.readText(`${zoneDir}/temp`)).trim());
      if (!Number.isFinite(rawTemp)) continue;
      // Linux sysfs 通常以毫摄氏度表示（如 54000 = 54.0°C），少数驱动直接上报摄氏度。
      const celsius = rawTemp > 200 ? rawTemp / 1000 : rawTemp;
      if (celsius < MIN_VALID_TEMP_C || celsius > MAX_VALID_TEMP_C) continue;
      let zoneType = zone;
      try {
        const typeText = (await fileReader.readText(`${zoneDir}/type`)).trim();
        if (typeText) zoneType = typeText;
      } catch {
        // 缺少 type 文件不影响温度读数使用。
      }
      const isCpu = /x86_pkg|coretemp|k10temp|cpu|soc/i.test(zoneType);
      readings.push({ celsius, source: `linux-sysfs:${zoneType}`, isCpu });
    } catch {
      // 单个热区无权限或暂不可读时跳过继续尝试其余热区。
    }
  }

  if (readings.length === 0) {
    return { available: false, reason: '未读取到有效的 Linux 热区温度值' };
  }

  const preferred = readings.filter((item) => item.isCpu);
  const candidates = preferred.length > 0 ? preferred : readings;
  const hottest = candidates.reduce((best, cur) => (cur.celsius > best.celsius ? cur : best));
  return buildValidatedTemperature(hottest.celsius, hottest.source);
}

/**
 * 采集硬件温度；任何权限不足、平台不支持或命令异常均优雅降级返回 `{ available: false, reason }`，绝不抛错。
 *
 * @param platform - 目标操作系统平台。
 * @param execCommand - 命令执行器。
 * @param fileReader - 只读文件访问器。
 * @param signal - 可选中止信号。
 * @returns 温度指标或带降级说明的不可用结果。
 */
export async function probeTemperature(
  platform: NodeJS.Platform,
  execCommand: CommandExecutor,
  fileReader: FileReader,
  signal?: AbortSignal,
): Promise<TemperatureMetric> {
  try {
    if (platform === 'win32') {
      const res = await execCommand(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WIN_TEMPERATURE_SCRIPT],
        { timeoutMs: PROBE_TIMEOUT_MS, signal },
      );
      if (res.exitCode !== 0) {
        const denied = /access|denied|权限|拒绝/i.test(res.stderr);
        return {
          available: false,
          reason: denied ? '需要管理员权限才能读取 Windows WMI 温度传感器' : 'Windows 温度探针执行失败',
        };
      }
      return parseWindowsTemperatureJson(res.stdout);
    }
    if (platform === 'linux') {
      return await probeLinuxTemperature(fileReader);
    }
    return { available: false, reason: `当前平台 (${platform}) 未提供免提权内置温度传感器接口` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const denied = /access|denied|eacces|eperm|权限|拒绝/i.test(message);
    return {
      available: false,
      reason: denied ? '无权限访问硬件温度传感器' : `温度检测降级不可用：${message}`,
    };
  }
}
