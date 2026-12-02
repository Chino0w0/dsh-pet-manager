/**
 * 仿 QQ 电脑管家的电脑体检与健康评分纯函数：按权重扣分输出 0–100 分、健康等级与一键优化建议。
 * 纯函数无 IO、无时钟读取，同一输入恒产生相同报告，便于服务端、前端与单测复用。
 * @module dsh-pet/src/manager/monitor/health
 */
import type { SystemSnapshot } from './types.ts';

/** 1 MiB 字节数。 */
const BYTES_PER_MIB = 1024 * 1024;

/** 1 GiB 字节数。 */
const BYTES_PER_GIB = 1024 * 1024 * 1024;

/** 电脑体检综合健康等级。 */
export type HealthGrade = 'excellent' | 'good' | 'attention' | 'warning' | 'unknown';

/** 单条体检项状态。 */
export type HealthItemStatus = 'ok' | 'warning' | 'critical' | 'skipped';

/** 电脑体检覆盖的七大维度。 */
export type HealthCategory = 'cpu' | 'memory' | 'disk' | 'temperature' | 'junk' | 'startup' | 'contextMenu';

/** 一键优化建议对应的动作标识。 */
export type HealthActionId =
  'open-processes' | 'clean-junk' | 'manage-startup' | 'manage-context-menu' | 'check-cooling';

/** 异常体检项附带的一键优化建议。 */
export interface HealthSuggestion {
  readonly actionId: HealthActionId;
  readonly label: string;
  readonly detail: string;
}

/** 单条电脑体检结果明细。 */
export interface HealthCheckItem {
  readonly category: HealthCategory;
  readonly title: string;
  readonly status: HealthItemStatus;
  /** 本项实际扣除分值（>= 0）。 */
  readonly deduction: number;
  /** 本项最大扣分权重。 */
  readonly maxDeduction: number;
  /** 面向用户的指标摘要。 */
  readonly summary: string;
  /** 异常时提供的一键优化建议；健康或跳过项不返回。 */
  readonly suggestion?: HealthSuggestion;
}

/** 电脑体检输入参数（全部可选，缺失维度自动标记为跳过且不扣分）。 */
export interface HealthCheckInput {
  /** 最新实时系统监控快照。 */
  readonly snapshot?: SystemSnapshot | null;
  /** 已扫描出的可清理垃圾总字节数。 */
  readonly junkBytes?: number;
  /** 已启用的开机启动项数量。 */
  readonly startupCount?: number;
  /** 已检测到的第三方右键菜单数量。 */
  readonly contextMenuCount?: number;
  /** 报告生成时间戳（毫秒；未传时取 `snapshot?.timestampMs ?? 0`）。 */
  readonly checkedAtMs?: number;
}

/** 电脑体检综合报告。 */
export interface HealthReport {
  /** 综合健康分（0–100 整数）。 */
  readonly score: number | null;
  /** 实际测得的维度数；未测维度不代表健康。 */
  readonly checkedCount: number;
  /** 健康等级：`90–100` excellent、`75–89` good、`55–74` attention、`0–54` warning。 */
  readonly grade: HealthGrade;
  /** 顶部总评文案。 */
  readonly headline: string;
  /** 需要关注的异常项计数（`warning` + `critical`）。 */
  readonly issueCount: number;
  /** 七大维度的体检明细列表。 */
  readonly items: readonly HealthCheckItem[];
  /** 报告时间戳（Unix 毫秒）。 */
  readonly checkedAtMs: number;
}

/** 各项相对权重；清单项无性能权重，缺测项不参与换算。 */
export const HEALTH_WEIGHTS: Readonly<Record<HealthCategory, number>> = Object.freeze({
  cpu: 15,
  memory: 15,
  disk: 20,
  temperature: 10,
  junk: 20,
  startup: 0,
  contextMenu: 0,
});

/** 将字节数格式化为易读单位字符串。 */
function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < BYTES_PER_MIB) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < BYTES_PER_GIB) return `${(bytes / BYTES_PER_MIB).toFixed(1)} MB`;
  return `${(bytes / BYTES_PER_GIB).toFixed(2)} GB`;
}

/** 根据总分映射健康等级与顶部总评文案。 */
function resolveGradeAndHeadline(score: number): { readonly grade: HealthGrade; readonly headline: string } {
  if (score >= 90) {
    return { grade: 'excellent', headline: '本次已测项目未见明显压力' };
  }
  if (score >= 75) {
    return { grade: 'good', headline: '本次观测有少量项目值得了解' };
  }
  if (score >= 55) {
    return { grade: 'attention', headline: '部分指标偏高，请结合正在运行的任务判断' };
  }
  return { grade: 'warning', headline: '多个指标持续偏高，先查看证据再决定是否处理' };
}

/** 评估 CPU 占用维度（最高扣 15 分）。 */
function evaluateCpuItem(snapshot?: SystemSnapshot | null): HealthCheckItem {
  const maxDeduction = HEALTH_WEIGHTS.cpu;
  const cpu = snapshot?.cpu;
  if (!cpu) {
    return {
      category: 'cpu',
      title: 'CPU 性能负载',
      status: 'skipped',
      deduction: 0,
      maxDeduction,
      summary: 'CPU 监控未开启或暂无快照，已跳过',
    };
  }
  const usage = Math.max(0, Math.min(100, cpu.usagePercent));
  let deduction = 0;
  let status: HealthItemStatus = 'ok';
  if (usage >= 92) {
    deduction = maxDeduction;
    status = 'critical';
  } else if (usage >= 80) {
    deduction = 10;
    status = 'warning';
  } else if (usage >= 60) {
    deduction = 5;
    status = 'warning';
  }

  return {
    category: 'cpu',
    title: 'CPU 性能负载',
    status,
    deduction,
    maxDeduction,
    summary: `当前 CPU 占用 ${usage}%（${cpu.cores} 核）`,
    ...(deduction > 0
      ? {
          suggestion: {
            actionId: 'open-processes',
            label: '查看高占用进程',
            detail: '排查并结束非必要的后台高 CPU 进程以释放算力',
          },
        }
      : {}),
  };
}

/** 评估物理内存占用维度（最高扣 15 分）。 */
function evaluateMemoryItem(snapshot?: SystemSnapshot | null): HealthCheckItem {
  const maxDeduction = HEALTH_WEIGHTS.memory;
  const memory = snapshot?.memory;
  if (!memory) {
    return {
      category: 'memory',
      title: '内存使用健康度',
      status: 'skipped',
      deduction: 0,
      maxDeduction,
      summary: '内存监控未开启或暂无快照，已跳过',
    };
  }
  const usedPercent = Math.max(0, Math.min(100, memory.usedPercent));
  let deduction = 0;
  let status: HealthItemStatus = 'ok';
  if (usedPercent >= 90) {
    deduction = maxDeduction;
    status = 'critical';
  } else if (usedPercent >= 80) {
    deduction = 10;
    status = 'warning';
  } else if (usedPercent >= 65) {
    deduction = 5;
    status = 'warning';
  }

  return {
    category: 'memory',
    title: '内存使用健康度',
    status,
    deduction,
    maxDeduction,
    summary: `当前内存已用 ${usedPercent}%（${formatByteSize(memory.usedBytes)} / ${formatByteSize(memory.totalBytes)}）`,
    ...(deduction > 0
      ? {
          suggestion: {
            actionId: 'open-processes',
            label: '释放内存空间',
            detail: '关闭闲置浏览器标签或高内存占用程序，避免系统卡顿',
          },
        }
      : {}),
  };
}

/** 评估磁盘空间维度（最高扣 20 分）。 */
function evaluateDiskItem(snapshot?: SystemSnapshot | null): HealthCheckItem {
  const maxDeduction = HEALTH_WEIGHTS.disk;
  const disk = snapshot?.disk;
  if (!disk || disk.drives.length === 0) {
    return {
      category: 'disk',
      title: '磁盘剩余空间',
      status: 'skipped',
      deduction: 0,
      maxDeduction,
      summary: '磁盘监控未开启或暂无分区数据，已跳过',
    };
  }
  const peak = Math.max(0, Math.min(100, disk.maxUsedPercent));
  let deduction = 0;
  let status: HealthItemStatus = 'ok';
  if (peak >= 93) {
    deduction = maxDeduction;
    status = 'critical';
  } else if (peak >= 85) {
    deduction = 13;
    status = 'warning';
  } else if (peak >= 75) {
    deduction = 6;
    status = 'warning';
  }
  const mountLabel = disk.hottestMount ? `（${disk.hottestMount}）` : '';

  return {
    category: 'disk',
    title: '磁盘剩余空间',
    status,
    deduction,
    maxDeduction,
    summary: `最高分区已用 ${peak}%${mountLabel}，总剩余 ${formatByteSize(disk.freeBytes)}`,
    ...(deduction > 0
      ? {
          suggestion: {
            actionId: 'clean-junk',
            label: '清理磁盘释放空间',
            detail: '扫描大体积缓存与临时文件并安全移入回收站',
          },
        }
      : {}),
  };
}

/** 评估硬件温度维度（最高扣 10 分；传感器不可用时安全跳过不扣分）。 */
function evaluateTemperatureItem(snapshot?: SystemSnapshot | null): HealthCheckItem {
  const maxDeduction = HEALTH_WEIGHTS.temperature;
  const temperature = snapshot?.temperature;
  if (!temperature || !temperature.available || temperature.celsius === undefined) {
    return {
      category: 'temperature',
      title: '硬件温度状态',
      status: 'skipped',
      deduction: 0,
      maxDeduction,
      summary: temperature?.reason ?? '温度检测未开启或传感器不可用，已跳过',
    };
  }
  const celsius = temperature.celsius;
  let deduction = 0;
  let status: HealthItemStatus = 'ok';
  if (celsius >= 88) {
    deduction = maxDeduction;
    status = 'critical';
  } else if (celsius >= 78) {
    deduction = 7;
    status = 'warning';
  } else if (celsius >= 65) {
    deduction = 3;
    status = 'warning';
  }

  return {
    category: 'temperature',
    title: '硬件温度状态',
    status,
    deduction,
    maxDeduction,
    summary: `当前硬件温度 ${celsius}°C${temperature.source ? `（${temperature.source}）` : ''}`,
    ...(deduction > 0
      ? {
          suggestion: {
            actionId: 'check-cooling',
            label: '检查散热与高负载任务',
            detail: '留意设备通风与风扇散热，减少持续满载运行的后台任务',
          },
        }
      : {}),
  };
}

/** 评估系统垃圾冗余维度（最高扣 20 分）。 */
function evaluateJunkItem(junkBytes?: number): HealthCheckItem {
  const maxDeduction = HEALTH_WEIGHTS.junk;
  if (junkBytes === undefined || !Number.isFinite(junkBytes)) {
    return {
      category: 'junk',
      title: '系统垃圾与缓存',
      status: 'skipped',
      deduction: 0,
      maxDeduction,
      summary: '未执行垃圾扫描，已跳过',
    };
  }
  const bytes = Math.max(0, junkBytes);
  let deduction = 0;
  let status: HealthItemStatus = 'ok';
  if (bytes >= 5 * BYTES_PER_GIB) {
    deduction = maxDeduction;
    status = 'critical';
  } else if (bytes >= BYTES_PER_GIB) {
    deduction = 13;
    status = 'warning';
  } else if (bytes >= 200 * BYTES_PER_MIB) {
    deduction = 6;
    status = 'warning';
  }

  return {
    category: 'junk',
    title: '系统垃圾与缓存',
    status,
    deduction,
    maxDeduction,
    summary: bytes === 0 ? '暂无明显可清理的系统垃圾' : `检测到可清理垃圾约 ${formatByteSize(bytes)}`,
    ...(deduction > 0
      ? {
          suggestion: {
            actionId: 'clean-junk',
            label: '一键清理系统垃圾',
            detail: '将安全可删的临时文件与缓存移入回收站，释放宝贵磁盘空间',
          },
        }
      : {}),
  };
}

/** 条目数量只反映个性化设置，不是性能问题的证据。 */
function inventoryItem(category: 'startup' | 'contextMenu', count: number | undefined): HealthCheckItem {
  const title = category === 'startup' ? '登录启动项' : '第三方右键菜单';
  const known = typeof count === 'number' && Number.isFinite(count);
  return {
    category,
    title,
    status: known ? 'ok' : 'skipped',
    deduction: 0,
    maxDeduction: 0,
    summary: known
      ? '已观察 ' + Math.max(0, Math.floor(count)) + ' 项；数量不表示性能问题'
      : '尚未枚举，点按检查后可查看',
  };
}

/** 根据本次已知证据评估状态；无样本时不生成分数。 */
export function computeHealthReport(input: HealthCheckInput = {}): HealthReport {
  const items: readonly HealthCheckItem[] = [
    evaluateCpuItem(input.snapshot),
    evaluateMemoryItem(input.snapshot),
    evaluateDiskItem(input.snapshot),
    evaluateTemperatureItem(input.snapshot),
    evaluateJunkItem(input.junkBytes),
    inventoryItem('startup', input.startupCount),
    inventoryItem('contextMenu', input.contextMenuCount),
  ];

  const totalDeduction = items.reduce((sum, item) => sum + item.deduction, 0);
  const weight = items.reduce((sum, item) => sum + (item.status === 'skipped' ? 0 : item.maxDeduction), 0);
  const score = weight ? Math.max(0, Math.round(100 * (1 - totalDeduction / weight))) : 0;
  const checkedCount = items.filter((item) => item.status !== 'skipped').length;
  const hasEvidence = items.some((item) => item.maxDeduction > 0 && item.status !== 'skipped');
  const { grade, headline } = hasEvidence
    ? resolveGradeAndHeadline(score)
    : { grade: 'unknown' as const, headline: '尚无性能样本，不能判断电脑状态' };
  const issueCount = items.filter((item) => item.status === 'warning' || item.status === 'critical').length;
  const checkedAtMs =
    input.checkedAtMs !== undefined && Number.isFinite(input.checkedAtMs)
      ? input.checkedAtMs
      : (input.snapshot?.timestampMs ?? 0);

  return {
    score: hasEvidence ? score : null,
    checkedCount,
    grade,
    headline,
    issueCount,
    items,
    checkedAtMs,
  };
}
