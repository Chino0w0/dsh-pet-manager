/**
 * 磁盘垃圾扫描、AI 清理方案与安全执行模块的共享类型定义。
 * @module dsh-pet/src/manager/cleaner/types
 */

import type { FileIdentity } from '../discovery/metadata.ts';

/** 支持的垃圾扫描分类列表。 */
export const JUNK_CATEGORIES = ['temp', 'browser-cache', 'dev-cache', 'logs', 'large-files', 'duplicates'] as const;

/** 垃圾扫描分类标识。 */
export type JunkCategory = (typeof JUNK_CATEGORIES)[number];

/** AI 清理建议的风险等级。 */
export type CleanupRisk = 'safe' | 'caution' | 'do-not-delete';

/** 目录桶级清理建议可附加的时间过滤策略（避免误删最近刚创建的活跃临时文件）。 */
export type CleanupAgeFilter = 'all' | 'older-than-24h' | 'older-than-7d' | 'older-than-30d';

/** 目录桶内文件按修改年龄分段统计。 */
export interface CleanupBucketAgeBreakdown {
  readonly older30dCount: number;
  readonly older30dBytes: number;
  readonly days7to30Count: number;
  readonly days7to30Bytes: number;
  readonly days1to7Count: number;
  readonly days1to7Bytes: number;
  readonly within24hCount: number;
  readonly within24hBytes: number;
}

/** 目录桶或热点总览中的轻量文件样本。 */
export interface CleanupBucketSample {
  readonly path: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly modifiedAt: string;
  readonly category: JunkCategory;
  readonly source: string;
  readonly duplicateGroupId?: string;
}

/** 聚类后的单个热点目录桶摘要（体积紧凑，适合直接交给模型与前端分组展示）。 */
export interface CleanupBucketSummary {
  readonly bucketId: string;
  readonly dirPath: string;
  readonly label: string;
  readonly category: JunkCategory;
  readonly source: string;
  readonly itemCount: number;
  readonly totalBytes: number;
  readonly ageBreakdown: CleanupBucketAgeBreakdown;
  readonly topExtensions: readonly { readonly ext: string; readonly count: number; readonly bytes: number }[];
  readonly sampleItems: readonly CleanupBucketSample[];
  readonly focusHints: readonly string[];
}

/** 全盘只读扫描后的紧凑热点总览（无论扫描 5 千还是 5 万项，JSON 体积均维持在数 KB 内）。 */
export interface CleanupHotspotOverview {
  readonly scannedAt: string;
  readonly totalItems: number;
  readonly totalBytes: number;
  readonly bucketCount: number;
  readonly categories: readonly JunkCategorySummary[];
  readonly buckets: readonly CleanupBucketSummary[];
  readonly topLargeFiles: readonly CleanupBucketSample[];
  readonly duplicateSummary: {
    readonly groupCount: number;
    readonly totalWastedBytes: number;
    readonly topGroups: readonly {
      readonly hash: string;
      readonly sizeBytes: number;
      readonly wastedBytes: number;
      readonly count: number;
      readonly samplePaths: readonly string[];
    }[];
  };
  readonly detectedFocusAreas: readonly string[];
}

/** 服务端内存驻留的热点目录索引（维护 bucketId → 全量真实扫描条目映射）。 */
export interface CleanupHotspotIndex {
  readonly overview: CleanupHotspotOverview;
  readonly bucketItems: ReadonlyMap<string, readonly JunkItem[]>;
  readonly bucketById: ReadonlyMap<string, CleanupBucketSummary>;
}

/** AI 针对单个热点目录桶的分级清理建议。 */
export interface CleanupBucketAdvice {
  readonly bucketId: string;
  readonly dirPath: string;
  readonly label: string;
  readonly category: JunkCategory;
  readonly source: string;
  readonly risk: CleanupRisk;
  /** 是否建议勾选清理；当 risk 为 do-not-delete 或无匹配项时恒为 false。 */
  readonly recommended: boolean;
  readonly ageFilter: CleanupAgeFilter;
  /** 按 ageFilter 过滤且剔除红线路径后的可清理条目数。 */
  readonly matchedItemCount: number;
  /** 按 ageFilter 过滤且剔除红线路径后的可释放字节数。 */
  readonly matchedBytes: number;
  readonly totalItemCount: number;
  readonly totalBytes: number;
  readonly reason: string;
  readonly samplePaths: readonly string[];
}

/** 分步清理 Agent 单次只读工具调用的摘要轨迹。 */
export interface CleanupAgentToolTrace {
  readonly tool: 'inspect_bucket' | 'list_duplicates' | 'search_files';
  readonly summary: string;
  readonly resultCount: number;
}

/** 分步清理 Agent 的阶段标识。 */
export type CleanupAgentStepPhase = 'cluster' | 'investigate' | 'finalize' | 'done' | 'error';

/** 分步清理 Agent 的单个执行步骤记录（供前端实时展示审查进度）。 */
export interface CleanupAgentStep {
  readonly stepIndex: number;
  readonly phase: CleanupAgentStepPhase;
  readonly title: string;
  readonly thought: string;
  readonly toolCalls: readonly CleanupAgentToolTrace[];
  readonly timestampMs: number;
}

/** 异步分步 AI 清理审查任务状态。 */
export type CleanupAgentJobStatus = 'running' | 'completed' | 'failed';

/** 异步分步 AI 清理审查任务快照。 */
export interface CleanupAgentJobState {
  readonly jobId: string;
  readonly status: CleanupAgentJobStatus;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly finishedAtMs?: number;
  readonly steps: readonly CleanupAgentStep[];
  readonly plan?: AiCleanupPlan;
  readonly error?: string;
}

/** 判断路径是否命中系统保护红线的回调；返回 true 表示严禁删除。 */
export type PathProtectionChecker = (targetPath: string) => boolean;

/** 移入回收站执行器的结构化返回。 */
export interface RecycleMoveResult {
  readonly ok: boolean;
  readonly message?: string;
}

/** 将单个文件或目录移入回收站的注入回调。 */
export type MoveToRecycleBinFn = (targetPath: string) => Promise<RecycleMoveResult | void>;

/** 注入的模型调用函数：接收系统提示词与用户输入，返回模型原始文本。 */
export type ModelCaller = (systemPrompt: string, userPrompt: string) => Promise<string>;

/** 单个可清理或待审查的文件条目。 */
export interface JunkItem {
  /** 本机扫描时采集；缺失时只能审阅。 */
  readonly identity?: FileIdentity;
  /** 可信发现器提供的扫描根；客户端提交的报告没有执行权。 */
  readonly scanRoot?: string;
  readonly path: string;
  readonly category: JunkCategory;
  /** 文件或条目占用字节数。 */
  readonly sizeBytes: number;
  /** 最近修改时间（ISO 8601 字符串）。 */
  readonly modifiedAt: string;
  /** 扫描来源标识（如 windows-temp、chrome-cache、npm-cache）。 */
  readonly source: string;
  /** 仅重复文件条目使用：同组全量 SHA-256 摘要。 */
  readonly duplicateGroupId?: string;
  /** 条目是否为目录；文件扫描结果缺省为 false。 */
  readonly isDirectory?: boolean;
}

/** 一组内容完全一致的重复文件。 */
export interface DuplicateGroup {
  /** 全量内容 SHA-256 十六进制摘要。 */
  readonly hash: string;
  /** 单份文件占用字节数。 */
  readonly sizeBytes: number;
  /** 仅保留一份时可释放的冗余字节数。 */
  readonly wastedBytes: number;
  /** 同组文件列表，按修改时间升序排列。 */
  readonly files: readonly JunkItem[];
}

/** 单个垃圾分类的汇总统计。 */
export interface JunkCategorySummary {
  readonly category: JunkCategory;
  readonly itemCount: number;
  readonly totalBytes: number;
}

/** 一次完整只读垃圾扫描的汇总报告。 */
export interface JunkScanReport {
  /** 扫描完成时间（ISO 8601 字符串）。 */
  readonly scannedAt: string;
  /** 本次扫描耗时（ms）。 */
  readonly durationMs: number;
  /** 全部扫描命中的条目（重复文件会列出同组全部副本供审阅）。 */
  readonly items: readonly JunkItem[];
  /** 按分类聚合的条目数与体积统计。 */
  readonly categories: readonly JunkCategorySummary[];
  /** 重复文件分组列表；未启用重复扫描时为空数组。 */
  readonly duplicateGroups: readonly DuplicateGroup[];
  /** 所有扫描条目的字节数之和。 */
  readonly totalBytes: number;
  /** 扫描期间遇到的非致命跳过提示（如无权访问目录）。 */
  readonly warnings: readonly string[];
}

/** AI 针对单个扫描条目的清理建议。 */
export interface CleanupAdviceItem {
  readonly path: string;
  readonly risk: CleanupRisk;
  /** 是否建议勾选清理；当 risk 为 do-not-delete 时恒为 false。 */
  readonly recommended: boolean;
  readonly reason: string;
  /** 从扫描报告回填的分类。 */
  readonly category?: JunkCategory;
  /** 从扫描报告回填的占用字节数。 */
  readonly sizeBytes?: number;
}

/** 经过路径白名单与红线保护过滤后的 AI 清理方案。 */
export interface AiCleanupPlan {
  /** 面向用户的总体建议摘要。 */
  readonly summary: string;
  /** 逐项重点清理建议（只包含本次扫描报告中真实存在的路径）。 */
  readonly items: readonly CleanupAdviceItem[];
  /** 按热点目录桶聚合的分级清理建议（由分步清理 Agent 生成，支持整桶勾选与按年龄过滤）。 */
  readonly buckets?: readonly CleanupBucketAdvice[];
  /** 分步清理 Agent 的审查轨迹记录（按步骤顺序）。 */
  readonly steps?: readonly CleanupAgentStep[];
  /** 方案生成模式：分步审查 Agent 或单轮精筛。 */
  readonly mode?: 'staged-agent' | 'single-pass';
  /** 本次参与聚类分析的总扫描条目数。 */
  readonly totalScannedItems?: number;
  /** 预计可释放字节数（仅统计 recommended 为 true 的条目与目录桶去重并集）。 */
  readonly estimatedReclaimBytes: number;
  /** 因不在扫描结果中而被丢弃的模型幻觉路径或未知桶数。 */
  readonly droppedHallucinatedCount: number;
  /** 因命中保护红线而被强制降级为 do-not-delete 的条目或桶数。 */
  readonly protectedOverrideCount: number;
  /** 额外安全提醒。 */
  readonly warnings: readonly string[];
}

/** 预演只允许从服务端固定扫描快照选择。 */
export interface CleanupSelection {
  readonly scanId: string;
  readonly paths?: readonly string[];
  readonly bucketIds?: readonly string[];
  readonly bucketAgeFilters?: Readonly<Record<string, CleanupAgeFilter>>;
}

/** 只读预演实际入选的文件；客户端不能追加或替换条目。 */
export interface CleanupPreview {
  readonly action: 'recycle' | 'quarantine';
  readonly scanId: string;
  readonly planId: string;
  readonly expiresAtMs: number;
  readonly candidates: readonly { readonly path: string; readonly sizeBytes: number }[];
  readonly candidateBytes: number;
  readonly skippedCount: number;
  readonly truncatedRemainingCount: number;
}

/** 确认动作仅引用一次性计划，不携带可变路径。 */
export interface CleanupConfirmation {
  readonly action?: 'recycle' | 'quarantine';
  readonly scanId: string;
  readonly planId: string;
  readonly confirmed: true;
}

/** 单项操作的最终状态。 */
export type CleanupExecutionStatus = 'recycled' | 'quarantined' | 'skipped' | 'failed';

/** 只有回收成功的文件才计入 recycledBytes。 */
export interface CleanupExecutionItem {
  readonly receiptId?: string;
  readonly path: string;
  readonly status: CleanupExecutionStatus;
  readonly recycledBytes: number;
  readonly message?: string;
}

/** 移入回收站的文件大小不等于磁盘实际释放量。 */
export interface CleanupExecutionResult {
  readonly quarantinedBytes: number;
  readonly succeededCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly recycledBytes: number;
  readonly items: readonly CleanupExecutionItem[];
  readonly errors: readonly { readonly path: string; readonly message: string }[];
}
