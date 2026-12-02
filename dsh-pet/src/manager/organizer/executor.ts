/**
 * 文件整理安全执行器：二次核验沙箱围栏与系统红线，自动建目录、冲突自动追加安全后缀防覆盖，并输出完整可回滚 UndoAction 清单。
 * dryRun 模式下仅模拟路径分配与冲突后缀，不修改磁盘，返回空 undoActions。
 * @module dsh-pet/src/manager/organizer/executor
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { OrganizeOpType, OrganizePathProtectionChecker, OrganizePlan } from './planner.ts';
import { isWithinSandbox } from './planner.ts';

/** 同名冲突追加安全后缀的最大尝试次数。 */
const MAX_CONFLICT_SUFFIX_ATTEMPTS = 999;

/** 单条可回滚文件操作记录（与 UndoLogStore 严格契约对齐，供持久化与逆序还原）。 */
export interface UndoAction {
  readonly op: OrganizeOpType;
  /** 源路径（mkdir 时省略，move 与 rename 必填）。 */
  readonly from?: string;
  /** 实际落盘的目标路径（含冲突自动追加后缀后的最终路径）。 */
  readonly to: string;
}

/** 单条整理操作的执行状态。 */
export type OrganizeExecutionStatus =
  'applied' | 'dry-run' | 'skipped-exists' | 'skipped-missing' | 'skipped-unsafe' | 'failed';

/** 单条整理操作的执行明细。 */
export interface OrganizeExecutionItem {
  readonly op: OrganizeOpType;
  readonly from?: string;
  readonly requestedTo: string;
  readonly actualTo: string;
  readonly status: OrganizeExecutionStatus;
  /** 是否因目标路径冲突而自动追加了安全后缀。 */
  readonly conflictRenamed: boolean;
  readonly message?: string;
}

/** 整理方案执行的汇总结果。 */
export interface OrganizeExecutionResult {
  readonly rootDir: string;
  readonly dryRun: boolean;
  readonly appliedCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly renamedOnConflictCount: number;
  readonly items: readonly OrganizeExecutionItem[];
  /** 实际已落盘操作的可回滚记录（按执行顺序排列；dryRun 为空数组）。 */
  readonly undoActions: readonly UndoAction[];
  readonly errors: readonly { readonly path: string; readonly message: string }[];
}

/** 执行整理方案的输入参数。 */
export interface ExecuteOrganizePlanOptions {
  /** 经用户确认的文件整理方案。 */
  readonly plan: OrganizePlan;
  /** 沙箱根目录；缺省取 plan.rootDir，执行前对每条操作做二次围栏核验。 */
  readonly rootDir?: string;
  /** 系统红线保护回调；命中路径拒绝执行。 */
  readonly isProtectedPath: OrganizePathProtectionChecker;
  /** 仅预演不实际写盘；缺省 false。 */
  readonly dryRun?: boolean;
  /** 取消信号。 */
  readonly signal?: AbortSignal;
}

/** 规范化路径比较键；Windows 下大小写无关。 */
function pathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 检查路径是否存在于磁盘。 */
async function existsOnDisk(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** 验证路径最近存在祖先的真实路径位于沙箱目录之内，防御符号链接逃逸。 */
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

/** 为冲突目标路径自动追加 ` (1)`、` (2)` 安全后缀，绝不覆盖已有文件。 */
async function resolveConflictFreeTarget(
  requestedPath: string,
  virtualOccupied: ReadonlySet<string>,
  virtualFreed: ReadonlySet<string>,
  dryRun: boolean,
): Promise<{ readonly path: string; readonly renamed: boolean }> {
  const isTaken = async (candidate: string): Promise<boolean> => {
    const key = pathKey(candidate);
    if (virtualOccupied.has(key)) return true;
    if (dryRun && virtualFreed.has(key)) return false;
    return existsOnDisk(candidate);
  };

  if (!(await isTaken(requestedPath))) {
    return { path: requestedPath, renamed: false };
  }

  const parsed = path.parse(requestedPath);
  for (let index = 1; index <= MAX_CONFLICT_SUFFIX_ATTEMPTS; index += 1) {
    const candidateName = parsed.ext ? `${parsed.name} (${index})${parsed.ext}` : `${parsed.base} (${index})`;
    const candidatePath = path.join(parsed.dir, candidateName);
    if (!(await isTaken(candidatePath))) {
      return { path: candidatePath, renamed: true };
    }
  }
  throw new Error(
    dryRun
      ? `预演目标冲突次数过多，无法为 ${requestedPath} 分配唯一后缀`
      : `目标冲突次数过多，无法为 ${requestedPath} 分配唯一后缀`,
  );
}

/** 逐层创建位于沙箱内尚未存在的目录，返回本次新建的目录列表（从浅到深）以便精确回滚。 */
async function ensureDirectoryChain(
  targetDir: string,
  rootDir: string,
  isProtectedPath: OrganizePathProtectionChecker,
): Promise<string[]> {
  const missingDirs: string[] = [];
  let current = path.resolve(targetDir);
  while (isWithinSandbox(rootDir, current, false) && !(await existsOnDisk(current))) {
    if (isProtectedPath(current)) {
      throw new Error(`目录创建命中系统保护红线：${current}`);
    }
    missingDirs.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  missingDirs.reverse();
  const created: string[] = [];
  for (const dir of missingDirs) {
    await fs.mkdir(dir);
    created.push(dir);
  }
  return created;
}

/** 移动或重命名路径，遇到跨分区 EXDEV 时对文件执行安全复制+移除。 */
async function moveEntrySafely(fromPath: string, toPath: string): Promise<void> {
  try {
    await fs.rename(fromPath, toPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
      throw error;
    }
    const stat = await fs.lstat(fromPath);
    if (stat.isDirectory()) {
      await fs.cp(fromPath, toPath, { recursive: true, errorOnExist: true, force: false });
      await fs.rm(fromPath, { recursive: true, force: false });
      return;
    }
    await fs.copyFile(fromPath, toPath, fs.constants.COPYFILE_EXCL);
    await fs.unlink(fromPath);
  }
}

/**
 * 执行经过用户确认的文件整理方案：二次校验沙箱与红线、自动建目录、冲突追加安全后缀并记录完整 UndoAction。
 *
 * @param options - 整理方案、沙箱根目录、保护回调与 dryRun 开关。
 * @returns 包含执行明细、冲突重命名计数与可回滚 UndoAction[] 的结果。
 */
export async function executeOrganizePlan(options: ExecuteOrganizePlanOptions): Promise<OrganizeExecutionResult> {
  const rootDir = path.resolve(options.rootDir ?? options.plan.rootDir);
  const dryRun = options.dryRun ?? false;
  let realRootDir = rootDir;
  try {
    realRootDir = await fs.realpath(rootDir);
  } catch {
    // 根目录尚未落盘时沿用规范化路径
  }

  const items: OrganizeExecutionItem[] = [];
  const undoActions: UndoAction[] = [];
  const errors: { readonly path: string; readonly message: string }[] = [];
  const virtualOccupied = new Set<string>();
  const virtualFreed = new Set<string>();
  let appliedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let renamedOnConflictCount = 0;

  for (const op of options.plan.operations) {
    if (options.signal?.aborted) break;

    const requestedTo = path.isAbsolute(op.to) ? path.resolve(op.to) : path.resolve(rootDir, op.to);
    const resolvedFrom = op.from
      ? path.isAbsolute(op.from)
        ? path.resolve(op.from)
        : path.resolve(rootDir, op.from)
      : undefined;

    // 防御式二次校验：绝不信任外部传入或可能被篡改的 plan 对象
    const toInside = isWithinSandbox(rootDir, requestedTo, false);
    const fromInside = resolvedFrom ? isWithinSandbox(rootDir, resolvedFrom, false) : true;
    const realToInside = toInside ? await isRealpathInsideSandbox(realRootDir, requestedTo) : false;
    const realFromInside =
      fromInside && resolvedFrom ? await isRealpathInsideSandbox(realRootDir, resolvedFrom) : fromInside;
    const isProtected =
      options.isProtectedPath(requestedTo) || Boolean(resolvedFrom && options.isProtectedPath(resolvedFrom));

    const isSelfOrNestedMove =
      Boolean(resolvedFrom) &&
      (pathKey(resolvedFrom!) === pathKey(requestedTo) || isWithinSandbox(resolvedFrom!, requestedTo, false));

    if (!toInside || !fromInside || !realToInside || !realFromInside || isProtected || isSelfOrNestedMove) {
      skippedCount += 1;
      items.push({
        op: op.op,
        ...(resolvedFrom ? { from: resolvedFrom } : {}),
        requestedTo,
        actualTo: requestedTo,
        status: 'skipped-unsafe',
        conflictRenamed: false,
        message: isProtected
          ? '命中系统红线保护，已拒绝执行'
          : isSelfOrNestedMove
            ? '目标路径不能与源路径相同或位于源目录内部，已拒绝执行'
            : '路径越出 rootDir 沙箱范围，已拒绝执行',
      });
      continue;
    }

    if (op.op === 'mkdir') {
      const exists = virtualOccupied.has(pathKey(requestedTo)) || (await existsOnDisk(requestedTo));
      if (exists) {
        skippedCount += 1;
        items.push({
          op: 'mkdir',
          requestedTo,
          actualTo: requestedTo,
          status: 'skipped-exists',
          conflictRenamed: false,
          message: '目标目录已存在，已跳过',
        });
        continue;
      }
      if (dryRun) {
        virtualOccupied.add(pathKey(requestedTo));
        appliedCount += 1;
        items.push({
          op: 'mkdir',
          requestedTo,
          actualTo: requestedTo,
          status: 'dry-run',
          conflictRenamed: false,
        });
        continue;
      }
      try {
        const createdDirs = await ensureDirectoryChain(requestedTo, rootDir, options.isProtectedPath);
        for (const created of createdDirs) {
          undoActions.push({ op: 'mkdir', to: created });
        }
        appliedCount += 1;
        items.push({
          op: 'mkdir',
          requestedTo,
          actualTo: requestedTo,
          status: 'applied',
          conflictRenamed: false,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failedCount += 1;
        errors.push({ path: requestedTo, message });
        items.push({
          op: 'mkdir',
          requestedTo,
          actualTo: requestedTo,
          status: 'failed',
          conflictRenamed: false,
          message,
        });
      }
      continue;
    }

    if (!resolvedFrom) {
      skippedCount += 1;
      items.push({
        op: op.op,
        requestedTo,
        actualTo: requestedTo,
        status: 'skipped-missing',
        conflictRenamed: false,
        message: '缺少源路径，已跳过',
      });
      continue;
    }

    const fromKey = pathKey(resolvedFrom);
    const sourceAvailable =
      !virtualFreed.has(fromKey) && (virtualOccupied.has(fromKey) || (await existsOnDisk(resolvedFrom)));
    if (!sourceAvailable) {
      skippedCount += 1;
      items.push({
        op: op.op,
        from: resolvedFrom,
        requestedTo,
        actualTo: requestedTo,
        status: 'skipped-missing',
        conflictRenamed: false,
        message: '源路径不存在，已跳过',
      });
      continue;
    }

    try {
      const resolvedTarget = await resolveConflictFreeTarget(requestedTo, virtualOccupied, virtualFreed, dryRun);
      if (!isWithinSandbox(rootDir, resolvedTarget.path, false) || options.isProtectedPath(resolvedTarget.path)) {
        skippedCount += 1;
        items.push({
          op: op.op,
          from: resolvedFrom,
          requestedTo,
          actualTo: resolvedTarget.path,
          status: 'skipped-unsafe',
          conflictRenamed: resolvedTarget.renamed,
          message: '冲突重命名后目标路径不满足安全校验，已跳过',
        });
        continue;
      }

      if (dryRun) {
        virtualFreed.add(fromKey);
        virtualOccupied.add(pathKey(resolvedTarget.path));
        appliedCount += 1;
        if (resolvedTarget.renamed) renamedOnConflictCount += 1;
        items.push({
          op: op.op,
          from: resolvedFrom,
          requestedTo,
          actualTo: resolvedTarget.path,
          status: 'dry-run',
          conflictRenamed: resolvedTarget.renamed,
        });
        continue;
      }

      const parentDir = path.dirname(resolvedTarget.path);
      const createdDirs = await ensureDirectoryChain(parentDir, rootDir, options.isProtectedPath);
      for (const created of createdDirs) {
        undoActions.push({ op: 'mkdir', to: created });
      }

      await moveEntrySafely(resolvedFrom, resolvedTarget.path);
      undoActions.push({
        op: op.op,
        from: resolvedFrom,
        to: resolvedTarget.path,
      });

      appliedCount += 1;
      if (resolvedTarget.renamed) renamedOnConflictCount += 1;
      items.push({
        op: op.op,
        from: resolvedFrom,
        requestedTo,
        actualTo: resolvedTarget.path,
        status: 'applied',
        conflictRenamed: resolvedTarget.renamed,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failedCount += 1;
      errors.push({ path: resolvedFrom, message });
      items.push({
        op: op.op,
        from: resolvedFrom,
        requestedTo,
        actualTo: requestedTo,
        status: 'failed',
        conflictRenamed: false,
        message,
      });
    }
  }

  return {
    rootDir,
    dryRun,
    appliedCount,
    skippedCount,
    failedCount,
    renamedOnConflictCount,
    items,
    undoActions,
    errors,
  };
}
