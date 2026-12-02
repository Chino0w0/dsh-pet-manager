/**
 * 电脑管家总装配工厂：以配置存储为单一真源，统一装配监控、清理、文件整理、系统控制与 AI Skills 能力。
 *
 * 负责跨子模块依赖注入、状态联动与资源释放（`dispose()`）；不直接处理 HTTP 协议解析（归 host/routes/manager）。
 * 必须始终成立：对外配置一律脱敏（隐藏 `apiKey`）；删除操作仅走回收站且受红线保护；`dispose()` 后所有定时循环完全停止。
 * @module dsh-pet/src/manager
 */
import { randomUUID } from 'node:crypto';
import { listLargeCandidates, type LargeFileRequest } from './discovery/large-index.ts';
import { createSpaceService, type ManagerSpace } from './space/index.ts';
import { dirname, join } from 'node:path';
import { createOrganizerDisclosures, type OrganizerDisclosure } from './organizer/disclosure.ts';
import {
  DEFAULT_MANAGER_CONFIG,
  createManagerConfigStore,
  defaultManagerConfigPath,
  toPublicManagerConfig,
  type ManagerConfig,
  type ManagerConfigStore,
  type PublicManagerConfig,
} from './config.ts';
import {
  SystemMonitorService,
  PetMonitorLinkage,
  computeHealthReport,
  type CollectorDeps,
  type HealthReport,
  type MonitorOptions,
  type PetLinkageDirective,
  type SystemSnapshot,
} from './monitor/index.ts';
import {
  buildCleanupHotspots,
  createCleanupSession,
  createCleanupQuarantine,
  type CleanupSelection,
  type CleanupConfirmation,
  type CleanupPreview,
  type JunkScanTarget,
  inspectCleanupBucket,
  runStagedCleanupAgent,
  scanJunk,
  type AiCleanupPlan,
  type CleanupAgeFilter,
  type CleanupAgentJobState,
  type CleanupAgentStep,
  type CleanupBucketAdvice,
  type CleanupExecutionResult,
  type CleanupHotspotIndex,
  type CleanupHotspotOverview,
  type InspectCleanupBucketOptions,
  type InspectCleanupBucketResult,
  type JunkCategory,
  type JunkScanReport,
} from './cleaner/index.ts';
import {
  EverythingClient,
  executeOrganizePlan,
  inspectDocuments,
  type DirectorySummary,
  type EverythingBackend,
  type EverythingCliExecutor,
  type EverythingEntry,
  type EverythingStatus,
  type InspectedDocument,
  type OrganizeExecutionResult,
  type OrganizePlan,
} from './organizer/index.ts';
import { applyMenuPreview } from './control/context-menu.ts';
import { applyStartupPreview } from './control/startup.ts';
import {
  FocusReminderService,
  listContextMenuItems,
  listProcesses,
  listStartupItems,
  openProcessLocation,
  runQuickAction,
  terminateProcess,
  type CommandExecutor,
  type ContextMenuItem,
  type ControlActionResult,
  type FocusReminderConfig,
  type FocusReminderEvent,
  type FocusReminderSnapshot,
  type ProcessItem,
  type ProcessSortBy,
  type QuickActionId,
  type QuickActionParams,
  type StartupItem,
} from './control/index.ts';
import {
  UndoLogStore,
  defaultUndoLogPath,
  isProtectedPath as guardIsProtectedPath,
  isProtectedProcess as guardIsProtectedProcess,
  type RecycleCommandExecutor,
  type RollbackBatchOptions,
  type RollbackBatchResult,
  type UndoBatch,
} from './safety/index.ts';
import {
  ManagerAiError,
  createManagerAiCaller,
  createSkillLoader,
  type LoadedSkill,
  type ManagerAiCall,
  type SkillSummary,
} from './skills/index.ts';

/** 文档摘要默认最大采样文件数。 */
const MAX_ORGANIZER_INSPECT_FILES = 40;

/** 装配电脑管家服务所需的外部依赖与测试覆写项。 */
export interface ManagerServiceDeps {
  /** 用户数据根目录（如 `$DSH_HOME/dsh-pet`），用于落盘配置、撤销日志与禁用备份。 */
  readonly dataDir?: string;
  /** 自定义管家配置文件路径；缺省落在 `<dataDir>/manager-config.json` 或默认 DSH 路径。 */
  readonly configPath?: string;
  /** 自定义撤销日志文件路径；缺省落在 `<dataDir>/manager-undo-log.json` 或默认 DSH 路径。 */
  readonly undoLogPath?: string;
  /** 内置 Skills 目录覆写（测试用）。 */
  readonly builtinSkillsDir?: string;
  /** 用户覆盖 Skills 目录覆写（测试用）。 */
  readonly userSkillsDir?: string;
  /** `ai.mode === 'inherit'` 时的宿主 LLM 调用回调（接入 DSH Agent / standalone 模型）。 */
  readonly hostCall?: ManagerAiCall;
  /** 当前继承模型的标识，仅供用户核对接收方。 */
  readonly hostModelLabel?: () => string;
  /** 可注入 `fetch`（用于 custom AI 与 Everything HTTP 测试）。 */
  readonly fetch?: typeof globalThis.fetch;
  /** 可注入监控底层探针依赖（测试用）。 */
  readonly monitorDeps?: CollectorDeps;
  /** 可注入回收站命令执行器（测试用）。 */
  readonly recycleExecutor?: RecycleCommandExecutor;
  /** 可信宿主提供的扫描根，仅用于本地隔离测试，不从 HTTP 接收。 */
  readonly cleanerTargets?: readonly JunkScanTarget[];
  /** 仅可注入能按文件身份原子回收的执行器，不降级到按路径回收。 */
  readonly recycleConfirmed?: Parameters<typeof createCleanupSession>[0]['recycle'];
  /** 可注入 Everything `es.exe` 执行器（测试用）。 */
  readonly everythingCliExecutor?: EverythingCliExecutor;
  /** 测试只探测合成 CLI，不查询宿主 PATH。 */
  readonly findEverythingCli?: (signal?: AbortSignal) => Promise<string | null>;
  /** 可注入系统控制命令执行器（测试用）。 */
  readonly controlExecutor?: CommandExecutor;
  /** 隔离测试同时注入两个目录，不使用当前用户环境。 */
  readonly controlStartupFolders?: { userStartupDir: string; commonStartupDir: string };
  readonly controlPlatform?: NodeJS.Platform;
  /** 是否在 `monitor.enabled` 为 true 时立即启动后台监控循环；默认 true。 */
  readonly autoStartMonitor?: boolean;
  /** 监控异常/恢复时的桌宠联动回调。 */
  readonly onPetLinkage?: (directive: PetLinkageDirective) => void;
  /** 专注/久坐提醒触发时的桌宠互动回调。 */
  readonly onFocusRest?: (event: FocusReminderEvent) => void;
}

/** 专注提醒更新动作类型。 */
export type FocusReminderAction = 'start' | 'pause' | 'resume' | 'reset' | 'stop';

/** 专注提醒更新入参。 */
export type FocusReminderUpdateInput = Partial<FocusReminderConfig> & {
  readonly action?: FocusReminderAction;
};

/** 电脑管家统一服务门面。 */
export interface ManagerService {
  readonly space: ManagerSpace;
  getConfig(): ManagerConfig;
  getPublicConfig(): PublicManagerConfig;
  updateConfig(patch: unknown): PublicManagerConfig;
  listSkills(): SkillSummary[];
  loadSkill(name: string): LoadedSkill | undefined;
  getMonitorState(opts?: { readonly refresh?: boolean; readonly signal?: AbortSignal }): Promise<{
    readonly latest: SystemSnapshot | null;
    readonly history: readonly SystemSnapshot[];
    readonly options: MonitorOptions;
  }>;
  getHealthReport(opts?: { readonly refresh?: boolean; readonly signal?: AbortSignal }): Promise<HealthReport>;
  scanCleaner(opts?: {
    readonly categories?: readonly JunkCategory[];
    readonly rootDir?: string;
    readonly minBytes?: number;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  }): Promise<JunkScanReport & { readonly scanId: string }>;
  getLastJunkReport(): JunkScanReport | null;
  getCleanerHotspots(): CleanupHotspotOverview | null;
  inspectCleanerBucket(opts: InspectCleanupBucketOptions): InspectCleanupBucketResult;
  generateCleanupPlan(opts: {
    readonly consentToModel: true;
    readonly userInstruction?: string;
    readonly report?: JunkScanReport;
    readonly maxSteps?: number;
    readonly signal?: AbortSignal;
    readonly onStep?: (step: CleanupAgentStep) => void;
  }): Promise<AiCleanupPlan>;
  startCleanupAgentJob(opts: {
    readonly consentToModel: true;
    readonly userInstruction?: string;
    readonly maxSteps?: number;
  }): CleanupAgentJobState;
  getCleanupAgentJob(jobId: string): CleanupAgentJobState | null;
  previewCleaner(opts: CleanupSelection, signal?: AbortSignal): Promise<CleanupPreview>;
  executeCleaner(opts: CleanupConfirmation, signal?: AbortSignal): Promise<CleanupExecutionResult>;
  listQuarantine(): ReturnType<ReturnType<typeof createCleanupQuarantine>['list']>;
  revealQuarantine(id: string): Promise<void>;
  restoreQuarantine(id: string): Promise<void>;
  listLargeFiles(request: LargeFileRequest): ReturnType<typeof listLargeCandidates>;
  getEverythingStatus(signal?: AbortSignal, dir?: string): Promise<EverythingStatus>;
  searchFiles(opts: {
    readonly query: string;
    readonly dir?: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly mode: EverythingBackend;
    readonly items: readonly EverythingEntry[];
    readonly totalResults: number;
    readonly coverage: import('./discovery/walk.ts').DiscoveryCoverage;
    readonly fallbackReason?: string;
  }>;
  scanOrganizer(opts: {
    readonly rootDir: string;
    readonly inspectDocs?: boolean;
    readonly maxFiles?: number;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly summary: DirectorySummary; readonly docs: readonly InspectedDocument[] }>;
  prepareOrganizerDisclosure(opts: {
    readonly rootDir: string;
    readonly instruction?: string;
    readonly inspectDocs?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<OrganizerDisclosure>;
  generateOrganizerPlan(opts: { readonly disclosureId: string; readonly consentToModel: true }): Promise<OrganizePlan>;
  executeOrganizer(opts: {
    readonly rootDir: string;
    readonly plan: OrganizePlan;
    readonly dryRun?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly result: OrganizeExecutionResult; readonly batchId?: string }>;
  listUndoLogs(limit?: number): Promise<UndoBatch[]>;
  rollbackUndoBatch(batchId: string, opts?: RollbackBatchOptions): Promise<RollbackBatchResult>;
  listProcesses(opts?: {
    readonly sortBy?: ProcessSortBy;
    readonly limit?: number;
    readonly search?: string;
  }): Promise<ProcessItem[]>;
  terminateProcess(pid: number): Promise<ControlActionResult>;
  locateProcess(exePath: string): Promise<ControlActionResult>;
  listStartupItems(): Promise<StartupItem[]>;
  toggleStartupItem(id: string, enabled: boolean, revision: string): Promise<ControlActionResult>;
  listContextMenuItems(): Promise<ContextMenuItem[]>;
  toggleContextMenuItem(id: string, enabled: boolean, revision: string): Promise<ControlActionResult>;
  runQuickAction(action: QuickActionId, params?: QuickActionParams): Promise<ControlActionResult>;
  getFocusState(): { readonly config: FocusReminderConfig; readonly snapshot: FocusReminderSnapshot };
  updateFocusConfig(patch: FocusReminderUpdateInput): {
    readonly config: FocusReminderConfig;
    readonly snapshot: FocusReminderSnapshot;
  };
  dispose(): void;
}

/** 将管家监控配置映射为 `SystemMonitorService` 选项。 */
function toMonitorOptions(cfg: ManagerConfig['monitor']) {
  return {
    enabled: cfg.enabled,
    intervalMs: cfg.intervalMs,
    cpuEnabled: cfg.cpuEnabled,
    memoryEnabled: cfg.memoryEnabled,
    diskEnabled: cfg.diskEnabled,
    networkEnabled: cfg.networkEnabled,
    temperatureEnabled: cfg.temperatureEnabled,
    petLinkageEnabled: cfg.petLinkageEnabled,
    cooldownMs: cfg.cooldownMs,
    thresholds: { ...cfg.thresholds },
  };
}

/** 根据当前配置构造 Everything 检索客户端；禁用 Everything 时降级为纯本地遍历。 */
function buildEverythingClient(
  cfg: ManagerConfig['everything'],
  deps: Pick<ManagerServiceDeps, 'fetch' | 'everythingCliExecutor' | 'findEverythingCli'>,
  isProtectedPath: (path: string) => boolean,
): EverythingClient {
  return new EverythingClient({
    isProtectedPath,
    mode: cfg.enabled ? cfg.mode : 'native',
    httpUrl: cfg.httpUrl.trim() || undefined,
    cliPath: cfg.cliPath.trim() || undefined,
    timeoutMs: cfg.timeoutMs,
    fetchImpl: deps.fetch,
    execCli: deps.everythingCliExecutor,
    findCliPath: deps.findEverythingCli,
  });
}

/**
 * 装配电脑管家总服务实例。
 *
 * @param deps - 数据路径、宿主 LLM 通道、桌宠联动回调及可选测试替身。
 * @returns 包含全部管家业务方法与 `dispose()` 的服务门面。
 */
export function createManagerService(deps: ManagerServiceDeps = {}): ManagerService {
  const configPath =
    deps.configPath ?? (deps.dataDir ? join(deps.dataDir, 'manager-config.json') : defaultManagerConfigPath());
  const undoLogPath =
    deps.undoLogPath ?? (deps.dataDir ? join(deps.dataDir, 'manager-undo-log.json') : defaultUndoLogPath());
  const userSkillsDir = deps.userSkillsDir ?? (deps.dataDir ? join(deps.dataDir, 'skills') : undefined);

  const configStore: ManagerConfigStore = createManagerConfigStore(configPath);
  const initialConfig = configStore.current();

  const isProtectedPath = (targetPath: string): boolean =>
    guardIsProtectedPath(targetPath, {
      extraProtectedPaths: configStore.current().safety.extraProtectedPaths,
    });
  const isProtectedProcess = (processName: string, pid?: number): boolean => guardIsProtectedProcess(processName, pid);

  const space = createSpaceService({
    ledgerPath: join(dirname(configPath), 'manager-space-ledger.json'),
    potentialByDevice: () => cleanupSession.potentialByDevice(),
    protect: isProtectedPath,
  });
  const monitor = new SystemMonitorService(toMonitorOptions(initialConfig.monitor), deps.monitorDeps);
  const linkage = new PetMonitorLinkage({
    petLinkageEnabled: initialConfig.monitor.petLinkageEnabled,
    cooldownMs: initialConfig.monitor.cooldownMs,
    thresholds: initialConfig.monitor.thresholds,
  });
  const detachLinkage = linkage.attach(monitor, (directive) => {
    deps.onPetLinkage?.(directive);
  });
  if (initialConfig.monitor.enabled && deps.autoStartMonitor !== false) {
    monitor.start();
  }

  const skillLoader = createSkillLoader({
    builtinDir: deps.builtinSkillsDir,
    userDir: userSkillsDir,
  });
  const callModel = createManagerAiCaller({
    config: () => configStore.current().ai,
    hostCall: deps.hostCall,
    fetch: deps.fetch,
  });
  const undoLog = new UndoLogStore(undoLogPath, { isProtectedPath });
  const focusReminder = new FocusReminderService({
    onRemind: (event) => {
      deps.onFocusRest?.(event);
    },
  });

  let everythingClient = buildEverythingClient(initialConfig.everything, deps, isProtectedPath);
  let lastJunkReport: JunkScanReport | null = null;
  let lastHotspots: CleanupHotspotIndex | null = null;
  const quarantine = createCleanupQuarantine(join(dirname(configPath), 'cleanup-receipts'), isProtectedPath);
  const cleanupSession = createCleanupSession({
    isProtectedPath,
    maxItems: () => configStore.current().safety.maxCleanupItems,
    action: deps.recycleConfirmed ? 'recycle' : 'quarantine',
    recycle: deps.recycleConfirmed ?? quarantine.move,
  });
  const cleanupAgentJobs = new Map<string, { state: CleanupAgentJobState; controller: AbortController }>();
  let disposed = false;

  const MAX_CLEANUP_JOBS = 10;

  const snapshotAgentJob = (state: CleanupAgentJobState): CleanupAgentJobState => ({
    ...state,
    steps: [...state.steps],
  });

  const pruneCleanupJobs = (): void => {
    if (cleanupAgentJobs.size < MAX_CLEANUP_JOBS) return;
    for (const [id, entry] of cleanupAgentJobs) {
      if (entry.state.status !== 'running') {
        cleanupAgentJobs.delete(id);
        if (cleanupAgentJobs.size < MAX_CLEANUP_JOBS) return;
      }
    }
    const oldest = cleanupAgentJobs.keys().next().value;
    if (oldest) {
      cleanupAgentJobs.get(oldest)?.controller.abort();
      cleanupAgentJobs.delete(oldest);
    }
  };

  const controlBaseOpts = () => ({
    ...deps.controlStartupFolders,
    ...(deps.controlPlatform ? { platform: deps.controlPlatform } : {}),
    ...(deps.dataDir ? { configDir: deps.dataDir } : {}),
    ...(deps.controlExecutor ? { executor: deps.controlExecutor } : {}),
  });

  const disclosures = createOrganizerDisclosures(() => {
    const ai = configStore.current().ai;
    if (ai.mode === 'inherit') return deps.hostModelLabel?.() || '宿主当前模型';
    const endpoint = ai.baseUrl ? new URL(ai.baseUrl) : null;
    return (endpoint ? endpoint.origin + endpoint.pathname : '未配置接口') + ' · ' + (ai.model || '未选择模型');
  });
  const scanOrganizerImpl = async (opts: {
    readonly rootDir: string;
    readonly inspectDocs?: boolean;
    readonly maxFiles?: number;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly summary: DirectorySummary; readonly docs: readonly InspectedDocument[] }> => {
    const trimmedRoot = opts.rootDir.trim();
    if (!trimmedRoot) throw new Error('整理目录 rootDir 不能为空');
    if (isProtectedPath(trimmedRoot)) throw new Error('目标整理目录命中系统安全红线，已拒绝扫描');
    const summary = await everythingClient.summarizeDirectory(trimmedRoot, {
      maxEntries: opts.maxFiles,
      signal: opts.signal,
    });
    if (opts.inspectDocs !== true) {
      return { summary, docs: [] };
    }
    const candidateFiles = summary.representativeFiles
      .filter((entry) => !entry.isDirectory)
      .slice(0, MAX_ORGANIZER_INSPECT_FILES);
    const docs = candidateFiles.length > 0 ? await inspectDocuments(candidateFiles, { signal: opts.signal }) : [];
    return { summary, docs };
  };

  return {
    space,
    getConfig: () => configStore.current(),
    getPublicConfig: () => configStore.publicConfig(),
    updateConfig(patch: unknown): PublicManagerConfig {
      const pub = configStore.update(patch);
      const next = configStore.current();
      monitor.updateOptions(toMonitorOptions(next.monitor));
      linkage.updateOptions({
        petLinkageEnabled: next.monitor.petLinkageEnabled,
        cooldownMs: next.monitor.cooldownMs,
        thresholds: next.monitor.thresholds,
      });
      if (!disposed && next.monitor.enabled && deps.autoStartMonitor !== false && !monitor.isRunning()) {
        monitor.start();
      }
      everythingClient = buildEverythingClient(next.everything, deps, isProtectedPath);
      return pub;
    },

    listSkills: () => skillLoader.listSkills(),
    loadSkill: (name: string) => skillLoader.loadSkill(name),

    async getMonitorState(opts = {}) {
      const currentOptions = monitor.getOptions();
      if (currentOptions.enabled && (opts.refresh === true || monitor.getLatest() === null)) {
        await monitor.sampleNow(opts.signal);
      }
      return {
        latest: monitor.getLatest(),
        history: monitor.getHistory(),
        options: monitor.getOptions(),
      };
    },

    async getHealthReport(opts = {}) {
      const currentOptions = monitor.getOptions();
      let snapshot = monitor.getLatest();
      if (currentOptions.enabled && opts.refresh === true) {
        try {
          snapshot = await monitor.sampleNow(opts.signal);
        } catch {
          // 采样失败时降级沿用最近快照，不阻断体检。
        }
      }
      if (!opts.refresh) return computeHealthReport({ snapshot, checkedAtMs: snapshot?.timestampMs ?? 0 });
      let startupCount: number | undefined;
      let contextMenuCount: number | undefined;
      try {
        const startups = await listStartupItems(controlBaseOpts());
        startupCount = startups.filter((item) => item.enabled).length;
      } catch {
        startupCount = undefined;
      }
      try {
        const menus = await listContextMenuItems(controlBaseOpts());
        contextMenuCount = menus.filter((item) => item.enabled && !item.protected).length;
      } catch {
        contextMenuCount = undefined;
      }
      return computeHealthReport({
        snapshot,
        // 扫描命中的大文件、重复副本与普通缓存并不等于可释放空间。
        startupCount,
        contextMenuCount,
        checkedAtMs: Date.now(),
      });
    },

    async scanCleaner(opts = {}) {
      const scanId = cleanupSession.beginScan();
      lastJunkReport = null;
      lastHotspots = null;
      for (const job of cleanupAgentJobs.values()) job.controller.abort();
      const report = await scanJunk({
        customTargets: deps.cleanerTargets,
        discoverRankedMetadata: (dir, settings) =>
          everythingClient.discoverMetadata(dir, settings, '', 'size-desc', true, 256),
        discoverMetadata: (dir, settings) => everythingClient.discoverMetadata(dir, settings),
        categories: opts.categories,
        largeFilesRootDir: opts.rootDir,
        duplicatesRootDir: opts.rootDir,
        largeFileOptions:
          opts.minBytes !== undefined || opts.limit !== undefined
            ? { minBytes: opts.minBytes, limit: opts.limit, isProtectedPath, signal: opts.signal }
            : undefined,
        duplicateOptions:
          opts.minBytes !== undefined || opts.limit !== undefined
            ? { minBytes: opts.minBytes, maxFiles: opts.limit, isProtectedPath, signal: opts.signal }
            : undefined,
        isProtectedPath,
        signal: opts.signal,
      });
      const hotspots = buildCleanupHotspots(report);
      if (opts.signal?.aborted) throw new TypeError('扫描已取消');
      cleanupSession.publish(scanId, report, hotspots);
      lastJunkReport = report;
      lastHotspots = hotspots;
      return { ...report, scanId };
    },

    getLastJunkReport: () => lastJunkReport,

    getCleanerHotspots: () => (lastHotspots ? lastHotspots.overview : null),

    inspectCleanerBucket(opts) {
      if (!lastHotspots) {
        throw new Error('请先执行垃圾扫描，再下钻审查目录桶');
      }
      return inspectCleanupBucket(lastHotspots, opts);
    },

    async generateCleanupPlan(opts) {
      if (opts.consentToModel !== true) throw new TypeError('缺少单次模型发送同意');
      const usingServerCache = !opts.report;
      const report = opts.report ?? lastJunkReport;
      if (!report) {
        throw new Error('请先执行垃圾扫描，或在请求体中提供扫描报告');
      }
      const hotspots = usingServerCache ? (lastHotspots ?? buildCleanupHotspots(report)) : buildCleanupHotspots(report);
      const skillPrompt = skillLoader.loadSkill('pc-cleanup')?.body;
      const plan = await runStagedCleanupAgent({
        report,
        hotspots,
        skillPrompt,
        callModel,
        userInstruction: opts.userInstruction,
        isProtectedPath,
        maxSteps: opts.maxSteps,
        signal: opts.signal,
        onStep: opts.onStep,
      });
      if (usingServerCache && lastJunkReport === report) {
        lastHotspots = hotspots;
        cleanupSession.restrict(plan);
      }
      return plan;
    },

    startCleanupAgentJob(opts) {
      if (opts.consentToModel !== true) throw new TypeError('缺少单次模型发送同意');
      if (!lastJunkReport) {
        throw new Error('请先执行垃圾扫描，再启动 AI 分步审查');
      }
      const report = lastJunkReport;
      const hotspots = lastHotspots ?? buildCleanupHotspots(report);
      lastHotspots = hotspots;
      pruneCleanupJobs();

      const jobId = randomUUID();
      const now = Date.now();
      const controller = new AbortController();
      const initialState: CleanupAgentJobState = {
        jobId,
        status: 'running',
        startedAtMs: now,
        updatedAtMs: now,
        steps: [],
      };
      const entry = { state: initialState, controller };
      cleanupAgentJobs.set(jobId, entry);

      const skillPrompt = skillLoader.loadSkill('pc-cleanup')?.body;
      void (async () => {
        try {
          const plan = await runStagedCleanupAgent({
            report,
            hotspots,
            skillPrompt,
            callModel,
            userInstruction: opts.userInstruction,
            isProtectedPath,
            maxSteps: opts.maxSteps,
            signal: controller.signal,
            onStep: (step) => {
              entry.state = {
                ...entry.state,
                updatedAtMs: Date.now(),
                steps: [...entry.state.steps, step],
              };
            },
          });
          if (lastJunkReport !== report || controller.signal.aborted) throw new TypeError('扫描已失效');
          cleanupSession.restrict(plan);
          const finishedAt = Date.now();
          entry.state = {
            ...entry.state,
            status: 'completed',
            updatedAtMs: finishedAt,
            finishedAtMs: finishedAt,
            plan,
          };
          if (!disposed && configStore.current().monitor.petLinkageEnabled) {
            deps.onPetLinkage?.({
              kind: 'recovered',
              workState: 'success',
              text: '磁盘热点分步审查完成，可以回电脑管家核对清理啦！',
              metric: 'disk',
              timestampMs: finishedAt,
            });
          }
        } catch (error) {
          const finishedAt = Date.now();
          const message =
            error instanceof ManagerAiError
              ? error.message
              : error instanceof Error
                ? error.message
                : 'AI 分步审查执行失败';
          entry.state = {
            ...entry.state,
            status: 'failed',
            updatedAtMs: finishedAt,
            finishedAtMs: finishedAt,
            error: message,
          };
        }
      })();

      return snapshotAgentJob(entry.state);
    },

    getCleanupAgentJob(jobId: string) {
      const found = cleanupAgentJobs.get(jobId);
      return found ? snapshotAgentJob(found.state) : null;
    },

    previewCleaner: cleanupSession.preview,
    executeCleaner: cleanupSession.execute,
    listQuarantine: quarantine.list,
    restoreQuarantine: quarantine.restore,
    revealQuarantine: quarantine.reveal,

    listLargeFiles: (request) =>
      listLargeCandidates(request, (dir, settings, window) =>
        everythingClient.discoverMetadata(dir, settings, '', 'size-desc', true, window),
      ),
    getEverythingStatus: (signal, dir) => everythingClient.probeStatus(dir, signal),

    async searchFiles(opts) {
      if (!opts.dir?.trim()) throw new TypeError('文件搜索必须显式指定受管根 dir');
      const result = await everythingClient.search(opts.query, {
        rootDir: opts.dir,
        limit: opts.limit,
        signal: opts.signal,
      });
      return {
        mode: result.backend,
        items: result.items,
        totalResults: result.totalResults,
        coverage: result.coverage,
        ...(result.fallbackReason !== undefined ? { fallbackReason: result.fallbackReason } : {}),
      };
    },

    scanOrganizer: scanOrganizerImpl,
    generateOrganizerPlan: (opts) => disclosures.submit(opts.disclosureId, opts.consentToModel),

    async prepareOrganizerDisclosure(opts) {
      const { summary, docs } = await scanOrganizerImpl({
        rootDir: opts.rootDir,
        inspectDocs: opts.inspectDocs,
        signal: opts.signal,
      });
      const skillPrompt = skillLoader.loadSkill('pc-file-organizer')?.body;
      return disclosures.prepare({
        rootDir: opts.rootDir,
        summary,
        docs,
        skillPrompt,
        callModel,
        instruction: opts.instruction,
        isProtectedPath,
      });
    },

    async executeOrganizer(opts) {
      const result = await executeOrganizePlan({
        plan: opts.plan,
        rootDir: opts.rootDir,
        isProtectedPath,
        dryRun: opts.dryRun,
        signal: opts.signal,
      });
      if (!opts.dryRun && result.undoActions.length > 0) {
        const batch = await undoLog.recordBatch({
          rootDir: result.rootDir,
          summary: opts.plan.summary || 'AI 文件整理',
          actions: result.undoActions,
        });
        return { result, batchId: batch.id };
      }
      return { result };
    },

    listUndoLogs: (limit) => undoLog.listBatches(limit),
    rollbackUndoBatch: (batchId, opts) => undoLog.rollbackBatch(batchId, opts),

    listProcesses: (opts = {}) =>
      listProcesses({
        sortBy: opts.sortBy,
        limit: opts.limit,
        search: opts.search,
        isProtectedProcess,
        ...(deps.controlExecutor ? { executor: deps.controlExecutor } : {}),
      }),

    terminateProcess: (pid: number) =>
      terminateProcess(pid, {
        isProtectedProcess,
        ...(deps.controlExecutor ? { executor: deps.controlExecutor } : {}),
      }),

    locateProcess: (exePath: string) =>
      openProcessLocation(exePath, {
        ...(deps.controlExecutor ? { executor: deps.controlExecutor } : {}),
      }),

    listStartupItems: () => listStartupItems(controlBaseOpts()),

    toggleStartupItem: (id, enabled, revision) => applyStartupPreview(id, enabled, revision, controlBaseOpts()),

    listContextMenuItems: () => listContextMenuItems(controlBaseOpts()),

    toggleContextMenuItem: (id, enabled, revision) => applyMenuPreview(id, enabled, revision, controlBaseOpts()),

    runQuickAction: (action: QuickActionId, params?: QuickActionParams) =>
      runQuickAction(action, params, {
        ...(deps.controlExecutor ? { executor: deps.controlExecutor } : {}),
      }),

    getFocusState: () => ({
      config: focusReminder.getConfig(),
      snapshot: focusReminder.getSnapshot(),
    }),

    updateFocusConfig(patch: FocusReminderUpdateInput) {
      const { action, ...configPatch } = patch;
      if (Object.keys(configPatch).length > 0) {
        focusReminder.configure(configPatch);
      }
      if (action === 'start') focusReminder.start();
      else if (action === 'pause') focusReminder.pause();
      else if (action === 'resume') focusReminder.resume();
      else if (action === 'reset') focusReminder.reset();
      else if (action === 'stop') focusReminder.stop();
      return {
        config: focusReminder.getConfig(),
        snapshot: focusReminder.getSnapshot(),
      };
    },

    dispose(): void {
      cleanupSession.beginScan();
      if (disposed) return;
      disposed = true;
      for (const entry of cleanupAgentJobs.values()) {
        entry.controller.abort();
      }
      cleanupAgentJobs.clear();
      disclosures.clear();
      space.dispose();
      detachLinkage();
      monitor.stop();
      focusReminder.dispose();
    },
  };
}

export { DEFAULT_MANAGER_CONFIG, ManagerAiError, toPublicManagerConfig };
export type {
  AiCleanupPlan,
  CleanupAgeFilter,
  CleanupAgentJobState,
  CleanupAgentStep,
  CleanupBucketAdvice,
  CleanupExecutionResult,
  CleanupHotspotOverview,
  ContextMenuItem,
  ControlActionResult,
  DirectorySummary,
  EverythingBackend,
  EverythingEntry,
  EverythingStatus,
  FocusReminderConfig,
  FocusReminderEvent,
  FocusReminderSnapshot,
  HealthReport,
  InspectCleanupBucketOptions,
  InspectCleanupBucketResult,
  InspectedDocument,
  JunkCategory,
  JunkScanReport,
  LoadedSkill,
  ManagerAiCall,
  ManagerConfig,
  MonitorOptions,
  OrganizeExecutionResult,
  OrganizePlan,
  PetLinkageDirective,
  ProcessItem,
  ProcessSortBy,
  PublicManagerConfig,
  QuickActionId,
  QuickActionParams,
  RollbackBatchResult,
  SkillSummary,
  StartupItem,
  SystemSnapshot,
  UndoBatch,
};
