/**
 * 桌宠系统监控状态联动单元测试：覆盖连续超阈值防抖、冷却期抑制、滞回恢复与各类静默开关场景。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { SystemMonitorService, evaluateMonitorAlerts } from './collector.ts';
import { PET_LINKAGE_ALERT_ANIM, PET_LINKAGE_RECOVERED_ANIM, PetMonitorLinkage } from './linkage.ts';
import type { PetLinkageDirective } from './linkage.ts';
import { DEFAULT_MONITOR_THRESHOLDS } from './types.ts';
import type { MonitorSwitches, MonitorThresholds, SystemSnapshot } from './types.ts';

function makeSnapshot(opts: {
  timestampMs: number;
  switches?: Partial<MonitorSwitches>;
  cpuPercent?: number;
  memoryPercent?: number;
  diskUsedPercent?: number;
  diskMount?: string;
  tempCelsius?: number;
  tempAvailable?: boolean;
  thresholds?: MonitorThresholds;
}): SystemSnapshot {
  const switches: MonitorSwitches = {
    enabled: true,
    cpuEnabled: true,
    memoryEnabled: true,
    diskEnabled: true,
    networkEnabled: false,
    temperatureEnabled: true,
    ...opts.switches,
  };
  const thresholds = opts.thresholds ?? DEFAULT_MONITOR_THRESHOLDS;
  const cpu =
    switches.cpuEnabled && opts.cpuPercent !== undefined
      ? { usagePercent: opts.cpuPercent, cores: 8, model: 'Mock', speedMhz: 3600 }
      : undefined;
  const memory =
    switches.memoryEnabled && opts.memoryPercent !== undefined
      ? {
          totalBytes: 10_000,
          usedBytes: Math.round(opts.memoryPercent * 100),
          freeBytes: Math.round((100 - opts.memoryPercent) * 100),
          usedPercent: opts.memoryPercent,
        }
      : undefined;
  const disk =
    switches.diskEnabled && opts.diskUsedPercent !== undefined
      ? {
          drives: [
            {
              mount: opts.diskMount ?? 'C:',
              totalBytes: 100_000,
              usedBytes: Math.round(opts.diskUsedPercent * 1000),
              freeBytes: Math.round((100 - opts.diskUsedPercent) * 1000),
              usedPercent: opts.diskUsedPercent,
            },
          ],
          totalBytes: 100_000,
          usedBytes: Math.round(opts.diskUsedPercent * 1000),
          freeBytes: Math.round((100 - opts.diskUsedPercent) * 1000),
          usedPercent: opts.diskUsedPercent,
          maxUsedPercent: opts.diskUsedPercent,
          hottestMount: opts.diskMount ?? 'C:',
          cached: false,
        }
      : undefined;
  const temperature =
    switches.temperatureEnabled && (opts.tempCelsius !== undefined || opts.tempAvailable === false)
      ? opts.tempAvailable === false
        ? { available: false, reason: '无传感器' }
        : { available: true, celsius: opts.tempCelsius, source: 'LibreHardwareMonitor' }
      : undefined;

  return {
    timestampMs: opts.timestampMs,
    switches,
    ...(cpu ? { cpu } : {}),
    ...(memory ? { memory } : {}),
    ...(disk ? { disk } : {}),
    ...(temperature ? { temperature } : {}),
    alerts: switches.enabled ? evaluateMonitorAlerts({ cpu, memory, disk, temperature }, thresholds) : [],
  };
}

describe('PetMonitorLinkage —— 防抖、冷却期与恢复滞回', () => {
  test('连续超阈值防抖：不足 N 次不触发，中途回落清零，连续达标后只触发一次告警', () => {
    const linkage = new PetMonitorLinkage({
      petLinkageEnabled: true,
      alertConsecutiveCount: 3,
      recoverConsecutiveCount: 2,
      cooldownMs: 60_000,
      recoveryHysteresis: 5,
    });

    // 第 1、2 次超阈值不足 3 次 → 静默
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 1_000, cpuPercent: 90 })), []);
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 2_000, cpuPercent: 91 })), []);
    // 中途正常一次 → 防抖计数清零
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 3_000, cpuPercent: 40 })), []);

    // 重新连续 3 次超阈值
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 4_000, cpuPercent: 88 })), []);
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 5_000, cpuPercent: 89 })), []);
    const fired = linkage.evaluate(makeSnapshot({ timestampMs: 6_000, cpuPercent: 92 }));
    assert.equal(fired.length, 1);
    assert.equal(fired[0].kind, 'alert');
    assert.equal(fired[0].workState, 'error');
    assert.equal(fired[0].anim, PET_LINKAGE_ALERT_ANIM);
    assert.equal(fired[0].metric, 'cpu');
    assert.ok(fired[0].text.includes('92%'));
    assert.deepEqual(linkage.getActiveAlertMetrics(), ['cpu']);

    // 持续高负载期间不再重复刷屏
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 7_000, cpuPercent: 95 })), []);
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 8_000, cpuPercent: 96 })), []);
  });

  test('恢复判定遵循滞回余量与连续次数，满足后发出雀跃庆祝指令', () => {
    const linkage = new PetMonitorLinkage({
      alertConsecutiveCount: 1,
      recoverConsecutiveCount: 2,
      cooldownMs: 30_000,
      recoveryHysteresis: 5,
    });

    // 触发 CPU 告警（阈值 85）
    const alert = linkage.evaluate(makeSnapshot({ timestampMs: 1_000, cpuPercent: 90 }));
    assert.equal(alert.length, 1);

    // 82% 虽然低于 85%，但未低于滞回线 80% → 暂不判定恢复
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 2_000, cpuPercent: 82 })), []);
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 3_000, cpuPercent: 81 })), []);
    assert.deepEqual(linkage.getActiveAlertMetrics(), ['cpu']);

    // 跌至 75%（<= 80%）第 1 次不足 2 次
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 4_000, cpuPercent: 75 })), []);
    // 第 2 次满足恢复防抖 → 发出 recovered
    const recovered = linkage.evaluate(makeSnapshot({ timestampMs: 5_000, cpuPercent: 60 }));
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].kind, 'recovered');
    assert.equal(recovered[0].workState, 'success');
    assert.equal(recovered[0].anim, PET_LINKAGE_RECOVERED_ANIM);
    assert.equal(recovered[0].metric, 'cpu');
    assert.ok(recovered[0].text.includes('60%'));
    assert.deepEqual(linkage.getActiveAlertMetrics(), []);
  });

  test('冷却期内再次飙高被抑制且不产生幽灵恢复；过冷却期后恢复触发', () => {
    const linkage = new PetMonitorLinkage({
      alertConsecutiveCount: 1,
      recoverConsecutiveCount: 1,
      cooldownMs: 60_000,
      recoveryHysteresis: 0,
    });

    // t=10s 触发并随后 t=15s 恢复
    assert.equal(linkage.evaluate(makeSnapshot({ timestampMs: 10_000, memoryPercent: 92 })).length, 1);
    assert.equal(linkage.evaluate(makeSnapshot({ timestampMs: 15_000, memoryPercent: 50 }))[0]?.kind, 'recovered');

    // t=30s 仍在 60s 冷却期内 → 抑制告警
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 30_000, memoryPercent: 95 })), []);
    assert.deepEqual(linkage.getActiveAlertMetrics(), []);
    // 随后回落也不得发出幽灵恢复指令
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 35_000, memoryPercent: 45 })), []);

    // t=70s 已过冷却期（70s - 10s >= 60s）→ 允许再次触发
    const secondAlert = linkage.evaluate(makeSnapshot({ timestampMs: 70_000, memoryPercent: 91 }));
    assert.equal(secondAlert.length, 1);
    assert.equal(secondAlert[0].kind, 'alert');
    assert.equal(secondAlert[0].metric, 'memory');
  });

  test('覆盖磁盘（含盘符）与温度四类指标的联动指令', () => {
    const linkage = new PetMonitorLinkage({
      alertConsecutiveCount: 1,
      recoverConsecutiveCount: 1,
      cooldownMs: 0,
      recoveryHysteresis: 0,
    });

    const alerts = linkage.evaluate(
      makeSnapshot({
        timestampMs: 1_000,
        diskUsedPercent: 94,
        diskMount: 'D:',
        tempCelsius: 88,
      }),
    );
    assert.equal(alerts.length, 2);
    const diskAlert = alerts.find((item) => item.metric === 'disk');
    const tempAlert = alerts.find((item) => item.metric === 'temperature');
    assert.ok(diskAlert && diskAlert.text.includes('D:') && diskAlert.mount === 'D:');
    assert.ok(tempAlert && tempAlert.text.includes('88°C'));

    const recovered = linkage.evaluate(
      makeSnapshot({
        timestampMs: 2_000,
        diskUsedPercent: 70,
        diskMount: 'D:',
        tempCelsius: 55,
      }),
    );
    assert.equal(recovered.length, 2);
    assert.ok(recovered.every((item) => item.kind === 'recovered' && item.workState === 'success'));
  });
});

describe('PetMonitorLinkage —— 静默开关与采集服务挂接', () => {
  test('petLinkageEnabled=false 时完全静默，重新开启后从零开始防抖', () => {
    const linkage = new PetMonitorLinkage({
      petLinkageEnabled: false,
      alertConsecutiveCount: 2,
      cooldownMs: 0,
    });

    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 1_000, cpuPercent: 95 })), []);
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 2_000, cpuPercent: 96 })), []);

    linkage.updateOptions({ petLinkageEnabled: true });
    // 开启后第 1 次仍需重新累计，不得沿用静默期间的状态
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 3_000, cpuPercent: 96 })), []);
    assert.equal(linkage.evaluate(makeSnapshot({ timestampMs: 4_000, cpuPercent: 97 })).length, 1);
  });

  test('单个指标开关关闭或传感器降级不可用时静默，绝不伪造恢复指令', () => {
    const linkage = new PetMonitorLinkage({
      alertConsecutiveCount: 1,
      recoverConsecutiveCount: 1,
      cooldownMs: 0,
      recoveryHysteresis: 0,
    });

    // 先让 CPU 与温度进入活跃告警态
    assert.equal(linkage.evaluate(makeSnapshot({ timestampMs: 1_000, cpuPercent: 95, tempCelsius: 89 })).length, 2);

    // 关闭 cpuEnabled、温度传感器变为不可用 → 静默清空，不发任何指令
    const muted = linkage.evaluate(
      makeSnapshot({
        timestampMs: 2_000,
        switches: { cpuEnabled: false },
        tempAvailable: false,
      }),
    );
    assert.deepEqual(muted, []);
    assert.deepEqual(linkage.getActiveAlertMetrics(), []);
  });

  test('监控总开关关闭时静默并清空活跃告警态', () => {
    const linkage = new PetMonitorLinkage({ alertConsecutiveCount: 1, cooldownMs: 0 });
    assert.equal(linkage.evaluate(makeSnapshot({ timestampMs: 1_000, cpuPercent: 95 })).length, 1);
    assert.deepEqual(linkage.evaluate(makeSnapshot({ timestampMs: 2_000, switches: { enabled: false } })), []);
    assert.deepEqual(linkage.getActiveAlertMetrics(), []);
  });

  test('attach() 与 SystemMonitorService 联动转发并在 dispose 后停止', async () => {
    let memFree = 500;
    const service = new SystemMonitorService(
      {
        cpuEnabled: false,
        memoryEnabled: true,
        diskEnabled: false,
        networkEnabled: false,
        temperatureEnabled: false,
        thresholds: { memoryPercent: 85 },
      },
      { now: () => 5_000, totalmem: () => 10_000, freemem: () => memFree },
    );

    const linkage = new PetMonitorLinkage({
      alertConsecutiveCount: 1,
      recoverConsecutiveCount: 1,
      cooldownMs: 0,
      recoveryHysteresis: 0,
    });
    const received: PetLinkageDirective[] = [];
    const detach = linkage.attach(service, (directive) => received.push(directive));

    await service.sampleNow(); // 95% -> alert
    memFree = 5_000;
    await service.sampleNow(); // 50% -> recovered

    assert.equal(received.length, 2);
    assert.equal(received[0].kind, 'alert');
    assert.equal(received[1].kind, 'recovered');

    detach();
    linkage.reset();
    memFree = 500;
    await service.sampleNow();
    assert.equal(received.length, 2, 'detach 后不再收到指令');
  });
});
