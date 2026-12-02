/**
 * 系统控制模块的公开类型与 zod 校验模式定义。
 *
 * 覆盖进程管理、开机启动项管理、Windows 右键菜单管理、日常快捷控制与专注提醒器的共享数据结构。
 * 本文件只声明类型与校验 schema，不含任何系统命令调用或文件 IO。
 * @module dsh-pet/src/manager/control/types
 */
import { z } from 'zod';

/** 系统控制操作的稳定错误码。 */
export type ControlErrorCode =
  | 'access-denied'
  | 'protected-target'
  | 'invalid-argument'
  | 'state-conflict'
  | 'not-found'
  | 'already-disabled'
  | 'already-enabled'
  | 'unsupported-platform'
  | 'unsupported-entry'
  | 'command-failed';

/** 系统控制操作的结构化返回结果。 */
export interface ControlActionResult {
  readonly ok: boolean;
  readonly message: string;
  /** 失败时的稳定错误码，供路由与前端做结构化分支处理。 */
  readonly code?: ControlErrorCode;
  /** 失败原因为缺少管理员权限（如修改 HKLM / HKCR / 公共启动目录）时为 true。 */
  readonly requiresAdmin?: boolean;
}

/** 子进程执行选项；始终使用参数数组传参，禁止经过 shell 拼接。 */
export interface CommandExecOptions {
  /** 附加或覆盖的环境变量，用于向静态 PowerShell 脚本安全传递动态参数。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 超时上限（毫秒）；未指定时使用默认超时。 */
  readonly timeoutMs?: number;
  /** 可选取消信号。 */
  readonly signal?: AbortSignal;
  /** 为 true 时以脱离父进程的方式拉起独立 GUI 程序（如资源管理器、任务管理器）。 */
  readonly detached?: boolean;
}

/** 子进程执行结果。 */
export interface CommandExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** 可注入的安全命令执行器签名（仅接受可执行文件名与参数数组）。 */
export type CommandExecutor = (
  command: string,
  args: readonly string[],
  options?: CommandExecOptions,
) => Promise<CommandExecResult>;

/** 进程列表排序维度。 */
export type ProcessSortBy = 'memory' | 'cpu' | 'pid' | 'name';

/** 进程保护判定回调函数签名。 */
export type ProtectedProcessPredicate = (processName: string, pid?: number) => boolean;

/** 单个运行中进程的快照条目。 */
export interface ProcessItem {
  readonly pid: number;
  readonly name: string;
  /** 内存工作集占用（MB，保留两位小数）。 */
  readonly memoryMb: number;
  /** 累计 CPU 耗时（秒，保留两位小数）。 */
  readonly cpuSeconds: number;
  /** 可执行文件绝对路径；内核进程或无权限读取时为空字符串。 */
  readonly exePath: string;
  /** 主窗口标题；后台无窗口进程为空字符串。 */
  readonly windowTitle: string;
  /** 是否受保护（命中保护名单、PID <= 4 或自身进程）；为 true 时禁止终止。 */
  readonly protected: boolean;
}

/** 精确条目预览；只读项不签发可提交的修订号。 */
interface ControlItemPreview {
  readonly readOnlyReason?: string;
  readonly revision?: string;
}

/** 开机启动项来源分类。 */
export type StartupSource = 'registry-hkcu' | 'registry-hklm' | 'folder-user' | 'folder-common';

/** 开机启动项来源的 zod 校验模式。 */
export const StartupSourceSchema = z.enum(['registry-hkcu', 'registry-hklm', 'folder-user', 'folder-common']);

/** 单个开机启动项条目。 */
export interface StartupItem extends ControlItemPreview {
  readonly fileFingerprint?: string;
  /** 稳定唯一标识（由来源与名称派生，禁用与恢复前后保持不变）。 */
  readonly id: string;
  /** 启动项名称（注册表值名或启动文件夹文件名）。 */
  readonly name: string;
  /** 启动命令或快捷方式目标路径。 */
  readonly command: string;
  /** 启动项来源分类。 */
  readonly source: StartupSource;
  /** 完整注册表键路径或启动文件绝对路径。 */
  readonly location: string;
  /** 当前是否处于启用状态。 */
  readonly enabled: boolean;
  /** 修改该条目是否通常需要管理员权限（HKLM / 公共启动目录为 true）。 */
  readonly requiresAdmin: boolean;
  /** 注册表原始值类型（如 String / ExpandString），仅注册表来源存在。 */
  readonly registryValueType?: string;
  /** 被禁用时的 ISO-8601 时间戳，仅禁用条目存在。 */
  readonly disabledAt?: string;
}

/** Windows 右键菜单分类。 */
export type ContextMenuCategory = 'file' | 'folder' | 'desktop' | 'shellex';

/** 右键菜单注册表机制类型：shell 可能支持静态命令，shellex 仅供查看。 */
export type ContextMenuHandlerKind = 'shell' | 'shellex';

/** 右键菜单所在注册表根键。 */
export type RegistryHive = 'HKCU' | 'HKLM' | 'HKCR';

/** 单个 Windows 右键菜单项条目。 */
export interface ContextMenuItem extends ControlItemPreview {
  readonly scene?: 'file' | 'folder' | 'background';
  readonly owner?: string;
  /** 稳定唯一标识（由完整注册表路径派生）。 */
  readonly id: string;
  /** 菜单展示文案（优先 MUIVerb，其次默认值，最后回退键名）。 */
  readonly label: string;
  /** 注册表子键名。 */
  readonly keyName: string;
  /** 所属场景分类。 */
  readonly category: ContextMenuCategory;
  /** 注册表处理机制（shell 或 shellex）。 */
  readonly handlerKind: ContextMenuHandlerKind;
  /** 所在注册表根键。 */
  readonly hive: RegistryHive;
  /** 完整注册表子键路径（例如 `HKCU\Software\Classes\*\shell\VSCode`）。 */
  readonly registryPath: string;
  /** 关联命令（仅 shell 类存在）或默认 CLSID（仅 shellex 类存在）。 */
  readonly command: string;
  /** 原始 CLSID 值（仅 shellex 类存在，禁用态可能带有 `-` 前缀）。 */
  readonly clsid?: string;
  /** 图标路径（可选）。 */
  readonly icon?: string;
  /** 当前是否启用。 */
  readonly enabled: boolean;
  /** 是否属于系统核心受保护项；为 true 时禁止禁用。 */
  readonly protected: boolean;
  /** 修改该条目是否通常需要管理员权限（HKCR / HKLM 为 true）。 */
  readonly requiresAdmin: boolean;
}

/** 支持的日常快捷操作标识。 */
export type QuickActionId =
  | 'lock-screen'
  | 'schedule-shutdown'
  | 'cancel-shutdown'
  | 'open-taskmgr'
  | 'clear-clipboard'
  | 'open-storage-settings'
  | 'open-apps-settings';

/** 日常快捷操作标识的 zod 校验模式。 */
export const QuickActionIdSchema = z.enum([
  'lock-screen',
  'schedule-shutdown',
  'cancel-shutdown',
  'open-taskmgr',
  'clear-clipboard',
  'open-storage-settings',
  'open-apps-settings',
]);

/** 定时关机最小延时（秒）。 */
export const MIN_SHUTDOWN_DELAY_SECONDS = 60;

/** 定时关机最大延时（秒，24 小时）。 */
export const MAX_SHUTDOWN_DELAY_SECONDS = 86_400;

/** 定时关机参数的 zod 校验模式。 */
export const ScheduleShutdownParamsSchema = z.object({
  delaySeconds: z.number().int().min(MIN_SHUTDOWN_DELAY_SECONDS).max(MAX_SHUTDOWN_DELAY_SECONDS),
});

/** 日常快捷控制可选参数对象。 */
export interface QuickActionParams {
  /** 定时关机倒计时秒数（仅 `schedule-shutdown` 使用，合法范围 60..86400）。 */
  readonly delaySeconds?: number;
}

/** 专注/久坐提醒器默认提示文案。 */
export const DEFAULT_FOCUS_REMINDER_MESSAGE = '已经专注很久啦，起来伸个懒腰、远眺放松一下眼睛吧~';

/** 专注/护眼提醒器配置的 zod 校验模式（唯一真源）。 */
export const FocusReminderConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    intervalMinutes: z.number().int().min(1).max(480).default(45),
    breakMinutes: z.number().int().min(1).max(60).default(5),
    message: z.string().trim().min(1).max(200).default(DEFAULT_FOCUS_REMINDER_MESSAGE),
  })
  .strict();

/** 专注/护眼提醒器配置。 */
export type FocusReminderConfig = Readonly<z.infer<typeof FocusReminderConfigSchema>>;

/** 专注/护眼提醒触发事件载荷。 */
export interface FocusReminderEvent {
  /** 触发时间戳（epoch ms）。 */
  readonly triggeredAt: number;
  /** 本轮实际经过时长（毫秒）。 */
  readonly elapsedMs: number;
  /** 累计触发次数（单调递增）。 */
  readonly triggerCount: number;
  /** 配置的专注间隔（分钟）。 */
  readonly intervalMinutes: number;
  /** 配置的建议休息时长（分钟）。 */
  readonly breakMinutes: number;
  /** 展示给桌宠气泡的提醒文案。 */
  readonly message: string;
}

/** 专注/护眼提醒器运行状态快照。 */
export interface FocusReminderSnapshot {
  readonly config: FocusReminderConfig;
  readonly running: boolean;
  readonly paused: boolean;
  /** 距离下次提醒的剩余时间（毫秒）；未启动时为 0。 */
  readonly remainingMs: number;
  /** 下次计划触发时间戳（epoch ms）；未运行或暂停时为 null。 */
  readonly nextTriggerAt: number | null;
  readonly triggerCount: number;
  /** 最近一次触发时间戳（epoch ms）；从未触发时为 null。 */
  readonly lastTriggeredAt: number | null;
}
