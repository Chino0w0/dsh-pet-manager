/**
 * 分步式 AI 磁盘清理审查 Agent（纯只读 ReAct 编排，零外部框架依赖）：
 *
 * 将全量扫描结果先聚合成紧凑热点目录桶，再由 DeepSeek（或任意 OpenAI 兼容 / Anthropic / DSH 宿主模型）
 * 按「热点分诊 → 并行只读下钻子任务（inspect_bucket / list_duplicates / search_files）→ 输出目录桶与重点单文件分级方案」
 * 分步理解并审查磁盘垃圾；所有输出均经服务端扫描白名单、路径红线与时间过滤双重兜底。
 * @module dsh-pet/src/manager/cleaner/agent-cleanup
 */
import path from 'node:path';
import { z } from 'zod';
import { DEFAULT_CLEANUP_SKILL_PROMPT, extractJsonFromModelOutput } from './ai-cleanup.ts';
import {
  buildCleanupHotspots,
  filterBucketItemsByAge,
  inspectCleanupBucket,
  listCleanupDuplicates,
} from './hotspots.ts';
import type {
  AiCleanupPlan,
  CleanupAdviceItem,
  CleanupAgeFilter,
  CleanupAgentStep,
  CleanupAgentToolTrace,
  CleanupBucketAdvice,
  CleanupHotspotIndex,
  JunkItem,
  JunkScanReport,
  ModelCaller,
  PathProtectionChecker,
} from './types.ts';

/** 分步审查默认最大模型轮次（含首轮分诊与末轮定案）。 */
export const DEFAULT_CLEANUP_AGENT_MAX_STEPS = 5;

/** 单轮最多并行执行的只读下钻子任务数。 */
const MAX_TASKS_PER_TURN = 4;

/** 运行分步式 AI 清理审查 Agent 的输入参数。 */
export interface RunStagedCleanupAgentOptions {
  readonly report: JunkScanReport;
  /** 可选已预计算的热点索引；缺省时自动按 report 构建。 */
  readonly hotspots?: CleanupHotspotIndex;
  /** 外部注入的 pc-cleanup Skill 正文；缺省使用内置兜底提示词。 */
  readonly skillPrompt?: string;
  /** 统一模型调用器（DeepSeek API / 自定义 OpenAI 兼容 / Anthropic / DSH 宿主模型）。 */
  readonly callModel: ModelCaller;
  /** 用户附加偏好与限制说明（如“保留最近 7 天日志与开发缓存”）。 */
  readonly userInstruction?: string;
  /** 系统红线路径检查回调。 */
  readonly isProtectedPath?: PathProtectionChecker;
  /** 最大模型调用轮次（2..8，缺省 5）。 */
  readonly maxSteps?: number;
  /** 取消信号。 */
  readonly signal?: AbortSignal;
  /** 每完成一个阶段或审查轮次时实时回调（供异步任务状态与桌宠气泡联动）。 */
  readonly onStep?: (step: CleanupAgentStep) => void;
  /** 参考时间戳（毫秒），默认取 report.scannedAt。 */
  readonly nowMs?: number;
}

const ageFilterSchema = z.enum(['all', 'older-than-24h', 'older-than-7d', 'older-than-30d']);

const rawBucketAdviceSchema = z.object({
  bucketId: z.string().trim().min(1),
  risk: z.enum(['safe', 'caution', 'do-not-delete']),
  recommended: z.boolean(),
  ageFilter: ageFilterSchema.optional(),
  reason: z.string().trim().min(1),
});

const rawItemAdviceSchema = z.object({
  path: z.string().trim().min(1),
  risk: z.enum(['safe', 'caution', 'do-not-delete']),
  recommended: z.boolean(),
  reason: z.string().trim().min(1),
});

const rawToolTaskSchema = z.object({
  tool: z.enum(['inspect_bucket', 'list_duplicates', 'search_files']),
  args: z.record(z.string(), z.unknown()).default({}),
});

const rawInvestigateTurnSchema = z.object({
  action: z.literal('investigate'),
  thought: z.string().default(''),
  tasks: z.array(rawToolTaskSchema).min(1).max(8),
});

const rawFinalizeTurnSchema = z.object({
  action: z.literal('finalize').optional(),
  thought: z.string().optional(),
  summary: z.string().default(''),
  buckets: z.array(rawBucketAdviceSchema).default([]),
  items: z.array(rawItemAdviceSchema).default([]),
  warnings: z.array(z.string()).optional(),
});

/** 附加在 pc-cleanup Skill 之后的分步执行协议约束，确保 DeepSeek 严格输出结构化 JSON。 */
const STAGED_PROTOCOL_APPENDIX = [
  '',
  '---',
  '## 分步审查执行协议（必须严格遵守，仅输出单个合法 JSON 对象）',
  '你正在以「分步审查 Agent」模式运行，绝不能一次要求返回几千个零碎临时文件，而应基于热点目录桶（`buckets`）分步下钻审查并输出目录桶级 + 重点单文件级清理方案。',
  '',
  '### 可用只读工具（仅在 `action: "investigate"` 时调用，单轮最多 4 个并行子任务）',
  '1. `inspect_bucket`: 下钻查看某个目录桶或子目录的文件明细与扩展名分布。参数：`{"bucketId":"b1","sortBy":"size|newest|oldest","ext":".exe","minBytes":1048576,"limit":20,"offset":0}`。',
  '2. `list_duplicates`: 分页查看重复文件组明细（确定保留哪份原件、标记哪份副本）。参数：`{"limit":10,"offset":0,"minWastedBytes":0}`。',
  '不允许扫描外检索；文件编号仅在本次扫描内有效。',
  '',
  '### 两种合法 JSON 响应格式（每次只返回其一，禁止在 JSON 外夹杂多余代码）',
  '格式 A（需要下钻调查大体积或可疑目录桶时）：',
  '```json',
  '{"action":"investigate","thought":"简述为什么先审查这些热点目录","tasks":[{"tool":"inspect_bucket","args":{"bucketId":"b1","sortBy":"size","limit":20}}]}',
  '```',
  '格式 B（证据充分，输出最终分级清理方案）：',
  '```json',
  '{"action":"finalize","thought":"简述判断依据","summary":"面向用户的中文总结与重点发现","buckets":[{"bucketId":"b1","risk":"safe|caution|do-not-delete","recommended":true,"ageFilter":"all|older-than-24h|older-than-7d|older-than-30d","reason":"中文理由"}],"items":[{"path":"仅填重点大文件/重复副本/需单列审查的匿名文件编号 f1、f2 等","risk":"safe|caution|do-not-delete","recommended":false,"reason":"中文理由"}],"warnings":["可选提醒"]}',
  '```',
  '关键约束：',
  '- `buckets` 中的 `bucketId` 必须原样出自总览 `overview.buckets`；对 `%TEMP%` 等含 24h 内活跃文件的目录桶，优先设置 `ageFilter: "older-than-24h"` 保护正在运行程序的临时锁文件。',
  '- `items` 用于单列重点大文件、重复文件原件/副本、或需要单独提醒用户的高风险单文件，严禁编造不在扫描结果中的 `path`。',
  '- 凡 `risk === "do-not-delete"`，必须设 `recommended: false`；`caution` 默认建议 `recommended: false` 交由用户确认。',
].join('\n');

/** 规范化路径比较键；Windows 下大小写无关。 */
function pathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 将字节数格式化为紧凑中文可读文本（仅用于步骤轨迹提示）。 */
function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${idx === 0 ? Math.round(val) : val.toFixed(val >= 100 ? 0 : 1)} ${units[idx]}`;
}

/** 安全读取字符串参数。 */
function readStringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 安全读取非负数值参数。 */
function readNumberArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

/** 执行单个只读下钻子任务并返回紧凑结果与轨迹摘要。 */
async function executeReadOnlyTask(
  task: z.infer<typeof rawToolTaskSchema>,
  context: {
    readonly summarize: (item: { path: string; sizeBytes: number; modifiedAt: string }) => unknown;
    readonly report: JunkScanReport;
    readonly hotspots: CleanupHotspotIndex;
  },
): Promise<{ readonly trace: CleanupAgentToolTrace; readonly output: unknown }> {
  const args = task.args ?? {};
  try {
    if (task.tool === 'inspect_bucket') {
      const bucketId = readStringArg(args, 'bucketId');
      const dirPrefix = readStringArg(args, 'dirPrefix');
      const ext = readStringArg(args, 'ext');
      const minBytes = readNumberArg(args, 'minBytes');
      const rawSort = readStringArg(args, 'sortBy');
      const sortBy = rawSort === 'newest' || rawSort === 'oldest' ? rawSort : 'size';
      const limit = Math.min(30, Math.max(1, Math.trunc(readNumberArg(args, 'limit') ?? 20)));
      const offset = Math.trunc(readNumberArg(args, 'offset') ?? 0);
      const inspected = inspectCleanupBucket(context.hotspots, {
        bucketId,
        dirPrefix,
        ext,
        minBytes,
        sortBy,
        limit,
        offset,
      });
      const targetLabel = inspected.bucket
        ? `${inspected.bucket.bucketId}（${inspected.bucket.label}）`
        : bucketId || dirPrefix || '全部目录';
      return {
        trace: {
          tool: 'inspect_bucket',
          summary: `下钻审查 ${targetLabel}：命中 ${inspected.totalMatched} 项（${formatCompactBytes(inspected.totalMatchedBytes)}），抽样返回 ${inspected.returnedCount} 项`,
          resultCount: inspected.returnedCount,
        },
        output: {
          totalMatched: inspected.totalMatched,
          totalMatchedBytes: inspected.totalMatchedBytes,
          items: inspected.items.map(context.summarize),
        },
      };
    }

    if (task.tool === 'list_duplicates') {
      const limit = Math.min(15, Math.max(1, Math.trunc(readNumberArg(args, 'limit') ?? 10)));
      const offset = Math.trunc(readNumberArg(args, 'offset') ?? 0);
      const minWastedBytes = readNumberArg(args, 'minWastedBytes');
      const listed = listCleanupDuplicates(context.report, { limit, offset, minWastedBytes });
      return {
        trace: {
          tool: 'list_duplicates',
          summary: `检查重复文件组：共 ${listed.totalGroups} 组（可省 ${formatCompactBytes(listed.totalWastedBytes)}），本次审阅 ${listed.returnedCount} 组`,
          resultCount: listed.returnedCount,
        },
        output: {
          totalGroups: listed.totalGroups,
          groups: listed.groups.map((group) => ({
            sizeBytes: group.sizeBytes,
            files: group.files.map(context.summarize),
          })),
        },
      };
    }

    return {
      trace: { tool: 'search_files', summary: '本次授权仅限固定扫描快照', resultCount: 0 },
      output: { available: false },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      trace: {
        tool: task.tool,
        summary: `只读子任务执行跳过：${message}`,
        resultCount: 0,
      },
      output: { error: '查询失败' },
    };
  }
}

/** 校验并落定模型输出的最终方案（服务端白名单 + 保护红线 + 年龄过滤 + 去重空间估算）。 */
function finalizeValidatedPlan(params: {
  readonly raw: z.infer<typeof rawFinalizeTurnSchema>;
  readonly report: JunkScanReport;
  readonly hotspots: CleanupHotspotIndex;
  readonly steps: readonly CleanupAgentStep[];
  readonly referenceMs: number;
  readonly isProtectedPath?: PathProtectionChecker;
}): AiCleanupPlan {
  const scannedByKey = new Map<string, JunkItem>();
  for (const item of params.report.items) {
    const key = pathKey(item.path);
    if (!scannedByKey.has(key)) scannedByKey.set(key, item);
  }

  const warnings: string[] = [...(params.raw.warnings ?? [])];
  let droppedHallucinatedCount = 0;
  let protectedOverrideCount = 0;

  // 1. 校验目录桶级建议
  const seenBuckets = new Set<string>();
  const validatedBuckets: CleanupBucketAdvice[] = [];
  const recommendedPathKeys = new Set<string>();
  let estimatedReclaimBytes = 0;

  // 模型可能对同一编号给出相互矛盾的建议，最严格的一条先落定。
  const severity = { 'do-not-delete': 2, caution: 1, safe: 0 };
  for (const rawBucket of [...params.raw.buckets].sort((a, b) => severity[b.risk] - severity[a.risk])) {
    const summary = params.hotspots.bucketById.get(rawBucket.bucketId);
    const allItems = params.hotspots.bucketItems.get(rawBucket.bucketId);
    if (!summary || !allItems) {
      droppedHallucinatedCount += 1;
      continue;
    }
    if (seenBuckets.has(summary.bucketId)) continue;
    seenBuckets.add(summary.bucketId);

    const ageFilter: CleanupAgeFilter = rawBucket.ageFilter ?? 'all';
    const dirProtected = Boolean(params.isProtectedPath?.(summary.dirPath));
    const ageMatched = filterBucketItemsByAge(allItems, ageFilter, params.referenceMs);

    const safeItems: JunkItem[] = [];
    let excludedProtectedInBucket = 0;
    for (const item of ageMatched) {
      if (params.isProtectedPath?.(item.path)) {
        excludedProtectedInBucket += 1;
      } else {
        safeItems.push(item);
      }
    }

    if (dirProtected || (ageMatched.length > 0 && safeItems.length === 0)) {
      protectedOverrideCount += 1;
      validatedBuckets.push({
        bucketId: summary.bucketId,
        dirPath: summary.dirPath,
        label: summary.label,
        category: summary.category,
        source: summary.source,
        risk: 'do-not-delete',
        recommended: false,
        ageFilter,
        matchedItemCount: 0,
        matchedBytes: 0,
        totalItemCount: summary.itemCount,
        totalBytes: summary.totalBytes,
        reason: `系统红线保护目录，严禁删除（原建议：${rawBucket.reason}）`,
        samplePaths: summary.sampleItems.slice(0, 3).map((s) => s.path),
      });
      continue;
    }

    if (excludedProtectedInBucket > 0) {
      protectedOverrideCount += excludedProtectedInBucket;
    }

    const matchedBytes = safeItems.reduce((sum, item) => sum + item.sizeBytes, 0);
    const recommended = rawBucket.risk === 'do-not-delete' || safeItems.length === 0 ? false : rawBucket.recommended;
    if (recommended) {
      for (const item of safeItems) {
        const key = pathKey(item.path);
        if (!recommendedPathKeys.has(key)) {
          recommendedPathKeys.add(key);
          estimatedReclaimBytes += item.sizeBytes;
        }
      }
    }

    validatedBuckets.push({
      bucketId: summary.bucketId,
      dirPath: summary.dirPath,
      label: summary.label,
      category: summary.category,
      source: summary.source,
      risk: rawBucket.risk,
      recommended,
      ageFilter,
      matchedItemCount: safeItems.length,
      matchedBytes,
      totalItemCount: summary.itemCount,
      totalBytes: summary.totalBytes,
      reason: rawBucket.reason,
      samplePaths: safeItems.slice(0, 3).map((s) => s.path),
    });
  }

  // 2. 校验重点单文件建议
  const seenItemKeys = new Set<string>();
  const validatedItems: CleanupAdviceItem[] = [];
  for (const rawItem of [...params.raw.items].sort((a, b) => severity[b.risk] - severity[a.risk])) {
    const key = pathKey(rawItem.path);
    const scanned = scannedByKey.get(key);
    if (!scanned) {
      droppedHallucinatedCount += 1;
      continue;
    }
    if (seenItemKeys.has(key)) continue;
    seenItemKeys.add(key);

    if (params.isProtectedPath?.(scanned.path)) {
      protectedOverrideCount += 1;
      validatedItems.push({
        path: scanned.path,
        risk: 'do-not-delete',
        recommended: false,
        reason: `系统红线保护路径，严禁删除（原建议：${rawItem.reason}）`,
        category: scanned.category,
        sizeBytes: scanned.sizeBytes,
      });
      continue;
    }

    const recommended = rawItem.risk === 'do-not-delete' ? false : rawItem.recommended;
    if (recommended && !recommendedPathKeys.has(key)) {
      recommendedPathKeys.add(key);
      estimatedReclaimBytes += scanned.sizeBytes;
    }

    validatedItems.push({
      path: scanned.path,
      risk: rawItem.risk,
      recommended,
      reason: rawItem.reason,
      category: scanned.category,
      sizeBytes: scanned.sizeBytes,
    });
  }

  if (droppedHallucinatedCount > 0) {
    warnings.push(`已自动过滤 ${droppedHallucinatedCount} 条不在本次扫描结果中的模型幻觉路径或未知目录桶`);
  }
  if (protectedOverrideCount > 0) {
    warnings.push(`已有 ${protectedOverrideCount} 条路径或目录命中系统保护红线，已强制标为 do-not-delete`);
  }

  const defaultSummary =
    validatedBuckets.length > 0
      ? `已完成分步审查：评估 ${validatedBuckets.length} 个热点目录桶与 ${validatedItems.length} 个重点文件（覆盖总扫描 ${params.report.items.length} 项）。`
      : `已完成审查：生成 ${validatedItems.length} 条清理建议。`;

  return {
    summary: params.raw.summary.trim() || defaultSummary,
    items: validatedItems,
    buckets: validatedBuckets,
    steps: params.steps,
    mode: 'staged-agent',
    totalScannedItems: params.report.items.length,
    estimatedReclaimBytes,
    droppedHallucinatedCount,
    protectedOverrideCount,
    warnings,
  };
}

/** 构造发往模型的分步上下文提示词。 */
function buildTurnUserPrompt(params: {
  readonly overview: unknown;
  readonly hotspots: CleanupHotspotIndex;
  readonly userInstruction?: string;
  readonly turnIndex: number;
  readonly maxSteps: number;
  readonly transcript: readonly {
    readonly turn: number;
    readonly thought: string;
    readonly results: readonly {
      readonly tool: string;
      readonly args: Record<string, unknown>;
      readonly output: unknown;
    }[];
  }[];
  readonly repairHint?: string;
}): string {
  const sections: string[] = [
    `当前进度：第 ${params.turnIndex} / ${params.maxSteps} 轮审查。`,
    `本次只读扫描热点目录聚类总览（JSON，完整覆盖 ${params.hotspots.overview.totalItems} 个文件）：\n${JSON.stringify(params.overview, null, 2)}`,
  ];

  if (params.userInstruction?.trim()) {
    sections.push(`用户附加偏好与限制：${params.userInstruction.trim()}`);
  }

  if (params.transcript.length > 0) {
    sections.push(`已完成的前序下钻审查结果：\n${JSON.stringify(params.transcript, null, 2)}`);
  }

  if (params.repairHint) {
    sections.push(`上一轮输出格式有误（${params.repairHint}），请严格按协议修正并仅返回一个合法 JSON 对象。`);
  }

  if (params.turnIndex >= params.maxSteps) {
    sections.push(
      '注意：这是最后一轮，禁止再调用工具（不得返回 action:"investigate"）。请立刻基于总览与已下钻证据输出 action:"finalize" 的最终清理方案 JSON。',
    );
  } else if (params.turnIndex === 1) {
    sections.push(
      '请先分析热点目录桶：如果存在大体积、混合型、含安装包/数据库或重复文件的目录桶需要核实内容，返回 action:"investigate" 并下发 1~4 个并行只读子任务；若所有目录桶都明确清晰，可直接返回 action:"finalize"。',
    );
  } else {
    sections.push(
      '请根据已获得的下钻证据决定：是否仍需补充下钻其他关键目录桶（action:"investigate"），或已足够生成最终目录桶与重点单文件分级清理方案（action:"finalize"）。',
    );
  }

  return sections.join('\n\n');
}

/**
 * 运行多步分诊 + 下钻审查的 AI 磁盘清理 Agent。
 *
 * @param options - 扫描报告、pc-cleanup Skill 正文、模型调用器、红线保护与可选进度回调。
 * @returns 含目录桶建议、重点单文件建议与完整审查步骤轨迹的 {@link AiCleanupPlan}。
 */
export async function runStagedCleanupAgent(options: RunStagedCleanupAgentOptions): Promise<AiCleanupPlan> {
  const referenceMs = options.nowMs ?? (Date.parse(options.report.scannedAt) || Date.now());
  const hotspots = options.hotspots ?? buildCleanupHotspots(options.report, { nowMs: referenceMs });
  const maxSteps = Math.max(2, Math.min(8, Math.trunc(options.maxSteps ?? DEFAULT_CLEANUP_AGENT_MAX_STEPS)));

  const names = new Map(options.report.items.map((item, index) => [item.path, 'f' + (index + 1)]));
  const files = new Map([...names].map(([file, id]) => [id, file]));
  const summarize = (item: { path: string; sizeBytes: number; modifiedAt: string }) => ({
    path: names.get(item.path),
    sizeBytes: item.sizeBytes,
    ageDays: Math.max(0, Math.floor((referenceMs - Date.parse(item.modifiedAt)) / 86_400_000)),
  });
  const overview = {
    buckets: hotspots.overview.buckets.map((bucket) => ({
      bucketId: bucket.bucketId,
      category: bucket.category,
      itemCount: bucket.itemCount,
      totalBytes: bucket.totalBytes,
      ageBreakdown: bucket.ageBreakdown,
      items: bucket.sampleItems.map(summarize),
    })),
    topLargeFiles: hotspots.overview.topLargeFiles.map(summarize),
  };
  const baseSkill = options.skillPrompt?.trim() ? options.skillPrompt.trim() : DEFAULT_CLEANUP_SKILL_PROMPT;
  const systemPrompt = `${baseSkill}\n${STAGED_PROTOCOL_APPENDIX}`;

  const steps: CleanupAgentStep[] = [];
  const pushStep = (step: Omit<CleanupAgentStep, 'stepIndex' | 'timestampMs'>): void => {
    const full: CleanupAgentStep = {
      stepIndex: steps.length + 1,
      ...step,
      timestampMs: Date.now(),
    };
    steps.push(full);
    options.onStep?.(full);
  };

  pushStep({
    phase: 'cluster',
    title: '热点目录聚类完成',
    thought: `已将 ${options.report.items.length} 个扫描条目聚合成 ${hotspots.overview.bucketCount} 个热点目录桶（共 ${formatCompactBytes(options.report.totalBytes)}），开始分步交由 AI 审查。`,
    toolCalls: [],
  });

  // 扫描结果为空时无需耗费模型调用，直接返回空方案
  if (options.report.items.length === 0) {
    pushStep({
      phase: 'done',
      title: '无需清理',
      thought: '本次只读扫描未发现可清理条目。',
      toolCalls: [],
    });
    return {
      summary: '本次扫描未发现垃圾或待审查条目，磁盘很干净。',
      items: [],
      buckets: [],
      steps,
      mode: 'staged-agent',
      totalScannedItems: 0,
      estimatedReclaimBytes: 0,
      droppedHallucinatedCount: 0,
      protectedOverrideCount: 0,
      warnings: [],
    };
  }

  const transcript: {
    readonly turn: number;
    readonly thought: string;
    readonly results: readonly {
      readonly tool: string;
      readonly args: Record<string, unknown>;
      readonly output: unknown;
    }[];
  }[] = [];

  let repairHint: string | undefined;

  for (let turn = 1; turn <= maxSteps; turn += 1) {
    if (options.signal?.aborted) {
      pushStep({ phase: 'error', title: '审查已取消', thought: '收到取消信号，已停止后续 AI 审查。', toolCalls: [] });
      throw new Error('AI 分步审查已取消');
    }

    const userPrompt = buildTurnUserPrompt({
      overview,
      hotspots,
      userInstruction: options.userInstruction,
      turnIndex: turn,
      maxSteps,
      transcript,
      repairHint,
    });
    repairHint = undefined;

    const rawText = await options.callModel(systemPrompt, userPrompt);

    let parsedJson: unknown;
    try {
      parsedJson = extractJsonFromModelOutput(rawText);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (turn < maxSteps) {
        repairHint = msg;
        continue;
      }
      pushStep({ phase: 'error', title: '输出解析失败', thought: msg, toolCalls: [] });
      throw error;
    }

    // 1. 检查是否为 investigate 下钻轮次
    const investigateCheck = rawInvestigateTurnSchema.safeParse(parsedJson);
    if (investigateCheck.success) {
      if (turn >= maxSteps) {
        // 最后一轮仍尝试调用工具，无法继续循环
        const msg = 'AI 在最后一轮仍未输出最终清理方案（action: "finalize"）';
        pushStep({ phase: 'error', title: '未能在限定轮次内收敛', thought: msg, toolCalls: [] });
        throw new Error(msg);
      }

      const boundedTasks = investigateCheck.data.tasks.slice(0, MAX_TASKS_PER_TURN);
      const taskResults = await Promise.all(
        boundedTasks.map(async (task) => {
          const res = await executeReadOnlyTask(task, {
            summarize,
            report: options.report,
            hotspots,
          });
          return {
            trace: res.trace,
            record: { tool: task.tool, args: task.args, output: res.output },
          };
        }),
      );

      const thought = investigateCheck.data.thought.trim() || `第 ${turn} 轮下钻审查 ${boundedTasks.length} 个热点任务`;
      pushStep({
        phase: 'investigate',
        title: `第 ${turn} 轮重点目录审查`,
        thought,
        toolCalls: taskResults.map((r) => r.trace),
      });

      transcript.push({
        turn,
        thought,
        results: taskResults.map((r) => r.record),
      });
      continue;
    }

    // 2. 检查是否为 finalize 终局方案（兼容省略 action 但含 items 或 buckets 的模型输出）
    const hasFinalizeShape =
      typeof parsedJson === 'object' &&
      parsedJson !== null &&
      !Array.isArray(parsedJson) &&
      ('action' in parsedJson || 'buckets' in parsedJson || 'items' in parsedJson);

    const finalizeCheck = hasFinalizeShape ? rawFinalizeTurnSchema.safeParse(parsedJson) : null;
    if (finalizeCheck?.success) {
      pushStep({
        phase: 'done',
        title: '分级清理方案已生成',
        thought:
          finalizeCheck.data.thought?.trim() ||
          finalizeCheck.data.summary.trim() ||
          '已完成热点目录与重点文件的风险分级。',
        toolCalls: [],
      });

      return finalizeValidatedPlan({
        raw: {
          ...finalizeCheck.data,
          items: finalizeCheck.data.items.map((item) => ({ ...item, path: files.get(item.path) ?? '' })),
        },
        report: options.report,
        hotspots,
        steps,
        referenceMs,
        isProtectedPath: options.isProtectedPath,
      });
    }

    const issueSummary =
      finalizeCheck && !finalizeCheck.success
        ? finalizeCheck.error.issues.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`).join('; ')
        : '缺少 action、buckets 或 items 字段';

    if (turn < maxSteps) {
      repairHint = `JSON 结构校验未通过（${issueSummary}）`;
      continue;
    }
    const errMsg = `AI 清理方案格式校验失败：${issueSummary}`;
    pushStep({ phase: 'error', title: '方案格式校验失败', thought: errMsg, toolCalls: [] });
    throw new Error(errMsg);
  }

  throw new Error('AI 分步审查未能生成有效清理方案');
}
