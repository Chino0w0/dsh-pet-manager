/**
 * 系统监控采集器单元测试：覆盖开关矩阵、CPU/内存/磁盘/网络/温度探针、节流缓存、温度降级与环形历史缓冲。
 * 所有测试均注入 mock 执行器与时钟，绝不拉起真实系统子进程或修改本机状态。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  DEFAULT_MONITOR_THRESHOLDS,
  SystemMonitorService,
  evaluateMonitorAlerts,
  parseDarwinNetstatOutput,
  parseLinuxProcNetDev,
  parseMonitorOptions,
  parsePosixDfOutput,
  parseWindowsDiskJson,
  parseWindowsNetStatsJson,
  parseWindowsTemperatureJson,
} from './index.ts';
import type { CommandExecResult, CommandExecutor, CpuCoreSample, FileReader } from './index.ts';

function makeCpuCores(busy: number, idle: number, count = 4): readonly CpuCoreSample[] {
  return Array.from({ length: count }, () => ({
    model: 'Mock Ryzen 9',
    speed: 3800,
    times: { user: busy, nice: 0, sys: 0, idle, irq: 0 },
  }));
}

function createNoopExec(): { exec: CommandExecutor; calls: { command: string; args: readonly string[] }[] } {
  const calls: { command: string; args: readonly string[] }[] = [];
  const exec: CommandExecutor = async (command, args) => {
    calls.push({ command, args });
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  return { exec, calls };
}

describe('parseMonitorOptions —— 选项校验与默认值', () => {
  test('缺省入参 → 高成本网络与温度探针关闭', () => {
    const opts = parseMonitorOptions();
    assert.equal(opts.enabled, true);
    assert.equal(opts.cpuEnabled, true);
    assert.equal(opts.memoryEnabled, true);
    assert.equal(opts.diskEnabled, true);
    assert.equal(opts.networkEnabled, false);
    assert.equal(opts.temperatureEnabled, false);
    assert.equal(opts.historyLimit, 60);
    assert.equal(opts.diskCacheTtlMs, 30_000);
  });

  test('局部 thresholds 补丁 → 仅覆盖传入项并保留其余默认阈值', () => {
    const opts = parseMonitorOptions({ thresholds: { cpuPercent: 72 } });
    assert.equal(opts.thresholds.cpuPercent, 72);
    assert.equal(opts.thresholds.memoryPercent, DEFAULT_MONITOR_THRESHOLDS.memoryPercent);
    assert.equal(opts.thresholds.diskUsedPercent, DEFAULT_MONITOR_THRESHOLDS.diskUsedPercent);
    assert.equal(opts.thresholds.tempCelsius, DEFAULT_MONITOR_THRESHOLDS.tempCelsius);
  });

  test('非法范围参数 → 抛出校验异常', () => {
    assert.throws(() => parseMonitorOptions({ intervalMs: 50 }));
    assert.throws(() => parseMonitorOptions({ thresholds: { cpuPercent: 120 } }));
    assert.throws(() => parseMonitorOptions('bad-input'));
  });
});

describe('SystemMonitorService —— 各项独立开关控制', () => {
  test('总开关 enabled=false → 跳过全部探针且不触发子进程或监听器', async () => {
    let cpuCalls = 0;
    let memCalls = 0;
    const { exec, calls } = createNoopExec();
    let listenerCalls = 0;

    const service = new SystemMonitorService(
      { enabled: false, temperatureEnabled: true },
      {
        platform: 'win32',
        now: () => 1_000,
        cpus: () => {
          cpuCalls += 1;
          return makeCpuCores(100, 100);
        },
        totalmem: () => {
          memCalls += 1;
          return 16_000;
        },
        freemem: () => 8_000,
        execCommand: exec,
      },
    );
    service.onSnapshot(() => {
      listenerCalls += 1;
    });

    const snap = await service.sampleNow();
    assert.equal(cpuCalls, 0);
    assert.equal(memCalls, 0);
    assert.equal(calls.length, 0);
    assert.equal(listenerCalls, 0);
    assert.equal(snap.cpu, undefined);
    assert.equal(snap.memory, undefined);
    assert.equal(snap.disk, undefined);
    assert.equal(snap.network, undefined);
    assert.equal(snap.temperature, undefined);
    assert.deepEqual(snap.alerts, []);
  });

  test('关闭 temperatureEnabled 时完全不拉起温度探测子进程', async () => {
    const { exec, calls } = createNoopExec();
    const service = new SystemMonitorService(
      {
        enabled: true,
        cpuEnabled: true,
        memoryEnabled: true,
        diskEnabled: false,
        networkEnabled: false,
        temperatureEnabled: false,
      },
      {
        platform: 'win32',
        now: () => 2_000,
        cpus: () => makeCpuCores(50, 50),
        totalmem: () => 10_000,
        freemem: () => 4_000,
        execCommand: exec,
        cpuInitialSampleDelayMs: 0,
      },
    );

    const snap = await service.sampleNow();
    assert.equal(calls.length, 0);
    assert.ok(snap.cpu !== undefined);
    assert.ok(snap.memory !== undefined);
    assert.equal(snap.disk, undefined);
    assert.equal(snap.network, undefined);
    assert.equal(snap.temperature, undefined);
  });

  test('动态 updateOptions 单项开关切换 → 仅采集已开启指标', async () => {
    const { exec, calls } = createNoopExec();
    const service = new SystemMonitorService(
      {
        cpuEnabled: false,
        memoryEnabled: false,
        diskEnabled: false,
        networkEnabled: false,
        temperatureEnabled: false,
      },
      {
        platform: 'win32',
        now: () => 3_000,
        cpus: () => makeCpuCores(50, 50),
        totalmem: () => 10_000,
        freemem: () => 2_000,
        execCommand: exec,
      },
    );

    const emptySnap = await service.sampleNow();
    assert.equal(emptySnap.cpu, undefined);
    assert.equal(emptySnap.memory, undefined);
    assert.equal(calls.length, 0);

    service.updateOptions({ memoryEnabled: true });
    const memOnlySnap = await service.sampleNow();
    assert.equal(memOnlySnap.cpu, undefined);
    assert.equal(memOnlySnap.memory?.usedPercent, 80);
    assert.equal(calls.length, 0);
  });
});

describe('SystemMonitorService —— CPU 与内存采集', () => {
  test('CPU 首次双采样差值 + 后续连续差值均零子进程开销', async () => {
    const samples: readonly (readonly CpuCoreSample[])[] = [
      makeCpuCores(100, 100, 8),
      makeCpuCores(160, 140, 8), // delta busy=60, idle=40 => 60%
      makeCpuCores(250, 150, 8), // delta busy=90, idle=10 => 90%
    ];
    let idx = 0;
    const { exec, calls } = createNoopExec();

    const service = new SystemMonitorService(
      {
        cpuEnabled: true,
        memoryEnabled: true,
        diskEnabled: false,
        networkEnabled: false,
        temperatureEnabled: false,
        thresholds: { cpuPercent: 85 },
      },
      {
        platform: 'win32',
        now: () => 10_000,
        cpus: () => samples[Math.min(idx++, samples.length - 1)],
        totalmem: () => 16 * 1024 * 1024 * 1024,
        freemem: () => 4 * 1024 * 1024 * 1024,
        execCommand: exec,
        delay: async () => undefined,
        cpuInitialSampleDelayMs: 50,
      },
    );

    const first = await service.sampleNow();
    assert.equal(calls.length, 0);
    assert.equal(first.cpu?.usagePercent, 60);
    assert.equal(first.cpu?.cores, 8);
    assert.equal(first.cpu?.model, 'Mock Ryzen 9');
    assert.equal(first.memory?.usedPercent, 75);
    assert.equal(first.alerts.length, 0);

    const second = await service.sampleNow();
    assert.equal(second.cpu?.usagePercent, 90);
    assert.equal(second.alerts.length, 1);
    assert.equal(second.alerts[0].metric, 'cpu');
    assert.equal(second.alerts[0].severity, 'warning');
  });

  test('os.cpus() 返回空数组或时间未递增 → 安全返回 0% 不出 NaN', async () => {
    const service = new SystemMonitorService(
      { diskEnabled: false, networkEnabled: false, temperatureEnabled: false },
      {
        now: () => 1_000,
        cpus: () => [],
        totalmem: () => 0,
        freemem: () => 0,
      },
    );

    const snap = await service.sampleNow();
    assert.equal(snap.cpu?.usagePercent, 0);
    assert.equal(snap.cpu?.cores, 0);
    assert.equal(snap.memory?.usedPercent, 0);
  });
});

describe('SystemMonitorService —— 磁盘采集与节流缓存', () => {
  test('Windows JSON 磁盘采集在 TTL 内命中缓存，过期后重新采样', async () => {
    let clock = 100_000;
    let execCount = 0;
    const exec: CommandExecutor = async (): Promise<CommandExecResult> => {
      execCount += 1;
      const freeSpace = execCount === 1 ? 100_000_000 : 50_000_000;
      return {
        stdout: JSON.stringify([
          { DeviceID: 'C:', VolumeName: 'System', Size: 1_000_000_000, FreeSpace: freeSpace },
          { DeviceID: 'D:', VolumeName: 'Data', Size: 2_000_000_000, FreeSpace: 1_500_000_000 },
        ]),
        stderr: '',
        exitCode: 0,
      };
    };

    const service = new SystemMonitorService(
      {
        cpuEnabled: false,
        memoryEnabled: false,
        diskEnabled: true,
        networkEnabled: false,
        temperatureEnabled: false,
        diskCacheTtlMs: 30_000,
        thresholds: { diskUsedPercent: 90 },
      },
      { platform: 'win32', now: () => clock, execCommand: exec },
    );

    const s1 = await service.sampleNow();
    assert.equal(execCount, 1);
    assert.equal(s1.disk?.cached, false);
    assert.equal(s1.disk?.drives.length, 2);
    assert.equal(s1.disk?.hottestMount, 'C:');
    assert.equal(s1.disk?.maxUsedPercent, 90);
    assert.equal(s1.alerts[0]?.metric, 'disk');

    clock += 15_000;
    const s2 = await service.sampleNow();
    assert.equal(execCount, 1, 'TTL 内不应重复拉起磁盘子进程');
    assert.equal(s2.disk?.cached, true);
    assert.equal(s2.disk?.maxUsedPercent, 90);

    clock += 20_000;
    const s3 = await service.sampleNow();
    assert.equal(execCount, 2, 'TTL 过期后应刷新磁盘数据');
    assert.equal(s3.disk?.cached, false);
    assert.equal(s3.disk?.maxUsedPercent, 95);
    assert.equal(s3.alerts[0]?.severity, 'critical');
  });

  test('POSIX df -kP 解析支持含空格挂载点并忽略 tmpfs 伪文件系统', () => {
    const dfOut = [
      'Filesystem 1024-blocks Used Available Capacity Mounted on',
      'tmpfs 1024000 1000 1023000 1% /run',
      '/dev/sda1 100000 80000 20000 80% /',
      '/dev/sdb1 200000 50000 150000 25% /Volumes/My Disk',
    ].join('\n');
    const drives = parsePosixDfOutput(dfOut);
    assert.equal(drives.length, 2);
    assert.equal(drives[0].mount, '/');
    assert.equal(drives[0].usedPercent, 80);
    assert.equal(drives[1].mount, '/Volumes/My Disk');
    assert.equal(drives[1].usedPercent, 25);
  });

  test('Windows 单盘 JSON 对象（非数组）与 BOM 头均可正常解析', () => {
    const raw = '\uFEFF' + JSON.stringify({ DeviceID: 'C:', VolumeName: 'OS', Size: 1000, FreeSpace: 250 });
    const drives = parseWindowsDiskJson(raw);
    assert.equal(drives.length, 1);
    assert.equal(drives[0].mount, 'C:');
    assert.equal(drives[0].usedPercent, 75);
  });
});

describe('SystemMonitorService —— 网络速率差值采集', () => {
  test('Windows 网卡统计：首次速率为 0，二次采样按时间差计算 B/s，计数回绕钳制为 0', async () => {
    let clock = 10_000;
    const payloads = [
      JSON.stringify([
        { Name: 'Ethernet', ReceivedBytes: 1_000, SentBytes: 500 },
        { Name: 'Wi-Fi', ReceivedBytes: 2_000, SentBytes: 1_500 },
      ]),
      JSON.stringify([
        { Name: 'Ethernet', ReceivedBytes: 5_000, SentBytes: 1_500 },
        { Name: 'Wi-Fi', ReceivedBytes: 4_000, SentBytes: 2_500 },
      ]),
      // 模拟网卡重置导致计数器归零
      JSON.stringify([{ Name: 'Ethernet', ReceivedBytes: 100, SentBytes: 50 }]),
    ];
    let idx = 0;
    const exec: CommandExecutor = async () => ({
      stdout: payloads[idx++] ?? '[]',
      stderr: '',
      exitCode: 0,
    });

    const service = new SystemMonitorService(
      { cpuEnabled: false, memoryEnabled: false, diskEnabled: false, networkEnabled: true, temperatureEnabled: false },
      { platform: 'win32', now: () => clock, execCommand: exec },
    );

    const first = await service.sampleNow();
    assert.equal(first.network?.rxBytesPerSec, 0);
    assert.equal(first.network?.txBytesPerSec, 0);
    assert.equal(first.network?.rxTotalBytes, 3_000);
    assert.equal(first.network?.txTotalBytes, 2_000);
    assert.equal(first.network?.interfaceCount, 2);

    clock += 2_000; // 2 秒内 rx +6000 (3000 B/s), tx +2000 (1000 B/s)
    const second = await service.sampleNow();
    assert.equal(second.network?.rxBytesPerSec, 3_000);
    assert.equal(second.network?.txBytesPerSec, 1_000);

    clock += 2_000;
    const third = await service.sampleNow();
    assert.equal(third.network?.rxBytesPerSec, 0);
    assert.equal(third.network?.txBytesPerSec, 0);
  });

  test('Linux /proc/net/dev 解析跳过 lo 并正确汇总多网卡', async () => {
    let clock = 5_000;
    const files = [
      [
        'Inter-|   Receive                                                |  Transmit',
        ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
        '    lo: 999999   100    0    0    0     0          0         0 999999   100    0    0    0     0       0          0',
        '  eth0: 10000     10    0    0    0     0          0         0  2000     5    0    0    0     0       0          0',
      ].join('\n'),
      [
        'Inter-|   Receive                                                |  Transmit',
        ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
        '    lo: 999999   100    0    0    0     0          0         0 999999   100    0    0    0     0       0          0',
        '  eth0: 15000     15    0    0    0     0          0         0  4500     8    0    0    0     0       0          0',
      ].join('\n'),
    ];
    let readIdx = 0;
    const reader: FileReader = {
      readText: async () => files[readIdx++] ?? '',
      listDir: async () => [],
    };
    const { exec, calls } = createNoopExec();

    const service = new SystemMonitorService(
      { cpuEnabled: false, memoryEnabled: false, diskEnabled: false, networkEnabled: true, temperatureEnabled: false },
      { platform: 'linux', now: () => clock, execCommand: exec, fileReader: reader },
    );

    const s1 = await service.sampleNow();
    assert.equal(calls.length, 0, 'Linux 读 /proc/net/dev 不应拉起子进程');
    assert.equal(s1.network?.rxBytesPerSec, 0);
    assert.equal(s1.network?.rxTotalBytes, 10_000);

    clock += 1_000;
    const s2 = await service.sampleNow();
    assert.equal(s2.network?.rxBytesPerSec, 5_000);
    assert.equal(s2.network?.txBytesPerSec, 2_500);
  });

  test('解析器直接单测：Windows 单对象、Linux 与 macOS netstat', () => {
    const win = parseWindowsNetStatsJson(JSON.stringify({ Name: 'Eth0', ReceivedBytes: 42, SentBytes: 84 }));
    assert.deepEqual(win, { rxTotalBytes: 42, txTotalBytes: 84, interfaceCount: 1 });

    const linux = parseLinuxProcNetDev('h1\nh2\n  lo: 1 0 0 0 0 0 0 0 1\n  wlan0: 300 1 0 0 0 0 0 0 150');
    assert.deepEqual(linux, { rxTotalBytes: 300, txTotalBytes: 150, interfaceCount: 1 });

    const mac = parseDarwinNetstatOutput(
      [
        'Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll',
        'lo0 16384 <Link#1> lo0 10 0 500 10 0 500 0',
        'en0 1500 <Link#4> aa:bb 20 0 1234 15 0 5678 0',
      ].join('\n'),
    );
    assert.deepEqual(mac, { rxTotalBytes: 1234, txTotalBytes: 5678, interfaceCount: 1 });
  });
});

describe('SystemMonitorService —— 温度探测与优雅降级', () => {
  test('Windows 温度可用（LibreHardwareMonitor 与 MSAcpi 原始值）→ 正常返回摄氏度并可触发告警', async () => {
    const exec: CommandExecutor = async () => ({
      stdout: JSON.stringify({ source: 'LibreHardwareMonitor', celsius: 86.44 }),
      stderr: '',
      exitCode: 0,
    });
    const service = new SystemMonitorService(
      {
        cpuEnabled: false,
        memoryEnabled: false,
        diskEnabled: false,
        networkEnabled: false,
        temperatureEnabled: true,
        thresholds: { tempCelsius: 80 },
      },
      { platform: 'win32', now: () => 1_000, execCommand: exec },
    );

    const snap = await service.sampleNow();
    assert.deepEqual(snap.temperature, {
      available: true,
      celsius: 86.4,
      source: 'LibreHardwareMonitor',
    });
    assert.equal(snap.alerts.length, 1);
    assert.equal(snap.alerts[0].metric, 'temperature');

    // 验证原始 MSAcpi_ThermalZoneTemperature 十分之一开尔文换算（3332 => 60.1°C）
    const acpi = parseWindowsTemperatureJson(JSON.stringify([{ CurrentTemperature: 3332 }]));
    assert.deepEqual(acpi, {
      available: true,
      celsius: 60.1,
      source: 'MSAcpi_ThermalZoneTemperature',
    });
  });

  test('Windows 权限不足 / 异常抛出 / 非法 JSON / 异常高值 → 一律优雅降级绝不抛错', async () => {
    const cases: CommandExecutor[] = [
      async () => ({ stdout: '', stderr: 'Access denied', exitCode: 1 }),
      async () => {
        throw new Error('EPERM: access denied');
      },
      async () => ({ stdout: 'not-valid-json', stderr: '', exitCode: 0 }),
      async () => ({ stdout: JSON.stringify({ source: 'Broken', celsius: 999 }), stderr: '', exitCode: 0 }),
      async () => ({
        stdout: JSON.stringify({ available: false, reason: '未检测到可用的硬件温度传感器' }),
        stderr: '',
        exitCode: 0,
      }),
    ];

    for (const exec of cases) {
      const service = new SystemMonitorService(
        {
          cpuEnabled: false,
          memoryEnabled: false,
          diskEnabled: false,
          networkEnabled: false,
          temperatureEnabled: true,
        },
        { platform: 'win32', now: () => 2_000, execCommand: exec },
      );
      const snap = await service.sampleNow();
      assert.equal(snap.temperature?.available, false);
      assert.ok(typeof snap.temperature?.reason === 'string' && snap.temperature.reason.length > 0);
      assert.equal(snap.alerts.length, 0);
    }
  });

  test('Linux sysfs 优先读取 CPU 热区；目录不存在时优雅降级', async () => {
    const okReader: FileReader = {
      listDir: async () => ['cooling_device0', 'thermal_zone0', 'thermal_zone1'],
      readText: async (filePath) => {
        if (filePath === '/sys/class/thermal/thermal_zone0/temp') return '48000\n';
        if (filePath === '/sys/class/thermal/thermal_zone0/type') return 'acpitz\n';
        if (filePath === '/sys/class/thermal/thermal_zone1/temp') return '67500\n';
        if (filePath === '/sys/class/thermal/thermal_zone1/type') return 'x86_pkg_temp\n';
        throw new Error('ENOENT');
      },
    };
    const service = new SystemMonitorService(
      { cpuEnabled: false, memoryEnabled: false, diskEnabled: false, networkEnabled: false, temperatureEnabled: true },
      { platform: 'linux', now: () => 1_000, fileReader: okReader },
    );
    const snap = await service.sampleNow();
    assert.deepEqual(snap.temperature, {
      available: true,
      celsius: 67.5,
      source: 'linux-sysfs:x86_pkg_temp',
    });

    const missingService = new SystemMonitorService(
      { cpuEnabled: false, memoryEnabled: false, diskEnabled: false, networkEnabled: false, temperatureEnabled: true },
      {
        platform: 'linux',
        now: () => 2_000,
        fileReader: {
          listDir: async () => {
            throw new Error('ENOENT');
          },
          readText: async () => {
            throw new Error('ENOENT');
          },
        },
      },
    );
    const fallbackSnap = await missingService.sampleNow();
    assert.equal(fallbackSnap.temperature?.available, false);
    assert.ok(fallbackSnap.temperature?.reason);
  });

  test('macOS 无免提权温度接口 → 优雅降级不抛错', async () => {
    const service = new SystemMonitorService(
      { cpuEnabled: false, memoryEnabled: false, diskEnabled: false, networkEnabled: false, temperatureEnabled: true },
      { platform: 'darwin', now: () => 1_000 },
    );
    const snap = await service.sampleNow();
    assert.equal(snap.temperature?.available, false);
    assert.ok(snap.temperature?.reason?.includes('darwin'));
  });
});

describe('SystemMonitorService —— 环形历史缓冲、订阅隔离与启停生命周期', () => {
  test('环形缓冲区保留最近 historyLimit 点，updateOptions 缩容立即生效', async () => {
    let clock = 1_000;
    const service = new SystemMonitorService(
      {
        cpuEnabled: false,
        memoryEnabled: true,
        diskEnabled: false,
        networkEnabled: false,
        temperatureEnabled: false,
        historyLimit: 3,
      },
      { now: () => (clock += 1_000), totalmem: () => 1000, freemem: () => 500 },
    );

    assert.equal(service.getLatest(), null);
    for (let i = 0; i < 5; i++) {
      await service.sampleNow();
    }
    const hist = service.getHistory();
    assert.equal(hist.length, 3);
    assert.deepEqual(
      hist.map((s) => s.timestampMs),
      [4_000, 5_000, 6_000],
    );
    assert.equal(service.getLatest()?.timestampMs, 6_000);
    assert.equal(service.getHistory(2).length, 2);
    assert.equal(service.getHistory(0).length, 0);

    service.updateOptions({ historyLimit: 2 });
    assert.deepEqual(
      service.getHistory().map((s) => s.timestampMs),
      [5_000, 6_000],
    );
  });

  test('onSnapshot 监听器异常隔离与 disposer 退订', async () => {
    const received: number[] = [];
    const service = new SystemMonitorService(
      { cpuEnabled: false, memoryEnabled: true, diskEnabled: false, networkEnabled: false, temperatureEnabled: false },
      { now: () => 9_000, totalmem: () => 1000, freemem: () => 400 },
    );

    service.onSnapshot(() => {
      throw new Error('listener boom');
    });
    const dispose = service.onSnapshot((snap) => {
      received.push(snap.timestampMs);
    });

    await service.sampleNow();
    assert.deepEqual(received, [9_000]);

    dispose();
    await service.sampleNow();
    assert.deepEqual(received, [9_000]);
  });

  test('start/stop 启停与 evaluateMonitorAlerts 级别判定', async () => {
    let sampled = 0;
    const service = new SystemMonitorService(
      {
        intervalMs: 500,
        cpuEnabled: false,
        memoryEnabled: true,
        diskEnabled: false,
        networkEnabled: false,
        temperatureEnabled: false,
      },
      { now: () => 1_000, totalmem: () => 1000, freemem: () => 100 },
    );

    const firstSampled = new Promise<void>((resolve) => {
      service.onSnapshot(() => {
        sampled += 1;
        resolve();
      });
    });

    service.start();
    service.start(); // 幂等
    assert.equal(service.isRunning(), true);
    await firstSampled;
    service.stop();
    assert.equal(service.isRunning(), false);
    assert.ok(sampled >= 1);

    const alerts = evaluateMonitorAlerts(
      {
        cpu: { usagePercent: 97, cores: 4, model: 'X', speedMhz: 3000 },
        memory: { totalBytes: 100, usedBytes: 86, freeBytes: 14, usedPercent: 86 },
      },
      DEFAULT_MONITOR_THRESHOLDS,
    );
    assert.equal(alerts.length, 2);
    assert.equal(alerts[0].severity, 'critical');
    assert.equal(alerts[1].severity, 'warning');
  });

  test('并发 sampleNow 单飞去重 + 关闭磁盘开关时清空节流缓存', async () => {
    let execCount = 0;
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const exec: CommandExecutor = async () => {
      execCount += 1;
      if (execCount === 1) await probeGate;
      return {
        stdout: JSON.stringify([{ DeviceID: 'C:', Size: 1000, FreeSpace: 400 }]),
        stderr: '',
        exitCode: 0,
      };
    };

    const service = new SystemMonitorService(
      {
        cpuEnabled: false,
        memoryEnabled: false,
        diskEnabled: true,
        networkEnabled: false,
        temperatureEnabled: false,
        diskCacheTtlMs: 60_000,
      },
      { platform: 'win32', now: () => 50_000, execCommand: exec },
    );

    const p1 = service.sampleNow();
    const p2 = service.sampleNow();
    releaseProbe();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(execCount, 1, '并发 sampleNow 应共享同一在途探针');
    assert.equal(r1, r2);

    // 关闭再重开 diskEnabled 应清空缓存，立即重新采集
    service.updateOptions({ diskEnabled: false });
    service.updateOptions({ diskEnabled: true });
    await service.sampleNow();
    assert.equal(execCount, 2);
  });

  test('先 start(enabled=false) 再 updateOptions({ enabled: true }) → 自动拉起周期采样', async () => {
    const service = new SystemMonitorService(
      {
        enabled: false,
        intervalMs: 500,
        cpuEnabled: false,
        memoryEnabled: true,
        diskEnabled: false,
        networkEnabled: false,
        temperatureEnabled: false,
      },
      { now: () => 8_000, totalmem: () => 1000, freemem: () => 250 },
    );

    const resumed = new Promise<number>((resolve) => {
      service.onSnapshot((snap) => resolve(snap.memory?.usedPercent ?? -1));
    });

    service.start();
    assert.equal(service.isRunning(), true);
    assert.equal(service.getLatest(), null);

    service.updateOptions({ enabled: true });
    const usedPercent = await resumed;
    service.stop();
    assert.equal(usedPercent, 75);
  });
});
