/**
 * 系统控制模块统一公开出口。
 *
 * 仅做命名再导出（禁止 `export *`），汇总进程管理、开机启动项管理、Windows 右键菜单管理、
 * 日常快捷控制与专注/护眼提醒服务的全部公开符号与类型。
 * @module dsh-pet/src/manager/control
 */
export {
  DEFAULT_COMMAND_TIMEOUT_MS,
  POWERSHELL_BASE_ARGS,
  defaultCommandExecutor,
  isAccessDeniedFsError,
  isAccessDeniedOutput,
  resolveDefaultControlConfigDir,
} from './command-runner.ts';
export {
  CONTEXT_MENU_SCAN_LOCATIONS,
  DISABLED_CONTEXT_MENU_FILENAME,
  PROTECTED_CONTEXT_MENU_KEYS,
  buildContextMenuItemId,
  disableContextMenuItem,
  enableContextMenuItem,
  isProtectedContextMenuKey,
  listContextMenuItems,
  parseShellContextMenuOutput,
  parseShellexContextMenuOutput,
  readDisabledContextMenuBackups,
} from './context-menu.ts';
export type {
  ContextMenuControlOptions,
  ContextMenuScanLocation,
  DisabledContextMenuRecord,
  ParsedShellContextMenuEntry,
  ParsedShellexContextMenuEntry,
  ProtectedContextMenuPredicate,
} from './context-menu.ts';
export {
  BUILTIN_PROTECTED_PROCESS_NAMES,
  isProtectedProcessEntry,
  listProcesses,
  openProcessLocation,
  parsePosixProcessOutput,
  parseWindowsProcessOutput,
  terminateProcess,
} from './processes.ts';
export type {
  FileStatChecker,
  ListProcessesOptions,
  OpenProcessLocationOptions,
  TerminateProcessOptions,
} from './processes.ts';
export {
  DEFAULT_FOCUS_REMINDER_CONFIG,
  FocusReminderService,
  QUICK_ACTION_IDS,
  runQuickAction,
} from './quick-actions.ts';
export type {
  FocusReminderListener,
  FocusReminderServiceOptions,
  FocusTimerHandle,
  RunQuickActionOptions,
} from './quick-actions.ts';
export {
  DISABLED_STARTUP_FILENAME,
  STARTUP_REGISTRY_SOURCES,
  STARTUP_RUN_SUBKEY,
  buildStartupItemId,
  disableStartupItem,
  enableStartupItem,
  listStartupItems,
  parseStartupRegistryOutput,
  readDisabledStartupBackups,
  resolveStartupFolders,
} from './startup.ts';
export type { DisabledStartupRecord, ParsedStartupRegistryEntry, StartupControlOptions } from './startup.ts';
export {
  DEFAULT_FOCUS_REMINDER_MESSAGE,
  FocusReminderConfigSchema,
  MAX_SHUTDOWN_DELAY_SECONDS,
  MIN_SHUTDOWN_DELAY_SECONDS,
  QuickActionIdSchema,
  ScheduleShutdownParamsSchema,
  StartupSourceSchema,
} from './types.ts';
export type {
  CommandExecOptions,
  CommandExecResult,
  CommandExecutor,
  ContextMenuCategory,
  ContextMenuHandlerKind,
  ContextMenuItem,
  ControlActionResult,
  ControlErrorCode,
  FocusReminderConfig,
  FocusReminderEvent,
  FocusReminderSnapshot,
  ProcessItem,
  ProcessSortBy,
  ProtectedProcessPredicate,
  QuickActionId,
  QuickActionParams,
  RegistryHive,
  StartupItem,
  StartupSource,
} from './types.ts';
