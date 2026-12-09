/**
 * 电脑管家 HTTP 路由处理器：把 `/dsh-pet-7340/manager/*` 全部端点校验并分发给 `deps.manager`。
 *
 * 只负责协议解析、参数校验与错误映射，不承载业务规则或直接操作磁盘/注册表。
 * 必须始终成立：每条路由显式写成 `rest === 'manager/...'` 以与 `scripts/check-openapi.mjs` 静态对齐；
 * `/manager/config` 读写返回值均经脱敏处理，绝不暴露明文 `apiKey`。
 * @module dsh-pet/src/host/routes/manager
 */
import { z } from 'zod';
import { handleSpaceRoutes } from './manager-space.ts';
import { JUNK_CATEGORIES } from '../../manager/cleaner/index.ts';
import { FocusReminderConfigSchema, QuickActionIdSchema } from '../../manager/control/index.ts';
import { ManagerAiError, type ManagerService, type OrganizePlan, type JunkScanReport } from '../../manager/index.ts';
import type { RouteResult } from '../http.ts';
import { failResult, failureBody, invalidJson, methodNotAllowed, okResult, payloadTooLarge } from './result.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';

/** 管家接口请求体上限（2 MiB，兼容带扫描报告或整理方案的 POST 载荷）。 */
export const MANAGER_BODY_MAX_BYTES = 2 * 1024 * 1024;

/** 垃圾扫描请求体校验 schema。 */
const cleanerScanBodySchema = z
  .object({
    categories: z.array(z.enum(JUNK_CATEGORIES)).optional(),
    rootDir: z.string().trim().min(1).optional(),
    minBytes: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(10_000).optional(),
  })
  .strict();

/** 客户端只读报告不携带执行身份；重复组也必须遵守与普通条目相同的类型边界。 */
const advisoryFileSchema = z.object({
  path: z.string().min(1),
  category: z.enum(JUNK_CATEGORIES),
  sizeBytes: z.number().min(0),
  modifiedAt: z.string(),
  source: z.string(),
  duplicateGroupId: z.string().optional(),
  isDirectory: z.boolean().optional(),
});

/** AI 清理规划请求体校验 schema。 */
const cleanerAiPlanBodySchema = z
  .object({
    consentToModel: z.literal(true),
    userInstruction: z.string().max(4000).optional(),
    maxSteps: z.number().int().min(2).max(8).optional(),
    report: z
      .object({
        scannedAt: z.string(),
        durationMs: z.number(),
        items: z.array(advisoryFileSchema),
        categories: z.array(
          z.object({
            category: z.enum(JUNK_CATEGORIES),
            itemCount: z.number().int().min(0),
            totalBytes: z.number().min(0),
          }),
        ),
        duplicateGroups: z
          .array(
            z.object({
              hash: z.string(),
              sizeBytes: z.number().min(0),
              wastedBytes: z.number().min(0),
              files: z.array(advisoryFileSchema),
            }),
          )
          .default([]),
        totalBytes: z.number().min(0),
        warnings: z.array(z.string()).default([]),
      })
      .optional(),
  })
  .strict();

/** 热点目录桶只读下钻请求体校验 schema。 */
const cleanerInspectBodySchema = z
  .object({
    bucketId: z.string().trim().min(1).max(64).optional(),
    dirPrefix: z.string().trim().min(1).max(2048).optional(),
    ext: z.string().trim().min(1).max(32).optional(),
    minBytes: z.number().int().min(0).optional(),
    sortBy: z.enum(['size', 'newest', 'oldest']).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    offset: z.number().int().min(0).max(50_000).optional(),
  })
  .strict()
  .refine((data) => Boolean(data.bucketId || data.dirPrefix), '需要提供 bucketId 或 dirPrefix');

/** 分步 AI 清理 Agent 启动请求体校验 schema。 */
const cleanerAgentStartBodySchema = z
  .object({
    consentToModel: z.literal(true),
    userInstruction: z.string().max(4000).optional(),
    maxSteps: z.number().int().min(2).max(8).optional(),
  })
  .strict();

/** 清理执行请求体校验 schema（支持按路径和/或目录桶执行）。 */
const cleanerPreviewBodySchema = z
  .object({
    scanId: z.string().uuid(),
    paths: z.array(z.string().min(1).max(32767)).max(10_000).optional(),
    bucketIds: z.array(z.string().trim().min(1).max(64)).max(200).optional(),
    bucketAgeFilters: z
      .record(z.string(), z.enum(['all', 'older-than-24h', 'older-than-7d', 'older-than-30d']))
      .optional(),
  })
  .strict()
  .refine(
    (data) => (data.paths?.length ?? 0) > 0 || (data.bucketIds?.length ?? 0) > 0,
    'paths 与 bucketIds 至少需要提供一项',
  );

/** 清理协议的无效输入不返回成功状态码。 */
function cleanerBadRequest(message: string): RouteResult {
  return { kind: 'json', status: 400, obj: failureBody('bad-request', message) };
}

/** 执行只引用已确认的固定计划。 */
const cleanerExecuteBodySchema = z
  .object({
    scanId: z.string().uuid(),
    planId: z.string().uuid(),
    confirmed: z.literal(true),
    action: z.enum(['recycle', 'quarantine']).optional(),
  })
  .strict();
const cleanerRestoreBodySchema = z.object({ receiptId: z.string().uuid(), confirmed: z.literal(true) }).strict();

/** 文件整理扫描请求体校验 schema。 */
const organizerScanBodySchema = z
  .object({
    rootDir: z.string().trim().min(1),
    inspectDocs: z.boolean().optional(),
    maxFiles: z.number().int().min(1).max(20_000).optional(),
  })
  .strict();

/** AI 文件整理规划请求体校验 schema。 */
const organizerDisclosureBodySchema = z
  .object({
    rootDir: z.string().trim().min(1),
    instruction: z.string().max(4000).optional(),
    inspectDocs: z.boolean().optional(),
  })
  .strict();

/** 执行整理方案请求体校验 schema。 */
const organizerExecuteBodySchema = z
  .object({
    rootDir: z.string().trim().min(1),
    plan: z.object({
      rootDir: z.string().min(1),
      summary: z.string(),
      operations: z.array(
        z.object({
          op: z.enum(['mkdir', 'move', 'rename']),
          from: z.string().min(1).optional(),
          to: z.string().min(1),
          category: z.string(),
          reason: z.string(),
          conflict: z.enum(['none', 'target-exists', 'duplicate-target', 'source-missing']).default('none'),
          conflictDetail: z.string().optional(),
        }),
      ),
      rejectedOperations: z.array(z.any()).default([]),
      conflictCount: z.number().int().min(0).default(0),
      warnings: z.array(z.string()).default([]),
    }),
    dryRun: z.boolean().optional(),
  })
  .strict();

/** 撤销回滚请求体校验 schema。 */
const organizerRollbackBodySchema = z
  .object({
    batchId: z.string().trim().min(1),
    dryRun: z.boolean().optional(),
    conflictStrategy: z.enum(['skip', 'rename']).optional(),
  })
  .strict();

/** 进程终止请求体校验 schema。 */
const processTerminateBodySchema = z.object({ pid: z.number().int().positive() }).strict();

/** 进程路径定位请求体校验 schema。 */
const processLocateBodySchema = z.object({ exePath: z.string().trim().min(1).max(2048) }).strict();

/** 启动项/右键菜单开关请求体校验 schema。 */
const toggleItemBodySchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    enabled: z.boolean(),
    confirmed: z.literal(true),
    revision: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

/** 快捷动作请求体校验 schema。 */
const quickActionBodySchema = z
  .object({
    action: QuickActionIdSchema,
    delaySeconds: z.number().int().optional(),
  })
  .strict();

/** 专注提醒更新请求体校验 schema。 */
const focusUpdateBodySchema = FocusReminderConfigSchema.partial()
  .extend({
    action: z.enum(['start', 'pause', 'resume', 'reset', 'stop']).optional(),
  })
  .strict();

/** 进程列表排序参数校验 schema。 */
const processSortSchema = z.enum(['memory', 'cpu', 'pid', 'name']);

/** 解析请求体 JSON 对象；允许空体时返回 `{}`。 */
function parseJsonObject(
  body: string | undefined,
  allowEmpty: boolean,
): { ok: true; value: Record<string, unknown> } | { ok: false; res: RouteResult } {
  if (Buffer.byteLength(body ?? '', 'utf8') > MANAGER_BODY_MAX_BYTES) {
    return { ok: false, res: payloadTooLarge() };
  }
  const trimmed = (body ?? '').trim();
  if (trimmed === '') {
    return allowEmpty ? { ok: true, value: {} } : { ok: false, res: invalidJson() };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, res: invalidJson() };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, res: invalidJson() };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/** 解析正整数查询参数，非法时返回 undefined。 */
function parsePositiveIntParam(raw: string | null, max: number): number | undefined {
  if (!raw || raw.trim() === '') return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) return undefined;
  return Math.min(num, max);
}

/** 判断布尔开关查询参数（`1` 或 `true`）。 */
function isTruthyQuery(raw: string | null): boolean {
  return raw === '1' || raw === 'true';
}

/** 将内部异常归一为安全的路由失败应答（绝不透传密钥或堆栈）。 */
function handleRouteError(error: unknown, log: PetRouteDeps['log']): RouteResult {
  if (error instanceof ManagerAiError) {
    const reason =
      error.code === 'host-unavailable' || error.code === 'missing-api-key' ? 'provider-missing' : 'generate-error';
    return failResult(reason, error.message, { code: error.code });
  }
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.startsWith('Invalid manager config') ||
    message.startsWith('Conflicting AI apiKey') ||
    message.includes('请先执行垃圾扫描') ||
    message.includes('整理目录')
  ) {
    return failResult('bad-request', message);
  }
  log.warn(`[dsh-pet] 电脑管家路由执行失败：${message}`);
  return failResult('internal-error', 'dsh-pet: 电脑管家操作失败');
}

/** 电脑管家领域路由处理器：未命中 `manager` 前缀时返回 `undefined`。 */
export async function handleManagerRoutes(deps: PetRouteDeps, input: RouteInput): Promise<RouteResult | undefined> {
  const { body, method, rest, signal, url } = input;
  if (rest !== 'manager' && !rest.startsWith('manager/')) return undefined;
  const manager: ManagerService | undefined = deps.manager;
  if (!manager) return failResult('unsupported', '电脑管家服务未启用');

  try {
    if (rest === 'manager/space' || rest.startsWith('manager/space/')) {
      const result = await handleSpaceRoutes(manager.space, input);
      if (result) return result;
    }
    // 配置、体检、Skills 与监控
    if (rest === 'manager/config') {
      if (method === 'GET') return okResult({ ok: true, config: manager.getPublicConfig() });
      if (method !== 'PUT') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      return okResult({ ok: true, config: manager.updateConfig(parsed.value) });
    }
    if (rest === 'manager/health') {
      if (method !== 'GET') return methodNotAllowed();
      const report = await manager.getHealthReport({
        refresh: isTruthyQuery(url.searchParams.get('refresh')),
        signal,
      });
      return okResult({ ok: true, report });
    }
    if (rest === 'manager/skills') {
      if (method !== 'GET') return methodNotAllowed();
      return okResult({ ok: true, skills: manager.listSkills() });
    }
    if (rest === 'manager/monitor') {
      if (method !== 'GET') return methodNotAllowed();
      const state = await manager.getMonitorState({
        refresh: isTruthyQuery(url.searchParams.get('refresh')),
        signal,
      });
      return okResult({ ok: true, ...state });
    }

    // 垃圾扫描与 AI 分步清理
    if (rest === 'manager/cleaner/scan') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, true);
      if (!parsed.ok) return parsed.res;
      const checked = cleanerScanBodySchema.safeParse(parsed.value);
      if (!checked.success) return cleanerBadRequest('扫描参数不合法');
      const { scanId, ...report } = await manager.scanCleaner({ ...checked.data, signal });
      return okResult({ ok: true, scanId, report, hotspots: manager.getCleanerHotspots() });
    }
    if (rest === 'manager/cleaner/hotspots') {
      if (method !== 'GET') return methodNotAllowed();
      const hotspots = manager.getCleanerHotspots();
      if (!hotspots) return cleanerBadRequest('请先执行垃圾扫描后再查看热点目录');
      return okResult({ ok: true, hotspots });
    }
    if (rest === 'manager/cleaner/inspect') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = cleanerInspectBodySchema.safeParse(parsed.value);
      if (!checked.success) return cleanerBadRequest('目录桶下钻参数不合法，需要提供 bucketId 或 dirPrefix');
      const inspected = manager.inspectCleanerBucket(checked.data);
      return okResult({ ok: true, ...inspected });
    }
    if (rest === 'manager/cleaner/agent/start') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, true);
      if (!parsed.ok) return parsed.res;
      const checked = cleanerAgentStartBodySchema.safeParse(parsed.value);
      if (!checked.success) return cleanerBadRequest('AI 分步审查启动参数不合法');
      const job = manager.startCleanupAgentJob(checked.data);
      return okResult({ ok: true, job });
    }
    if (rest === 'manager/cleaner/agent/status') {
      if (method !== 'GET') return methodNotAllowed();
      const jobId = String(url.searchParams.get('jobId') ?? '').trim();
      if (!jobId) return cleanerBadRequest('缺少 jobId 参数');
      const job = manager.getCleanupAgentJob(jobId);
      if (!job) return cleanerBadRequest('未找到对应的 AI 清理审查任务');
      return okResult({ ok: true, job });
    }
    if (rest === 'manager/cleaner/ai-plan') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, true);
      if (!parsed.ok) return parsed.res;
      const checked = cleanerAiPlanBodySchema.safeParse(parsed.value);
      if (!checked.success) return cleanerBadRequest('AI 清理规划参数不合法');
      const plan = await manager.generateCleanupPlan({
        consentToModel: checked.data.consentToModel,
        userInstruction: checked.data.userInstruction,
        maxSteps: checked.data.maxSteps,
        report: checked.data.report as JunkScanReport | undefined,
        signal,
      });
      return okResult({ ok: true, plan });
    }
    if (rest === 'manager/cleaner/preview') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = cleanerPreviewBodySchema.safeParse(parsed.value);
      if (!checked.success) return cleanerBadRequest('预演需要扫描编号与所选路径或目录桶');
      return okResult({ ok: true, plan: await manager.previewCleaner(checked.data, signal) });
    }
    if (rest === 'manager/cleaner/quarantine') {
      if (method !== 'GET') return methodNotAllowed();
      return okResult({ ok: true, receipts: await manager.listQuarantine() });
    }
    if (rest === 'manager/cleaner/reveal') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = z.object({ receiptId: z.string().uuid() }).strict().safeParse(parsed.value);
      if (!checked.success) return cleanerBadRequest('需要隔离回执编号');
      await manager.revealQuarantine(checked.data.receiptId);
      return okResult({ ok: true });
    }
    if (rest === 'manager/cleaner/restore') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = cleanerRestoreBodySchema.safeParse(parsed.value);
      if (!checked.success) return cleanerBadRequest('需要确认与隔离回执编号');
      await manager.restoreQuarantine(checked.data.receiptId);
      return okResult({ ok: true });
    }
    if (rest === 'manager/cleaner/execute') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = cleanerExecuteBodySchema.safeParse(parsed.value);
      if (!checked.success) return cleanerBadRequest('执行仅接受已确认的扫描编号、计划编号和操作类型');
      const result = await manager.executeCleaner(checked.data, signal);
      return okResult({ ok: true, result });
    }

    // Everything 文件检索与 AI 整理
    if (rest === 'manager/files/everything-status') {
      if (method !== 'GET') return methodNotAllowed();
      return okResult({
        ok: true,
        status: await manager.getEverythingStatus(signal, url.searchParams.get('dir') ?? undefined),
      });
    }
    if (rest === 'manager/files/large') {
      if (method !== 'POST') return methodNotAllowed();
      if (typeof body === 'string' && Buffer.byteLength(body) > 16384) return payloadTooLarge();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = z
        .object({
          rootDir: z.string().trim().min(1).max(2048),
          minBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        })
        .strict()
        .safeParse(parsed.value);
      const invalid = (): RouteResult => ({
        kind: 'json',
        status: 400,
        obj: failureBody('bad-request', '请指定可读取的本机受管根与有效阈值、条数'),
      });
      if (!checked.success) return invalid();
      try {
        return okResult({ ok: true, ...(await manager.listLargeFiles({ ...checked.data, signal })) });
      } catch (error) {
        if (signal?.aborted) throw error;
        return invalid();
      }
    }
    if (rest === 'manager/files/search') {
      if (method !== 'GET') return methodNotAllowed();
      const query = String(url.searchParams.get('q') ?? '').trim();
      const dir = String(url.searchParams.get('dir') ?? '').trim() || undefined;
      const limit = parsePositiveIntParam(url.searchParams.get('limit'), 1000);
      const found = await manager.searchFiles({ query, dir, limit, signal });
      return okResult({ ok: true, ...found });
    }
    if (rest === 'manager/organizer/scan') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = organizerScanBodySchema.safeParse(parsed.value);
      if (!checked.success) return failResult('bad-request', '目录扫描参数不合法，需要非空 rootDir');
      const scanned = await manager.scanOrganizer({ ...checked.data, signal });
      return okResult({ ok: true, ...scanned });
    }
    if (rest === 'manager/organizer/disclosure') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = organizerDisclosureBodySchema.safeParse(parsed.value);
      if (!checked.success) return failResult('bad-request', '需要明确选择要分析的本机目录');
      return okResult({ ok: true, disclosure: await manager.prepareOrganizerDisclosure({ ...checked.data, signal }) });
    }
    if (rest === 'manager/organizer/ai-plan') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = z
        .object({ disclosureId: z.string().uuid(), consentToModel: z.literal(true) })
        .strict()
        .safeParse(parsed.value);
      if (!checked.success)
        return {
          kind: 'json',
          status: 400,
          obj: { ok: false, code: 'bad-request', message: '请先预览并明确同意本次发送' },
        };
      const plan = await manager.generateOrganizerPlan(checked.data);
      return okResult({ ok: true, plan });
    }
    if (rest === 'manager/organizer/execute') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = organizerExecuteBodySchema.safeParse(parsed.value);
      if (!checked.success) return failResult('bad-request', '整理执行参数不合法');
      const executed = await manager.executeOrganizer({
        rootDir: checked.data.rootDir,
        plan: checked.data.plan as OrganizePlan,
        dryRun: checked.data.dryRun,
        signal,
      });
      return okResult({ ok: true, ...executed });
    }
    if (rest === 'manager/organizer/undo-logs') {
      if (method !== 'GET') return methodNotAllowed();
      const limit = parsePositiveIntParam(url.searchParams.get('limit'), 100);
      return okResult({ ok: true, batches: await manager.listUndoLogs(limit) });
    }
    if (rest === 'manager/organizer/rollback') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = organizerRollbackBodySchema.safeParse(parsed.value);
      if (!checked.success) return failResult('bad-request', '回滚参数不合法，需要 batchId');
      const result = await manager.rollbackUndoBatch(checked.data.batchId, {
        dryRun: checked.data.dryRun,
        conflictStrategy: checked.data.conflictStrategy,
      });
      return okResult({ ok: true, result });
    }

    // 进程、启动项、右键菜单、快捷操作与专注提醒
    if (rest === 'manager/processes') {
      if (method !== 'GET') return methodNotAllowed();
      const rawSort = url.searchParams.get('sortBy');
      const parsedSort = rawSort ? processSortSchema.safeParse(rawSort) : null;
      if (parsedSort && !parsedSort.success) return failResult('bad-request', 'sortBy 仅支持 memory/cpu/pid/name');
      const limit = parsePositiveIntParam(url.searchParams.get('limit'), 1000);
      const search = url.searchParams.get('search') ?? undefined;
      const items = await manager.listProcesses({
        sortBy: parsedSort?.data,
        limit,
        search,
      });
      return okResult({ ok: true, items });
    }
    if (rest === 'manager/processes/terminate') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = processTerminateBodySchema.safeParse(parsed.value);
      if (!checked.success) return failResult('bad-request', 'pid 必须为正整数');
      return okResult(await manager.terminateProcess(checked.data.pid));
    }
    if (rest === 'manager/processes/locate') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = processLocateBodySchema.safeParse(parsed.value);
      if (!checked.success) return failResult('bad-request', 'exePath 不能为空');
      return okResult(await manager.locateProcess(checked.data.exePath));
    }
    if (rest === 'manager/startup') {
      if (method !== 'GET') return methodNotAllowed();
      try {
        return okResult({ ok: true, complete: true, items: await manager.listStartupItems() });
      } catch {
        return {
          kind: 'json',
          status: 503,
          obj: {
            ok: false,
            complete: false,
            code: 'read-incomplete',
            message: '登录启动项读取不完整，请检查 Windows 平台、读取权限与恢复记录后刷新。',
          },
        };
      }
    }
    if (rest === 'manager/startup/toggle') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = toggleItemBodySchema.safeParse(parsed.value);
      if (!checked.success)
        return failResult('bad-request', '需要确认具体条目，并提供 id、enabled 和有效的预览 revision');
      return okResult(await manager.toggleStartupItem(checked.data.id, checked.data.enabled, checked.data.revision));
    }
    if (rest === 'manager/context-menu') {
      if (method !== 'GET') return methodNotAllowed();
      try {
        return okResult({ ok: true, complete: true, items: await manager.listContextMenuItems() });
      } catch {
        return {
          kind: 'json',
          status: 503,
          obj: {
            ok: false,
            complete: false,
            code: 'read-incomplete',
            message: '经典右键菜单读取不完整，请检查 Windows 平台、读取权限与恢复记录后刷新。',
          },
        };
      }
    }
    if (rest === 'manager/context-menu/toggle') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = toggleItemBodySchema.safeParse(parsed.value);
      if (!checked.success)
        return failResult('bad-request', '需要确认具体条目，并提供 id、enabled 和有效的预览 revision');
      return okResult(
        await manager.toggleContextMenuItem(checked.data.id, checked.data.enabled, checked.data.revision),
      );
    }
    if (rest === 'manager/quick-action') {
      if (method !== 'POST') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = quickActionBodySchema.safeParse(parsed.value);
      if (!checked.success) return failResult('bad-request', '不支持的快捷操作或参数不合法');
      return okResult(
        await manager.runQuickAction(
          checked.data.action,
          checked.data.delaySeconds !== undefined ? { delaySeconds: checked.data.delaySeconds } : undefined,
        ),
      );
    }
    if (rest === 'manager/focus') {
      if (method === 'GET') return okResult({ ok: true, ...manager.getFocusState() });
      if (method !== 'PUT') return methodNotAllowed();
      const parsed = parseJsonObject(body, false);
      if (!parsed.ok) return parsed.res;
      const checked = focusUpdateBodySchema.safeParse(parsed.value);
      if (!checked.success) return failResult('bad-request', '专注提醒配置参数不合法');
      return okResult({ ok: true, ...manager.updateFocusConfig(checked.data) });
    }

    return { kind: 'json', status: 404, obj: failureBody('bad-request', `unknown manager endpoint: /${rest}`) };
  } catch (error) {
    if (rest.startsWith('manager/cleaner/') && error instanceof TypeError) return cleanerBadRequest(error.message);
    if (rest === 'manager/cleaner/restore') return cleanerBadRequest('目标存在、身份已变化或日志无效，未覆盖原位置。');
    return handleRouteError(error, deps.log);
  }
}
