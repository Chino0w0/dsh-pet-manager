/**
 * 文件整理撤销日志存储（UndoLogStore）：持久化记录整理批次并支持逆序安全回滚。
 *
 * 只记录可逆文件操作（mkdir / move / rename）与回滚状态，不执行清理删除；
 * 必须始终成立：回滚严格按逆序执行，目标位置冲突时默认拒绝覆盖并返回逐项明细；
 * 日志落盘采用临时文件原子替换并串行化写入，防止并发写损坏历史。
 * @module dsh-pet/src/manager/safety/undo-log
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import { isProtectedPath as defaultIsProtectedPath } from './guard.ts';

/** 持久化撤销日志格式版本号。 */
export const UNDO_LOG_VERSION = 1;

/** 默认保留的最大历史批次数，避免日志文件无限膨胀。 */
export const DEFAULT_MAX_UNDO_BATCHES = 100;

/** 单条可撤销操作 schema。 */
export const UndoActionSchema = z
  .object({
    op: z.enum(['mkdir', 'move', 'rename']),
    /** 原路径：`move` 与 `rename` 必填，`mkdir` 省略。 */
    from: z.string().min(1).optional(),
    /** 目标路径。 */
    to: z.string().min(1),
  })
  .strict()
  .refine((action) => action.op === 'mkdir' || (typeof action.from === 'string' && action.from.length > 0), {
    message: 'move 与 rename 操作必须提供非空 from 路径。',
  });

/** 单次整理批次 schema。 */
export const UndoBatchSchema = z
  .object({
    id: z.string().min(1),
    createdAt: z.string().min(1),
    rootDir: z.string().min(1),
    summary: z.string(),
    status: z.enum(['applied', 'rolled-back', 'partial-rollback']),
    rolledBackAt: z.string().optional(),
    actions: z.array(UndoActionSchema),
  })
  .strict();

/** 磁盘 JSON 文件结构 schema。 */
const UndoLogFileSchema = z
  .object({
    version: z.literal(UNDO_LOG_VERSION),
    batches: z.array(UndoBatchSchema),
  })
  .strict();

/** 单条可撤销操作类型。 */
export type UndoAction = z.infer<typeof UndoActionSchema>;
/** 单次整理批次记录类型。 */
export type UndoBatch = z.infer<typeof UndoBatchSchema>;

/** 记录新批次的入参。 */
export interface RecordUndoBatchInput {
  readonly rootDir: string;
  readonly summary: string;
  readonly actions: readonly UndoAction[];
}

/** 回滚选项。 */
export interface RollbackBatchOptions {
  /** 目标路径已存在时的处理策略：默认 `skip` 拒绝覆盖；`rename` 自动改名旁落恢复。 */
  readonly conflictStrategy?: 'skip' | 'rename';
  /** 仅预检逆序回滚结果，不修改磁盘文件也不变更批次状态。 */
  readonly dryRun?: boolean;
}

/** 单条操作回滚状态。 */
export type RollbackItemStatus =
  | 'restored'
  | 'removed-dir'
  | 'skipped-conflict'
  | 'skipped-missing'
  | 'skipped-non-empty'
  | 'skipped-protected'
  | 'failed';

/** 单条操作回滚明细。 */
export interface RollbackItemResult {
  /** 在原批次 `actions` 中的原始索引。 */
  readonly index: number;
  readonly action: UndoAction;
  readonly status: RollbackItemStatus;
  /** 若采用 `rename` 冲突策略，记录实际恢复落盘的新路径。 */
  readonly restoredTo?: string;
  readonly message: string;
}

/** 整批次逆序回滚汇总结果。 */
export interface RollbackBatchResult {
  readonly ok: boolean;
  readonly batchId: string;
  readonly status: 'rolled-back' | 'partial-rollback' | 'not-found' | 'already-rolled-back';
  readonly dryRun: boolean;
  readonly restoredCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly items: readonly RollbackItemResult[];
  readonly message: string;
}

/** `UndoLogStore` 构造选项。 */
export interface UndoLogStoreOptions {
  /** 最多保留的历史批次数，默认 100。 */
  readonly maxBatches?: number;
  /** 可注入时钟，便于测试断言时间戳。 */
  readonly now?: () => Date;
  /** 可注入批次 ID 生成器，便于测试。 */
  readonly generateId?: () => string;
  /** 可注入的路径红线保护函数，默认使用内置 `isProtectedPath`。 */
  readonly isProtectedPath?: (targetPath: string) => boolean;
}

/** 计算默认的撤销日志路径（`$DSH_HOME/dsh-pet/manager-undo-log.json`）。 */
export function defaultUndoLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim();
  const baseHome = configured || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  return join(baseHome, 'dsh-pet', 'manager-undo-log.json');
}

/** 判断目标路径在文件系统上是否存在（不跟随符号链接）。 */
async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

/** 为冲突恢复生成不覆盖现有文件的同目录旁落路径。 */
async function resolveConflictFreeTarget(desiredPath: string): Promise<string> {
  const dir = dirname(desiredPath);
  const ext = extname(desiredPath);
  const stem = basename(desiredPath, ext);
  for (let index = 1; index <= 1000; index += 1) {
    const candidate = join(dir, `${stem}.restored-${index}${ext}`);
    if (!(await pathExists(candidate))) return candidate;
  }
  return join(dir, `${stem}.restored-${randomUUID().slice(0, 8)}${ext}`);
}

/** 回滚单条 move / rename 操作。 */
async function rollbackMoveOrRename(
  index: number,
  action: UndoAction,
  options: Required<RollbackBatchOptions>,
): Promise<RollbackItemResult> {
  const originalFrom = action.from;
  if (!originalFrom) {
    return { index, action, status: 'failed', message: '缺少原路径 from，无法回滚。' };
  }
  if (originalFrom === action.to) {
    return { index, action, status: 'restored', restoredTo: originalFrom, message: '原路径与目标路径一致，无需移动。' };
  }
  if (!(await pathExists(action.to))) {
    return { index, action, status: 'skipped-missing', message: `当前路径不存在，已跳过：${action.to}` };
  }

  let destination = originalFrom;
  if (await pathExists(originalFrom)) {
    if (options.conflictStrategy === 'skip') {
      return {
        index,
        action,
        status: 'skipped-conflict',
        message: `原位置已存在同名条目，为防止覆盖已拒绝还原：${originalFrom}`,
      };
    }
    destination = await resolveConflictFreeTarget(originalFrom);
  }

  if (options.dryRun) {
    return {
      index,
      action,
      status: 'restored',
      restoredTo: destination,
      message: `预检可还原至：${destination}`,
    };
  }

  try {
    await mkdir(dirname(destination), { recursive: true });
    await rename(action.to, destination);
    return {
      index,
      action,
      status: 'restored',
      restoredTo: destination,
      message: destination === originalFrom ? '已还原至原位置。' : `原位置冲突，已安全还原至：${destination}`,
    };
  } catch (error) {
    return {
      index,
      action,
      status: 'failed',
      message: `还原失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 回滚单条 mkdir 操作：仅当目录存在、非符号链接且为空时才移除。 */
async function rollbackMkdir(index: number, action: UndoAction, dryRun: boolean): Promise<RollbackItemResult> {
  try {
    const info = await lstat(action.to);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      return { index, action, status: 'skipped-non-empty', message: '目标不再是普通目录，已跳过移除。' };
    }
    const entries = await readdir(action.to);
    if (entries.length > 0) {
      return { index, action, status: 'skipped-non-empty', message: '目录非空，已保留以防误删用户文件。' };
    }
    if (!dryRun) {
      await rmdir(action.to);
    }
    return {
      index,
      action,
      status: 'removed-dir',
      message: dryRun ? '预检可移除空目录。' : '已移除整理时新建的空目录。',
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { index, action, status: 'skipped-missing', message: '目录已不存在，无需移除。' };
    }
    return {
      index,
      action,
      status: 'failed',
      message: `移除目录失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 文件整理撤销日志持久化存储。 */
export class UndoLogStore {
  // 类字段一律 declare + 构造器赋值，避免 es2020 打包产物引入未声明的 @oxc-project/runtime helper。
  /** 持久化 JSON 文件路径。 */
  declare readonly filePath: string;
  declare private readonly maxBatches: number;
  declare private readonly now: () => Date;
  declare private readonly generateId: () => string;
  declare private readonly isProtectedPath: (targetPath: string) => boolean;
  /** 串行化写入队列，避免并发修改丢失批次记录。 */
  declare private writeQueue: Promise<unknown>;

  constructor(filePath: string = defaultUndoLogPath(), options: UndoLogStoreOptions = {}) {
    this.filePath = filePath;
    this.maxBatches = Math.max(1, options.maxBatches ?? DEFAULT_MAX_UNDO_BATCHES);
    this.now = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? (() => `batch-${randomUUID()}`);
    this.isProtectedPath = options.isProtectedPath ?? ((target) => defaultIsProtectedPath(target));
    this.writeQueue = Promise.resolve();
  }

  /** 将写操作排入单飞队列，确保同一存储实例串行落盘。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** 读取并校验持久化批次列表，文件不存在时返回空数组。 */
  private async readBatches(): Promise<UndoBatch[]> {
    let rawText: string;
    try {
      rawText = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw error;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText) as unknown;
    } catch {
      throw new Error('Malformed undo log JSON.');
    }
    const validated = UndoLogFileSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error('Invalid undo log format.');
    }
    return validated.data.batches;
  }

  /** 原子写入持久化文件（先写临时文件再 rename）。 */
  private async writeBatches(batches: readonly UndoBatch[]): Promise<void> {
    const parentDir = dirname(this.filePath);
    await mkdir(parentDir, { recursive: true, mode: 0o700 });
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    const payload = `${JSON.stringify({ version: UNDO_LOG_VERSION, batches }, null, 2)}\n`;
    try {
      await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(tempPath, this.filePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  /**
   * 记录一条新的文件整理批次并持久化到 JSON 文件。
   *
   * @param input - 批次根目录、摘要与已执行的有序操作清单。
   * @returns 生成并落盘后的批次对象。
   */
  recordBatch(input: RecordUndoBatchInput): Promise<UndoBatch> {
    return this.enqueue(async () => {
      const actions = z.array(UndoActionSchema).parse(input.actions);
      const batch: UndoBatch = UndoBatchSchema.parse({
        id: this.generateId(),
        createdAt: this.now().toISOString(),
        rootDir: input.rootDir,
        summary: input.summary,
        status: 'applied',
        actions,
      });
      const existing = await this.readBatches();
      const next = [batch, ...existing].slice(0, this.maxBatches);
      await this.writeBatches(next);
      return batch;
    });
  }

  /** 按最新优先顺序列出已记录的整理批次。 */
  async listBatches(limit?: number): Promise<UndoBatch[]> {
    await this.writeQueue;
    const batches = await this.readBatches();
    const sliced = typeof limit === 'number' && limit >= 0 ? batches.slice(0, limit) : batches;
    return sliced.map((batch) => ({
      ...batch,
      actions: batch.actions.map((action) => ({ ...action })),
    }));
  }

  /**
   * 按批次 ID 查询单条记录。
   *
   * @param batchId - 批次唯一标识。
   * @returns 命中的批次对象，不存在时返回 `undefined`。
   */
  async getBatch(batchId: string): Promise<UndoBatch | undefined> {
    await this.writeQueue;
    const batches = await this.readBatches();
    const found = batches.find((batch) => batch.id === batchId);
    if (!found) return undefined;
    return {
      ...found,
      actions: found.actions.map((action) => ({ ...action })),
    };
  }

  /**
   * 按严格逆序回滚指定批次的文件整理操作。
   *
   * @param batchId - 要撤销的批次 ID。
   * @param options - 冲突策略（默认拒绝覆盖）与 dry-run 开关。
   * @returns 含逐项明细与计数统计的回滚结果。
   */
  rollbackBatch(batchId: string, options: RollbackBatchOptions = {}): Promise<RollbackBatchResult> {
    const resolvedOptions: Required<RollbackBatchOptions> = {
      conflictStrategy: options.conflictStrategy ?? 'skip',
      dryRun: options.dryRun === true,
    };

    return this.enqueue(async () => {
      const batches = await this.readBatches();
      const targetIndex = batches.findIndex((batch) => batch.id === batchId);
      if (targetIndex === -1) {
        return {
          ok: false,
          batchId,
          status: 'not-found',
          dryRun: resolvedOptions.dryRun,
          restoredCount: 0,
          skippedCount: 0,
          failedCount: 0,
          items: [],
          message: `未找到撤销批次：${batchId}`,
        };
      }

      const batch = batches[targetIndex];
      if (batch.status === 'rolled-back') {
        return {
          ok: false,
          batchId,
          status: 'already-rolled-back',
          dryRun: resolvedOptions.dryRun,
          restoredCount: 0,
          skippedCount: 0,
          failedCount: 0,
          items: [],
          message: `批次 ${batchId} 已完成回滚，无需重复撤销。`,
        };
      }

      const items: RollbackItemResult[] = [];
      let restoredCount = 0;
      let skippedCount = 0;
      let failedCount = 0;

      // 必须按逆序还原：后移入的文件先移出，目录才能变空并被安全清理。
      for (let i = batch.actions.length - 1; i >= 0; i -= 1) {
        const action = batch.actions[i];
        const protectedHit =
          this.isProtectedPath(action.to) || (action.from !== undefined && this.isProtectedPath(action.from));
        let itemResult: RollbackItemResult;
        if (protectedHit) {
          itemResult = {
            index: i,
            action,
            status: 'skipped-protected',
            message: '操作涉及受保护路径红线，已拒绝回滚。',
          };
        } else if (action.op === 'mkdir') {
          itemResult = await rollbackMkdir(i, action, resolvedOptions.dryRun);
        } else {
          itemResult = await rollbackMoveOrRename(i, action, resolvedOptions);
        }
        items.push(itemResult);
        if (itemResult.status === 'restored' || itemResult.status === 'removed-dir') {
          restoredCount += 1;
        } else if (itemResult.status === 'failed') {
          failedCount += 1;
        } else {
          skippedCount += 1;
        }
      }

      const nextStatus: 'rolled-back' | 'partial-rollback' =
        skippedCount === 0 && failedCount === 0 ? 'rolled-back' : 'partial-rollback';

      if (!resolvedOptions.dryRun) {
        const updatedBatch: UndoBatch = {
          ...batch,
          status: nextStatus,
          rolledBackAt: this.now().toISOString(),
        };
        const nextBatches = [...batches];
        nextBatches[targetIndex] = updatedBatch;
        await this.writeBatches(nextBatches);
      }

      const ok = nextStatus === 'rolled-back';
      return {
        ok,
        batchId,
        status: nextStatus,
        dryRun: resolvedOptions.dryRun,
        restoredCount,
        skippedCount,
        failedCount,
        items,
        message: ok
          ? `已逆序还原全部 ${restoredCount} 项操作。`
          : `部分还原完成：成功 ${restoredCount}，跳过 ${skippedCount}，失败 ${failedCount}。`,
      };
    });
  }
}
