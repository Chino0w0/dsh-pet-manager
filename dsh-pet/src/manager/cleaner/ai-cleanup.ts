/**
 * AI 磁盘清理方案生成器：压缩扫描报告交给模型分析，并用 Zod 与路径白名单/红线双重兜底。
 * 不执行任何文件系统修改；所有输出路径均严格限定在本次扫描结果之内。
 * @module dsh-pet/src/manager/cleaner/ai-cleanup
 */
import path from 'node:path';
import { z } from 'zod';
import type {
  AiCleanupPlan,
  CleanupAdviceItem,
  JunkItem,
  JunkScanReport,
  ModelCaller,
  PathProtectionChecker,
} from './types.ts';

/** 传入模型上下文的默认条目上限，避免扫描结果过大撑爆上下文窗口。 */
const DEFAULT_MAX_ITEMS_IN_PROMPT = 200;

/** 内置 pc-cleanup Skill 兜底提示词；调用方传入自定义 skillPrompt 时优先使用后者。 */
export const DEFAULT_CLEANUP_SKILL_PROMPT = [
  '你是谨慎的 Windows 磁盘清理助手（pc-cleanup）。',
  '你的职责是根据只读扫描报告生成结构化 JSON 清理建议，严禁编造不存在的路径。',
  '风险分级规则：',
  '- safe：系统临时文件、浏览器纯缓存（Cache/Code Cache/GPUCache/cache2）、包管理器缓存、崩溃转储日志。',
  '- caution：大文件、重复文件冗余副本、可能需要人工二次确认的较新文件。',
  '- do-not-delete：任何系统关键路径、个人重要文档、凭据/配置文件、或重复文件组中建议保留的首份原件。',
  '输出要求：仅返回一个严格 JSON 对象，结构为：',
  '{"summary":"总体建议","items":[{"path":"原样扫描路径","risk":"safe|caution|do-not-delete","recommended":true,"reason":"中文原因"}],"warnings":["可选提醒"]}',
  '禁止添加未出现在扫描输入中的 path；对 risk 为 do-not-delete 的条目，recommended 必须为 false。',
].join('\n');

/** 模型原始输出的单条清理建议校验 schema。 */
const rawCleanupAdviceItemSchema = z.object({
  path: z.string().trim().min(1),
  risk: z.enum(['safe', 'caution', 'do-not-delete']),
  recommended: z.boolean(),
  reason: z.string().trim().min(1),
});

/** 模型原始输出的清理方案校验 schema。 */
const rawAiCleanupPlanSchema = z.object({
  summary: z.string().default(''),
  items: z.array(rawCleanupAdviceItemSchema),
  warnings: z.array(z.string()).optional(),
});

/** 生成 AI 清理方案的输入参数。 */
export interface GenerateAiCleanupPlanOptions {
  readonly report: JunkScanReport;
  /** 外部注入的 pc-cleanup Skill 提示词；缺省使用内置兜底提示词。 */
  readonly skillPrompt?: string;
  /** 注入的模型调用器（可接外部 API Key 或 DSH 宿主模型）。 */
  readonly callModel: ModelCaller;
  /** 用户追加的偏好或限制说明。 */
  readonly userInstruction?: string;
  /** 系统路径红线检查；命中的条目会被强制标记为 do-not-delete 且不可推荐删除。 */
  readonly isProtectedPath?: PathProtectionChecker;
  /** 发送给模型的最大条目数；缺省 200。 */
  readonly maxItemsInPrompt?: number;
}

/** 规范化路径比较键；Windows 下大小写无关。 */
function pathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 扫描文本中第一个括号配平的顶层 JSON 对象片段。 */
function findBalancedJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 从模型原始回复中稳健提取 JSON 对象（兼容 markdown code fence 与前后解释文字）。
 *
 * @param rawText - 模型返回的原始文本。
 * @returns 已解析的 JSON 值（字段校验交给调用方的 Zod schema）。
 * @throws {Error} 文本中不包含合法 JSON 时。
 */
export function extractJsonFromModelOutput(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('模型返回内容为空，无法解析清理方案 JSON');
  }

  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of trimmed.matchAll(fencePattern)) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // 继续尝试后续代码块或全文扫描
    }
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    const balanced = findBalancedJsonObject(trimmed);
    if (balanced) {
      try {
        return JSON.parse(balanced);
      } catch (error) {
        throw new Error('无法解析模型输出中的 JSON 片段', { cause: error });
      }
    }
    throw new Error('模型输出中未找到合法 JSON 对象');
  }
}

/** 将扫描报告压缩为紧凑 JSON 上下文，优先保留体积最大的条目与重复组摘要。 */
export function buildCleanupPromptContext(
  report: JunkScanReport,
  maxItems: number = DEFAULT_MAX_ITEMS_IN_PROMPT,
): string {
  const safeLimit = Math.max(1, maxItems);
  const sortedItems = [...report.items]
    .sort((left, right) => right.sizeBytes - left.sizeBytes || left.path.localeCompare(right.path))
    .slice(0, safeLimit)
    .map((item) => ({
      path: item.path,
      category: item.category,
      sizeBytes: item.sizeBytes,
      modifiedAt: item.modifiedAt,
      source: item.source,
      ...(item.duplicateGroupId ? { duplicateGroupId: item.duplicateGroupId } : {}),
    }));

  const payload = {
    scannedAt: report.scannedAt,
    totalItems: report.items.length,
    includedItems: sortedItems.length,
    totalBytes: report.totalBytes,
    categories: report.categories,
    duplicateGroups: report.duplicateGroups.slice(0, 30).map((group) => ({
      hash: group.hash,
      sizeBytes: group.sizeBytes,
      wastedBytes: group.wastedBytes,
      files: group.files.map((file) => ({ path: file.path, modifiedAt: file.modifiedAt })),
    })),
    items: sortedItems,
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * 结合扫描报告与 Skill 提示词生成经过 Zod 校验和红线过滤的 AI 清理方案。
 *
 * @param options - 扫描报告、Skill 提示词、模型调用器、用户附加要求与红线保护回调。
 * @returns 已剥离幻觉路径并对受保护路径强制降级的清理方案。
 * @throws {Error} 模型输出无法解析为合法 JSON 或不符合 schema 时。
 */
export async function generateAiCleanupPlan(options: GenerateAiCleanupPlanOptions): Promise<AiCleanupPlan> {
  const systemPrompt = options.skillPrompt?.trim() ? options.skillPrompt.trim() : DEFAULT_CLEANUP_SKILL_PROMPT;
  const contextJson = buildCleanupPromptContext(
    options.report,
    options.maxItemsInPrompt ?? DEFAULT_MAX_ITEMS_IN_PROMPT,
  );
  const userSections = [`以下为本次只读磁盘扫描结果摘要（JSON）：\n${contextJson}`];
  if (options.userInstruction?.trim()) {
    userSections.push(`用户附加清理要求：${options.userInstruction.trim()}`);
  }
  userSections.push('请严格按 JSON 格式返回清理方案，只可引用输入中真实存在的 path。');

  const rawOutput = await options.callModel(systemPrompt, userSections.join('\n\n'));
  const parsedJson = extractJsonFromModelOutput(rawOutput);
  const validation = rawAiCleanupPlanSchema.safeParse(parsedJson);
  if (!validation.success) {
    throw new Error(`AI 清理方案格式校验失败：${validation.error.issues.map((issue) => issue.message).join('; ')}`);
  }

  // 以本次扫描结果为唯一路径白名单真源，防止模型幻觉编造路径误删其他文件
  const scannedByKey = new Map<string, JunkItem>();
  for (const item of options.report.items) {
    const key = pathKey(item.path);
    if (!scannedByKey.has(key)) {
      scannedByKey.set(key, item);
    }
  }

  const seenAdviceKeys = new Set<string>();
  const filteredItems: CleanupAdviceItem[] = [];
  const warnings: string[] = [...(validation.data.warnings ?? [])];
  let droppedHallucinatedCount = 0;
  let protectedOverrideCount = 0;

  for (const advice of validation.data.items) {
    const key = pathKey(advice.path);
    const scanned = scannedByKey.get(key);
    if (!scanned) {
      droppedHallucinatedCount += 1;
      continue;
    }
    if (seenAdviceKeys.has(key)) continue;
    seenAdviceKeys.add(key);

    const isProtected = Boolean(options.isProtectedPath?.(scanned.path));
    if (isProtected) {
      protectedOverrideCount += 1;
      filteredItems.push({
        path: scanned.path,
        risk: 'do-not-delete',
        recommended: false,
        reason: `系统红线保护路径，严禁删除（原建议：${advice.reason}）`,
        category: scanned.category,
        sizeBytes: scanned.sizeBytes,
      });
      continue;
    }

    const recommended = advice.risk === 'do-not-delete' ? false : advice.recommended;
    filteredItems.push({
      path: scanned.path,
      risk: advice.risk,
      recommended,
      reason: advice.reason,
      category: scanned.category,
      sizeBytes: scanned.sizeBytes,
    });
  }

  if (droppedHallucinatedCount > 0) {
    warnings.push(`已自动过滤 ${droppedHallucinatedCount} 条不在本次扫描结果中的模型幻觉路径`);
  }
  if (protectedOverrideCount > 0) {
    warnings.push(`已有 ${protectedOverrideCount} 条路径命中系统保护红线，已强制标为 do-not-delete`);
  }

  const estimatedReclaimBytes = filteredItems
    .filter((item) => item.recommended && item.risk !== 'do-not-delete')
    .reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);

  return {
    summary: validation.data.summary || `已生成 ${filteredItems.length} 条清理建议。`,
    items: filteredItems,
    estimatedReclaimBytes,
    droppedHallucinatedCount,
    protectedOverrideCount,
    warnings,
  };
}
