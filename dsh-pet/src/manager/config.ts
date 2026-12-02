/**
 * 电脑管家用户级配置的校验、默认值合并、持久化与脱敏输出。
 *
 * 负责监控开关、Everything 检索、自定义/继承 AI 模型与安全护栏配置的读写；
 * 不负责模型请求（见 skills/ai-runner）或具体扫描/清理执行。
 * 必须始终成立：对外只返回脱敏后的 PublicManagerConfig（隐藏 apiKey，仅暴露 hasApiKey）；
 * 写入采用临时文件原子替换并拒绝符号链接，落盘失败不污染内存状态。
 * @module dsh-pet/src/manager/config
 */
import { randomUUID } from 'node:crypto';
import { loopbackEndpoint } from './discovery/endpoint.ts';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';

/** 配置文件体积上限（字节），防止异常大文件导致内存膨胀。 */
const MAX_CONFIG_BYTES = 131_072;

/** 检查字符串是否含 ASCII 控制字符。 */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0 && code <= 31) || code === 127) return true;
  }
  return false;
}

/** 校验空字符串或干净的 HTTP/HTTPS 端点地址（不含凭据、查询串、片段与空白）。 */
function isSafeHttpEndpoint(value: string): boolean {
  if (value === '') return true;
  if (value !== value.trim() || /[\s\\]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    if (value.includes('?') || value.includes('#')) return false;
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 安全字符串：拒绝控制字符。 */
const safeLineSchema = (maxLength: number) =>
  z
    .string()
    .max(maxLength)
    .refine((value) => !hasControlChar(value), '不能包含控制字符');

/** 凭据字符串：拒绝空白与控制字符，绝不进日志或错误文案。 */
const apiKeySchema = z
  .string()
  .max(4096)
  .refine((value) => !hasControlChar(value) && !/\s/.test(value), 'API Key 格式无效');

/** 监控告警阈值校验 schema。 */
export const MonitorThresholdsSchema = z
  .object({
    /** CPU 占用率告警阈值（百分比，10-100）。 */
    cpuPercent: z.number().min(10).max(100),
    /** 内存占用率告警阈值（百分比，10-100）。 */
    memoryPercent: z.number().min(10).max(100),
    /** 磁盘已用空间告警阈值（百分比，10-100）。 */
    diskUsedPercent: z.number().min(10).max(100),
    /** 硬件温度告警阈值（摄氏度，40-120）。 */
    tempCelsius: z.number().min(40).max(120),
  })
  .strict();

/** 系统监控配置校验 schema（各项指标均支持独立开关）。 */
export const MonitorConfigSchema = z
  .object({
    /** 系统监控总开关。 */
    enabled: z.boolean(),
    /** 采样周期（毫秒，1000-300000）。 */
    intervalMs: z.number().int().min(1_000).max(300_000),
    /** 是否采集 CPU 占用率。 */
    cpuEnabled: z.boolean(),
    /** 是否采集内存占用率。 */
    memoryEnabled: z.boolean(),
    /** 是否采集磁盘空间占用。 */
    diskEnabled: z.boolean(),
    /** 是否采集网络收发速率。 */
    networkEnabled: z.boolean(),
    /** 是否采集硬件温度（默认关闭以降低权限与兼容性开销）。 */
    temperatureEnabled: z.boolean(),
    /** 是否启用异常指标与桌宠动画/气泡联动。 */
    petLinkageEnabled: z.boolean(),
    /** 同类告警的桌宠联动冷却时间（毫秒，5000-3600000）。 */
    cooldownMs: z.number().int().min(5_000).max(3_600_000),
    /** 各项指标的告警阈值。 */
    thresholds: MonitorThresholdsSchema,
  })
  .strict();

/** Everything 的 URL 字段禁止 DNS、重定向与非回环端点。 */
function isLoopbackEndpoint(value: string) {
  try {
    loopbackEndpoint(value);
    return true;
  } catch {
    return false;
  }
}

/** Everything 检索适配配置校验 schema。 */
export const EverythingConfigSchema = z
  .object({
    /** 是否启用 Everything 检索加速。 */
    enabled: z.boolean(),
    /** 检索通道模式：auto 按 CLI → Native 自动探测降级。 */
    mode: z.enum(['auto', 'http', 'cli', 'native']),
    /** 自定义 es.exe 路径，留空时自动探测。 */
    cliPath: safeLineSchema(1024).refine(
      (value) =>
        !value.trim() ||
        (/^[a-z]:[\\/]/i.test(value) &&
          !/[<>|*?":]/.test(value.slice(2)) &&
          !value.split(/[\\/]/).includes('..') &&
          /(?:^|[\\/])es\.exe$/i.test(value)),
      'Everything CLI 必须为本机 es.exe 绝对路径',
    ),
    /** Everything HTTP Server 地址。 */
    httpUrl: z.string().max(2048).refine(isLoopbackEndpoint, 'Everything HTTP 地址必须是回环基地址'),
    /** 单次检索超时（毫秒，500-60000）。 */
    timeoutMs: z.number().int().min(500).max(60_000),
  })
  .strict();

/** 管家 AI 模型配置校验 schema（支持继承 DSH 宿主模型或独立外接 API Key）。 */
export const ManagerAiConfigSchema = z
  .object({
    /** 模型来源：inherit 复用 DSH / standalone 宿主模型，custom 使用独立配置。 */
    mode: z.enum(['inherit', 'custom']),
    /** custom 模式下的接口协议。 */
    protocol: z.enum(['openai-compatible', 'anthropic']),
    /** custom 模式下的接口基地址（仅允许 HTTP/HTTPS）。 */
    baseUrl: z.string().max(2048).refine(isSafeHttpEndpoint, 'AI 接口地址无效'),
    /** custom 模式下的模型标识。 */
    model: safeLineSchema(200).refine((value) => value === value.trim(), '模型名首尾不能包含空白'),
    /** custom 模式下的 API Key，仅落本机受保护配置且对外脱敏。 */
    apiKey: apiKeySchema,
  })
  .strict();

/** 安全护栏配置校验 schema。 */
export const SafetyConfigSchema = z
  .object({
    /** 清理时是否默认移入系统回收站（强烈建议保持 true）。 */
    useRecycleBin: z.boolean(),
    /** 用户额外追加的受保护路径红线列表。 */
    extraProtectedPaths: z.array(safeLineSchema(1024).refine((item) => item.trim().length > 0)).max(200),
    /** 单次批量清理允许处理的最大条目数（1-10000）。 */
    maxCleanupItems: z.number().int().min(1).max(10_000),
  })
  .strict();

/** 完整的电脑管家配置 schema。 */
export const ManagerConfigSchema = z
  .object({
    monitor: MonitorConfigSchema,
    everything: EverythingConfigSchema,
    ai: ManagerAiConfigSchema,
    safety: SafetyConfigSchema,
  })
  .strict();

/** 管家配置的局部补丁 schema，用于设置页或接口局部更新。 */
export const ManagerConfigPatchSchema = z
  .object({
    monitor: MonitorConfigSchema.omit({ thresholds: true })
      .partial()
      .extend({
        thresholds: MonitorThresholdsSchema.partial().optional(),
      })
      .strict()
      .optional(),
    everything: EverythingConfigSchema.partial().strict().optional(),
    ai: ManagerAiConfigSchema.partial()
      .extend({
        /** 为 true 时显式清空已保存的 API Key，不可与非空 apiKey 同时传入。 */
        clearApiKey: z.boolean().optional(),
      })
      .strict()
      .optional(),
    safety: SafetyConfigSchema.partial().strict().optional(),
  })
  .strict();

/** 监控告警阈值类型。 */
export type MonitorThresholdsConfig = z.infer<typeof MonitorThresholdsSchema>;
/** 监控配置类型。 */
export type MonitorConfig = z.infer<typeof MonitorConfigSchema>;
/** Everything 检索配置类型。 */
export type EverythingConfig = z.infer<typeof EverythingConfigSchema>;
/** 管家 AI 配置类型（含明文 apiKey，仅限进程内部使用）。 */
export type ManagerAiConfig = z.infer<typeof ManagerAiConfigSchema>;
/** 安全护栏配置类型。 */
export type SafetyConfig = z.infer<typeof SafetyConfigSchema>;
/** 完整管家配置类型。 */
export type ManagerConfig = z.infer<typeof ManagerConfigSchema>;
/** 管家配置补丁类型。 */
export type ManagerConfigPatch = z.infer<typeof ManagerConfigPatchSchema>;

/** 对外公开的 AI 配置视图：严禁暴露 apiKey，只返回 hasApiKey 状态。 */
export interface PublicManagerAiConfig {
  readonly mode: ManagerAiConfig['mode'];
  readonly protocol: ManagerAiConfig['protocol'];
  readonly baseUrl: string;
  readonly model: string;
  /** 是否已配置非空 API Key。 */
  readonly hasApiKey: boolean;
}

/** 对外公开的管家配置视图（可用于路由响应与前端渲染）。 */
export interface PublicManagerConfig {
  readonly monitor: Readonly<MonitorConfig>;
  readonly everything: Readonly<EverythingConfig>;
  readonly ai: PublicManagerAiConfig;
  readonly safety: Readonly<SafetyConfig>;
}

/** 默认的电脑管家配置。 */
export const DEFAULT_MANAGER_CONFIG: Readonly<ManagerConfig> = Object.freeze({
  monitor: Object.freeze({
    enabled: true,
    intervalMs: 15_000,
    cpuEnabled: true,
    memoryEnabled: true,
    diskEnabled: true,
    networkEnabled: false,
    temperatureEnabled: false,
    petLinkageEnabled: true,
    cooldownMs: 60_000,
    thresholds: Object.freeze({
      cpuPercent: 85,
      memoryPercent: 85,
      diskUsedPercent: 90,
      tempCelsius: 85,
    }),
  }),
  everything: Object.freeze({
    enabled: true,
    mode: 'auto' as const,
    cliPath: '',
    httpUrl: 'http://127.0.0.1:8080',
    timeoutMs: 5_000,
  }),
  ai: Object.freeze({
    mode: 'inherit' as const,
    protocol: 'openai-compatible' as const,
    baseUrl: '',
    model: '',
    apiKey: '',
  }),
  safety: Object.freeze({
    useRecycleBin: true,
    extraProtectedPaths: Object.freeze([]) as unknown as string[],
    maxCleanupItems: 500,
  }),
});

/** 深拷贝一份配置对象，防止调用方修改共享默认值。 */
function cloneManagerConfig(config: Readonly<ManagerConfig>): ManagerConfig {
  return {
    monitor: {
      ...config.monitor,
      thresholds: { ...config.monitor.thresholds },
    },
    everything: { ...config.everything },
    ai: { ...config.ai },
    safety: {
      ...config.safety,
      extraProtectedPaths: [...config.safety.extraProtectedPaths],
    },
  };
}

/** 解析当前环境下的 DSH_HOME 目录（未设置时回落到用户主目录下的 .dsh）。 */
function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim();
  if (configured) return configured;
  const userHome = env.USERPROFILE || env.HOME || homedir();
  return join(userHome, '.dsh');
}

/**
 * 计算用户级管家配置文件的默认路径（`$DSH_HOME/dsh-pet/manager-config.json`）。
 *
 * @param env - 环境变量映射，默认取 `process.env`。
 * @returns 配置文件绝对路径。
 */
export function defaultManagerConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(env), 'dsh-pet', 'manager-config.json');
}

/**
 * 校验并补齐未知配置输入，返回完整的管家配置。
 *
 * @param raw - 外部读入的未知对象（允许仅含部分段落，缺省项按默认值补齐）。
 * @returns 已校验的完整配置对象。
 * @throws {Error} 字段类型不合法、越界或出现未知键时抛出（错误信息不含 apiKey）。
 */
export function parseManagerConfig(raw: unknown): ManagerConfig {
  return mergeManagerConfig(DEFAULT_MANAGER_CONFIG, raw);
}

/**
 * 将局部补丁校验并合并到现有配置，生成新的完整配置。
 *
 * @param previous - 合并基线配置。
 * @param rawPatch - 待合并的局部补丁（未知键与非法值会被拒绝）。
 * @returns 校验通过的新完整配置。
 * @throws {Error} 补丁校验失败，或 `clearApiKey` 与非空 `apiKey` 冲突时抛出。
 */
export function mergeManagerConfig(previous: Readonly<ManagerConfig>, rawPatch: unknown): ManagerConfig {
  const parsed = ManagerConfigPatchSchema.safeParse(rawPatch);
  if (!parsed.success) {
    throw new Error('Invalid manager config patch.');
  }
  const patch = parsed.data;
  const aiPatch = patch.ai;
  if (aiPatch?.clearApiKey && aiPatch.apiKey) {
    throw new Error('Conflicting AI apiKey update: cannot set apiKey and clearApiKey together.');
  }
  // apiKey 在对外视图中已脱敏，因此补丁省略或传空串时默认保留旧值，只有 clearApiKey 才清空。
  let nextApiKey = previous.ai.apiKey;
  if (aiPatch?.clearApiKey) {
    nextApiKey = '';
  } else if (aiPatch?.apiKey !== undefined && aiPatch.apiKey.length > 0) {
    nextApiKey = aiPatch.apiKey;
  }

  const candidate: ManagerConfig = {
    monitor: {
      ...previous.monitor,
      ...(patch.monitor ?? {}),
      thresholds: {
        ...previous.monitor.thresholds,
        ...(patch.monitor?.thresholds ?? {}),
      },
    },
    everything: {
      ...previous.everything,
      ...(patch.everything ?? {}),
    },
    ai: {
      mode: aiPatch?.mode ?? previous.ai.mode,
      protocol: aiPatch?.protocol ?? previous.ai.protocol,
      baseUrl: aiPatch?.baseUrl ?? previous.ai.baseUrl,
      model: aiPatch?.model ?? previous.ai.model,
      apiKey: nextApiKey,
    },
    safety: {
      ...previous.safety,
      ...(patch.safety ?? {}),
      extraProtectedPaths: patch.safety?.extraProtectedPaths
        ? [...patch.safety.extraProtectedPaths]
        : [...previous.safety.extraProtectedPaths],
    },
  };

  const validated = ManagerConfigSchema.safeParse(candidate);
  if (!validated.success) {
    throw new Error('Invalid manager config values.');
  }
  return validated.data;
}

/**
 * 将管家配置转换为对外可安全返回的脱敏视图（移除 `apiKey`，只保留 `hasApiKey`）。
 *
 * @param config - 内部完整配置。
 * @returns 不含明文密钥的公开配置对象。
 */
export function toPublicManagerConfig(config: Readonly<ManagerConfig>): PublicManagerConfig {
  const { apiKey, mode, protocol, baseUrl, model } = config.ai;
  return {
    monitor: {
      ...config.monitor,
      thresholds: { ...config.monitor.thresholds },
    },
    everything: { ...config.everything },
    ai: {
      mode,
      protocol,
      baseUrl,
      model,
      hasApiKey: apiKey.length > 0,
    },
    safety: {
      ...config.safety,
      extraProtectedPaths: [...config.safety.extraProtectedPaths],
    },
  };
}

/** 原子写入配置 JSON，先建受限临时文件再 rename，拒绝符号链接目录与目标。 */
function writeConfigAtomically(filePath: string, payload: ManagerConfig): void {
  const parentDir = dirname(filePath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }
  const dirStat = lstatSync(parentDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('Unsafe manager config directory.');
  }
  if (existsSync(filePath)) {
    const fileStat = lstatSync(filePath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      throw new Error('Unsafe manager config target file.');
    }
  }
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const fd = openSync(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  let closed = false;
  try {
    writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8' });
    fsyncSync(fd);
    closeSync(fd);
    closed = true;
  } catch (error) {
    if (!closed) closeSync(fd);
    if (existsSync(tempPath)) unlinkSync(tempPath);
    throw error;
  }
  try {
    renameSync(tempPath, filePath);
  } catch (error) {
    if (existsSync(tempPath)) unlinkSync(tempPath);
    throw error;
  }
}

/**
 * 从磁盘读取并校验管家配置；文件不存在时返回默认配置副本。
 *
 * @param filePath - 自定义配置文件路径；省略时使用 {@link defaultManagerConfigPath}。
 * @returns 已校验的完整配置对象。
 * @throws {Error} 文件为符号链接、体积超限、JSON 损坏或 schema 校验失败时抛出。
 */
export function loadManagerConfig(filePath: string = defaultManagerConfigPath()): ManagerConfig {
  if (!existsSync(filePath)) {
    return cloneManagerConfig(DEFAULT_MANAGER_CONFIG);
  }
  const stat = lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CONFIG_BYTES) {
    throw new Error('Unsafe or oversized manager config file.');
  }
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let rawText: string;
  try {
    if (fstatSync(fd).size > MAX_CONFIG_BYTES) {
      throw new Error('Oversized manager config file.');
    }
    rawText = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText) as unknown;
  } catch {
    throw new Error('Malformed manager config JSON.');
  }
  return parseManagerConfig(parsedJson);
}

/**
 * 校验并将完整管家配置原子写入磁盘。
 *
 * @param config - 待持久化的完整配置。
 * @param filePath - 自定义配置文件路径；省略时使用 {@link defaultManagerConfigPath}。
 * @returns 校验并落盘后的配置副本。
 * @throws {Error} 配置非法或路径不安全时抛出。
 */
export function saveManagerConfig(
  config: Readonly<ManagerConfig>,
  filePath: string = defaultManagerConfigPath(),
): ManagerConfig {
  const validated = ManagerConfigSchema.safeParse(config);
  if (!validated.success) {
    throw new Error('Invalid manager config.');
  }
  writeConfigAtomically(filePath, validated.data);
  return cloneManagerConfig(validated.data);
}

/**
 * 读取现有配置、应用局部补丁并原子落盘。
 *
 * @param patch - 局部配置补丁。
 * @param filePath - 自定义配置文件路径；省略时使用 {@link defaultManagerConfigPath}。
 * @returns 更新并持久化后的完整配置。
 * @throws {Error} 读取、校验或写盘失败时抛出。
 */
export function updateManagerConfig(patch: unknown, filePath: string = defaultManagerConfigPath()): ManagerConfig {
  const current = loadManagerConfig(filePath);
  const next = mergeManagerConfig(current, patch);
  writeConfigAtomically(filePath, next);
  return cloneManagerConfig(next);
}

/** 管家配置存储门面：封装内存缓存、脱敏读取与原子更新。 */
export interface ManagerConfigStore {
  /** 配置文件绝对路径。 */
  readonly filePath: string;
  /** 获取当前内部完整配置（含 apiKey，仅供进程内模块使用）。 */
  current(): Readonly<ManagerConfig>;
  /** 获取对外脱敏配置视图。 */
  publicConfig(): PublicManagerConfig;
  /** 重新从磁盘加载配置；加载失败时保留旧内存值并抛错。 */
  reload(): PublicManagerConfig;
  /** 校验、落盘并更新内存配置，返回新的脱敏视图。 */
  update(patch: unknown): PublicManagerConfig;
}

/**
 * 创建管家配置存储实例，启动时立即从磁盘加载并校验。
 *
 * @param filePath - 自定义配置文件路径；省略时使用 {@link defaultManagerConfigPath}。
 * @returns 配置存储门面。
 * @throws {Error} 现有配置文件损坏或不安全时抛出。
 */
export function createManagerConfigStore(filePath: string = defaultManagerConfigPath()): ManagerConfigStore {
  let activeConfig = loadManagerConfig(filePath);
  return {
    filePath,
    current: () => cloneManagerConfig(activeConfig),
    publicConfig: () => toPublicManagerConfig(activeConfig),
    reload() {
      const reloaded = loadManagerConfig(filePath);
      activeConfig = reloaded;
      return toPublicManagerConfig(activeConfig);
    },
    update(patch: unknown) {
      const next = mergeManagerConfig(activeConfig, patch);
      writeConfigAtomically(filePath, next);
      activeConfig = next;
      return toPublicManagerConfig(activeConfig);
    },
  };
}
