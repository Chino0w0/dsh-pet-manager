/**
 * AI 文件整理方案规划器：结合目录画像、文档摘要与 Skill 提示词生成 Zod 校验的整理方案，并施加沙箱围栏与 Dry-Run 冲突检查。
 * 本模块只读分析，不执行任何文件移动、重命名或目录创建。
 * @module dsh-pet/src/manager/organizer/planner
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isSensitiveDocumentPath, type InspectedDocument } from './doc-inspector.ts';
import type { DirectorySummary } from './everything.ts';

/** 文件整理操作类型。 */
export type OrganizeOpType = 'mkdir' | 'move' | 'rename';

/** Dry-Run 预检标记的冲突状态。 */
export type OrganizeConflictStatus = 'none' | 'target-exists' | 'duplicate-target' | 'source-missing';

/** 不安全或非法方案条目被拒绝的原因分类。 */
export type OrganizeRejectionReason = 'path-escape' | 'protected-path' | 'invalid-operation';

/** 判断路径是否命中系统保护红线的回调；返回 true 表示禁止操作。 */
export type OrganizePathProtectionChecker = (targetPath: string) => boolean;

/** 注入的模型调用函数：接收系统提示词与用户输入，返回原始文本。 */
export type OrganizeModelCaller = (systemPrompt: string, userPrompt: string) => Promise<string>;

/** 经安全围栏校验与 Dry-Run 冲突标注后的单条整理操作。 */
export interface OrganizeOperation {
  readonly op: OrganizeOpType;
  /** 源绝对路径（move 与 rename 必填，mkdir 不包含）。 */
  readonly from?: string;
  /** 目标绝对路径（严格限定在 rootDir 沙箱内）。 */
  readonly to: string;
  /** 归类类别（如 工作文档、软件快捷方式、财务报表）。 */
  readonly category: string;
  /** 整理理由。 */
  readonly reason: string;
  /** Dry-Run 冲突预检状态。 */
  readonly conflict: OrganizeConflictStatus;
  /** 冲突细节说明（仅存在冲突时提供）。 */
  readonly conflictDetail?: string;
}

/** 被安全围栏拦截的原始模型建议条目。 */
export interface RejectedOrganizeOperation {
  readonly op: OrganizeOpType;
  readonly from?: string;
  readonly to: string;
  readonly rejection: OrganizeRejectionReason;
  readonly message: string;
}

/** 经过校验与冲突预检的文件整理方案。 */
export interface OrganizePlan {
  readonly rootDir: string;
  readonly summary: string;
  readonly operations: readonly OrganizeOperation[];
  readonly rejectedOperations: readonly RejectedOrganizeOperation[];
  readonly conflictCount: number;
  readonly warnings: readonly string[];
}

/** 生成文件整理方案的输入参数。 */
export interface GenerateOrganizePlanOptions {
  /** 允许整理的沙箱根目录（所有 from/to 必须严格停留在该目录内）。 */
  readonly rootDir: string;
  /** 由 EverythingClient.summarizeDirectory 生成的目录画像。 */
  readonly summary: DirectorySummary;
  /** 可选轻量文档摘要列表（敏感条目不会把正文发给模型）。 */
  readonly docs?: readonly InspectedDocument[];
  /** 外部注入的 pc-file-organizer Skill 提示词；缺省使用内置兜底提示词。 */
  readonly skillPrompt?: string;
  /** 模型调用回调。 */
  readonly callModel: OrganizeModelCaller;
  /** 用户的整理偏好指令（如“按文档/报表/软件快捷方式分类”）。 */
  readonly instruction?: string;
  /** 系统路径红线保护检查回调。 */
  readonly isProtectedPath?: OrganizePathProtectionChecker;
}

/** 内置 pc-file-organizer 兜底提示词。 */
export const DEFAULT_ORGANIZE_SKILL_PROMPT = [
  '你是严谨的个人文件整理助手（pc-file-organizer）。',
  '请根据目录画像与文档摘要，规划清晰、安全、可撤销的文件分类整理方案。',
  '核心规则：',
  '1. 所有路径必须严格留在指定的 rootDir 沙箱目录内部，严禁使用 ../ 越界或触碰系统目录。',
  '2. 优先按用途创建简洁中文分类目录（如 工作文档、数据报表、软件快捷方式、网页收藏、图片素材、安装包与压缩包）。',
  '3. 绝不删除任何文件，仅支持 mkdir、move、rename 三种可撤销操作。',
  '4. 保持文件名语义清晰，不覆盖已有文件，不移动隐藏配置与敏感凭据文件。',
  '输出要求：仅返回一个严格 JSON 对象，结构为：',
  '{"summary":"整理方案概述","operations":[{"op":"mkdir|move|rename","from":"源路径(mkdir省略)","to":"目标路径","category":"分类名","reason":"中文理由"}],"warnings":["可选提示"]}',
].join('\n');

/** 模型原始单条操作 schema。 */
const rawOrganizeOperationSchema = z.object({
  op: z.enum(['mkdir', 'move', 'rename']),
  from: z.string().trim().min(1).optional(),
  to: z.string().trim().min(1),
  category: z.string().trim().min(1),
  reason: z.string().trim().min(1),
});

/** 模型原始整理方案 schema。 */
const rawOrganizePlanSchema = z.object({
  summary: z.string().default(''),
  operations: z.array(rawOrganizeOperationSchema),
  warnings: z.array(z.string()).optional(),
});

/** 规范化路径比较键；Windows 下大小写无关。 */
function pathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 判断候选路径是否严格位于沙箱根目录内（allowEqual 控制是否允许等于根目录本身）。 */
export function isWithinSandbox(rootDir: string, candidatePath: string, allowEqual: boolean = false): boolean {
  const rootKey = pathKey(rootDir);
  const candidateKey = pathKey(candidatePath);
  if (rootKey === candidateKey) return allowEqual;
  const rel = path.relative(rootKey, candidateKey);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 将相对或绝对路径解析到沙箱基准下。 */
function resolveAgainstRoot(rootDir: string, rawPath: string): string {
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(rootDir, rawPath);
}

/** 向上查找最近存在的祖先目录并验证其 realpath 是否停留在真实沙箱目录内，防御符号链接逃逸。 */
async function isRealpathInsideSandbox(realRootDir: string, candidatePath: string): Promise<boolean> {
  let probe = path.resolve(candidatePath);
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const realProbe = await fs.realpath(probe);
      return isWithinSandbox(realRootDir, realProbe, true);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
  }
  return false;
}

/** 检查路径是否存在于文件系统（不跟随悬空符号链接）。 */
async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** 扫描文本中首个括号配平的顶层 JSON 对象。 */
function findBalancedJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** 从模型输出中提取 JSON（兼容 markdown code fence 与叙述包裹）。 */
function extractOrganizePlanJson(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('模型返回内容为空，无法解析文件整理方案 JSON');
  }

  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // 尝试下一个代码块或兜底扫描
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
        throw new Error('无法解析整理方案 JSON 片段', { cause: error });
      }
    }
    throw new Error('模型输出中未找到合法的文件整理方案 JSON');
  }
}

/** 构造发给模型的紧凑 JSON 上下文（剔除任何敏感文件正文）。 */
function buildOrganizePromptContext(
  rootDir: string,
  summary: DirectorySummary,
  docs?: readonly InspectedDocument[],
): string {
  const allowed = (file: string) =>
    isWithinSandbox(rootDir, file) &&
    !isSensitiveDocumentPath(file) &&
    !path
      .relative(rootDir, file)
      .split(path.sep)
      .some((part) => part.startsWith('.'));
  const relative = (file: string) => path.relative(rootDir, file).split(path.sep).join('/');
  const safeDocs = (docs ?? [])
    .filter((doc) => !doc.skippedSensitive && allowed(doc.path))
    .map((doc) => ({
      path: relative(doc.path),
      kind: doc.kind,
      sizeBytes: doc.sizeBytes,
      ...(['text', 'markdown', 'json', 'csv', 'docx'].includes(doc.kind) ? { snippet: doc.snippet.slice(0, 500) } : {}),
    }));

  return JSON.stringify(
    {
      rootDir: '.',
      summary: {
        totalFiles: summary.totalFiles,
        totalDirectories: summary.totalDirectories,
        totalBytes: summary.totalBytes,
        extensionDistribution: summary.extensionDistribution,
        topSubdirectories: summary.topSubdirectories
          .filter((dir) => allowed(dir.path))
          .map((dir) => ({ path: relative(dir.path), fileCount: dir.fileCount, totalBytes: dir.totalBytes })),
        representativeFiles: summary.representativeFiles
          .filter((file) => allowed(file.path))
          .map((file) => ({
            path: relative(file.path),
            name: file.name,
            sizeBytes: file.sizeBytes,
            extension: file.extension,
            modifiedAt: file.modifiedAt,
          })),
      },
      docs: safeDocs,
    },
    null,
    2,
  );
}

/**
 * 校验并标注原始整理操作列表：强制沙箱围栏、红线路径拦截与 Dry-Run 冲突检查。
 *
 * @param rawPlan - 已通过 Zod 校验的原始方案对象。
 * @param rootDir - 允许整理的沙箱根目录。
 * @param isProtectedPath - 可选系统红线保护检查回调。
 * @returns 经过安全过滤和冲突标注的完整 OrganizePlan。
 */
export async function validateAndAnnotateOrganizePlan(
  rawPlan: z.infer<typeof rawOrganizePlanSchema>,
  rootDir: string,
  isProtectedPath?: OrganizePathProtectionChecker,
): Promise<OrganizePlan> {
  const resolvedRoot = path.resolve(rootDir);
  let realRootDir = resolvedRoot;
  try {
    realRootDir = await fs.realpath(resolvedRoot);
  } catch {
    // 根目录尚未创建或不可解析时，退回到规范化绝对路径做围栏比较
  }

  const operations: OrganizeOperation[] = [];
  const rejectedOperations: RejectedOrganizeOperation[] = [];
  const warnings: string[] = [...(rawPlan.warnings ?? [])];
  const plannedTargets = new Set<string>();
  let conflictCount = 0;

  for (const rawOp of rawPlan.operations) {
    const resolvedTo = resolveAgainstRoot(resolvedRoot, rawOp.to);
    const resolvedFrom = rawOp.from ? resolveAgainstRoot(resolvedRoot, rawOp.from) : undefined;

    if ((rawOp.op === 'move' || rawOp.op === 'rename') && !resolvedFrom) {
      rejectedOperations.push({
        op: rawOp.op,
        to: resolvedTo,
        rejection: 'invalid-operation',
        message: `${rawOp.op} 操作缺少必需的 from 源路径`,
      });
      continue;
    }

    if (
      resolvedFrom &&
      (pathKey(resolvedFrom) === pathKey(resolvedTo) || isWithinSandbox(resolvedFrom, resolvedTo, false))
    ) {
      rejectedOperations.push({
        op: rawOp.op,
        from: resolvedFrom,
        to: resolvedTo,
        rejection: 'invalid-operation',
        message: '源路径与目标路径相同或目标位于源目录内部，已忽略无效操作',
      });
      continue;
    }

    const toInside = isWithinSandbox(resolvedRoot, resolvedTo, false);
    const fromInside = resolvedFrom ? isWithinSandbox(resolvedRoot, resolvedFrom, false) : true;
    const realToInside = toInside ? await isRealpathInsideSandbox(realRootDir, resolvedTo) : false;
    const realFromInside =
      fromInside && resolvedFrom ? await isRealpathInsideSandbox(realRootDir, resolvedFrom) : fromInside;

    if (!toInside || !fromInside || !realToInside || !realFromInside) {
      rejectedOperations.push({
        op: rawOp.op,
        ...(resolvedFrom ? { from: resolvedFrom } : {}),
        to: resolvedTo,
        rejection: 'path-escape',
        message: '操作路径越出 rootDir 沙箱范围，已拦截',
      });
      continue;
    }

    const hitsProtected =
      Boolean(isProtectedPath?.(resolvedTo)) || Boolean(resolvedFrom && isProtectedPath?.(resolvedFrom));
    if (hitsProtected) {
      rejectedOperations.push({
        op: rawOp.op,
        ...(resolvedFrom ? { from: resolvedFrom } : {}),
        to: resolvedTo,
        rejection: 'protected-path',
        message: '操作路径命中系统保护红线，已拦截',
      });
      continue;
    }

    const toKey = pathKey(resolvedTo);
    let conflict: OrganizeConflictStatus = 'none';
    let conflictDetail: string | undefined;

    if (rawOp.op === 'mkdir') {
      if (await pathExists(resolvedTo)) {
        conflict = 'target-exists';
        conflictDetail = '目录已存在，执行时将幂等复用';
      }
      plannedTargets.add(toKey);
      operations.push({
        op: 'mkdir',
        to: resolvedTo,
        category: rawOp.category,
        reason: rawOp.reason,
        conflict,
        ...(conflictDetail ? { conflictDetail } : {}),
      });
      continue;
    }

    const fromExists = resolvedFrom ? await pathExists(resolvedFrom) : false;
    if (!fromExists) {
      conflict = 'source-missing';
      conflictDetail = '源文件当前不存在，执行时将跳过';
      conflictCount += 1;
    } else if (plannedTargets.has(toKey)) {
      conflict = 'duplicate-target';
      conflictDetail = '与方案中另一条操作目标路径冲突，执行时将自动追加安全后缀防覆盖';
      conflictCount += 1;
    } else if (await pathExists(resolvedTo)) {
      conflict = 'target-exists';
      conflictDetail = '目标路径已存在文件，执行时将自动追加安全后缀防覆盖';
      conflictCount += 1;
    }

    plannedTargets.add(toKey);
    operations.push({
      op: rawOp.op,
      from: resolvedFrom,
      to: resolvedTo,
      category: rawOp.category,
      reason: rawOp.reason,
      conflict,
      ...(conflictDetail ? { conflictDetail } : {}),
    });
  }

  if (rejectedOperations.length > 0) {
    warnings.push(`安全围栏已拦截 ${rejectedOperations.length} 条越界、受保护或非法整理操作`);
  }
  if (conflictCount > 0) {
    warnings.push(`Dry-Run 预检发现 ${conflictCount} 处冲突或缺失源，执行时将自动追加后缀防覆盖`);
  }

  return {
    rootDir: resolvedRoot,
    summary: rawPlan.summary || `已规划 ${operations.length} 条文件整理操作。`,
    operations,
    rejectedOperations,
    conflictCount,
    warnings,
  };
}

/**
 * 结合目录画像、文档摘要与 pc-file-organizer Skill 生成经过安全围栏与冲突预检的文件整理方案。
 *
 * @param options - 沙箱目录、目录画像、文档摘要、模型调用器、用户指令与红线回调。
 * @returns 严格校验且附带 Dry-Run 冲突标注的整理方案。
 * @throws {Error} 模型输出无法解析为合法 JSON 或不符合 Zod schema 时。
 */
export function prepareOrganizeMessages(options: GenerateOrganizePlanOptions): { system: string; user: string } {
  const resolvedRoot = path.resolve(options.rootDir);
  const systemPrompt = options.skillPrompt?.trim() ? options.skillPrompt.trim() : DEFAULT_ORGANIZE_SKILL_PROMPT;
  const contextJson = buildOrganizePromptContext(resolvedRoot, options.summary, options.docs);
  const userParts = [`以下为待整理目录画像与轻量文档摘要（JSON）：\n${contextJson}`];
  if (options.instruction?.trim()) {
    userParts.push(`用户整理偏好与要求：${options.instruction.trim()}`);
  }
  userParts.push('请严格返回 JSON 整理方案，确保所有路径位于 rootDir 内且不覆盖已有文件。');

  return { system: systemPrompt, user: userParts.join('\n\n') };
}

/** 只发送已准备的快照；确认后不会重扫目录或重新提取正文。 */
export async function generateOrganizePlan(
  options: GenerateOrganizePlanOptions,
  prepared = prepareOrganizeMessages(options),
): Promise<OrganizePlan> {
  const resolvedRoot = path.resolve(options.rootDir);
  const rawOutput = await options.callModel(prepared.system, prepared.user);
  const parsedJson = extractOrganizePlanJson(rawOutput);
  const validated = rawOrganizePlanSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new Error(`文件整理方案格式校验失败：${validated.error.issues.map((issue) => issue.message).join('; ')}`);
  }

  return validateAndAnnotateOrganizePlan(validated.data, resolvedRoot, options.isProtectedPath);
}
