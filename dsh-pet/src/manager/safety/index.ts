/**
 * 安全护栏模块统一公开出口：路径/进程红线保护、安全回收站与文件整理撤销日志。
 *
 * 只做显式命名再导出，不含业务逻辑。
 * @module dsh-pet/src/manager/safety
 */
export {
  PROTECTED_PROCESS_NAMES,
  checkProtectedPath,
  checkProtectedProcess,
  createPathGuard,
  isPathWithinSandbox,
  isProtectedPath,
  isProtectedProcess,
  normalizeGuardPath,
} from './guard.ts';
export type { PathGuardOptions, PathGuardResult, ProcessGuardOptions, ProcessGuardResult } from './guard.ts';

export {
  DEFAULT_MAX_RECYCLE_ITEMS,
  DEFAULT_RECYCLE_TIMEOUT_MS,
  RECYCLE_TARGET_ENV_VAR,
  moveManyToRecycleBin,
  moveToRecycleBin,
} from './recycle.ts';
export type {
  MoveManyToRecycleBinOptions,
  MoveManyToRecycleBinResult,
  MoveToRecycleBinOptions,
  MoveToRecycleBinResult,
  RecycleCommandExecutor,
  RecycleErrorCode,
  RecycleExecOutput,
  RecycleTargetStat,
} from './recycle.ts';

export {
  DEFAULT_MAX_UNDO_BATCHES,
  UNDO_LOG_VERSION,
  UndoActionSchema,
  UndoBatchSchema,
  UndoLogStore,
  defaultUndoLogPath,
} from './undo-log.ts';
export type {
  RecordUndoBatchInput,
  RollbackBatchOptions,
  RollbackBatchResult,
  RollbackItemResult,
  RollbackItemStatus,
  UndoAction,
  UndoBatch,
  UndoLogStoreOptions,
} from './undo-log.ts';
