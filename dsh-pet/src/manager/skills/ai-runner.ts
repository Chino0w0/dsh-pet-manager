/**
 * 电脑管家统一 AI 模型调用封装：支持外部独立 API Key 与继承 DSH 宿主模型双模式。
 *
 * 负责按 `ManagerAiConfig.mode` 分派到 OpenAI-compatible / Anthropic HTTP 接口或宿主 `hostCall`；
 * 不负责配置持久化（见 ../config）与业务 Prompt 编排（归 cleaner / organizer）。
 * 必须始终成立：绝不硬编码、日志打印或在错误文案中回显 `apiKey`；禁用 HTTP 自动重定向防止凭据外泄；
 * 所有请求均受超时与 `AbortSignal` 约束。
 * @module dsh-pet/src/manager/skills/ai-runner
 */
import type { ManagerAiConfig } from '../config.ts';
import { loadSkill, type SkillLoaderOptions } from './loader.ts';

/** 默认单次模型调用超时（毫秒）。 */
export const DEFAULT_MANAGER_AI_TIMEOUT_MS = 45_000;

/** 默认单次模型回复最大 token 数。 */
export const DEFAULT_MANAGER_AI_MAX_TOKENS = 2048;

/** 管家 AI 调用失败的稳定分类错误码。 */
export type ManagerAiErrorCode =
  | 'host-unavailable'
  | 'missing-api-key'
  | 'invalid-base-url'
  | 'missing-model'
  | 'auth-failed'
  | 'rate-limited'
  | 'request-failed'
  | 'upstream-error'
  | 'empty-response'
  | 'timeout'
  | 'aborted'
  | 'network-error'
  | 'skill-not-found';

/** 脱敏后的管家 AI 调用错误：只包含分类错误码、状态码与安全文案，绝不含 apiKey。 */
export class ManagerAiError extends Error {
  // 类字段一律 declare + 构造器赋值，避免 es2020 打包产物引入未声明的 @oxc-project/runtime helper。
  declare readonly code: ManagerAiErrorCode;
  declare readonly status?: number;

  constructor(
    code: ManagerAiErrorCode,
    message: string,
    options?: { readonly status?: number; readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ManagerAiError';
    this.code = code;
    this.status = options?.status;
  }
}

/** 单次模型调用的可选覆盖参数。 */
export interface ManagerAiCallOptions {
  /** 外部取消信号。 */
  readonly signal?: AbortSignal;
  /** 单次请求超时（毫秒）。 */
  readonly timeoutMs?: number;
  /** 单次生成最大输出 token 数。 */
  readonly maxTokens?: number;
  /** 采样温度（可选，默认交给模型服务端）。 */
  readonly temperature?: number;
}

/** 统一模型调用函数签名（与 cleaner / organizer 的 `callModel` 直接对齐）。 */
export type ManagerAiCall = (system: string, user: string, options?: ManagerAiCallOptions) => Promise<string>;

/** 创建统一模型调用器的配置项。 */
export interface ManagerAiCallerOptions {
  /** 静态配置对象或实时读取函数（支持热更新无需重建 caller）。 */
  readonly config: Readonly<ManagerAiConfig> | (() => Readonly<ManagerAiConfig>);
  /** `inherit` 模式下转发到 DSH 宿主 Agent / standalone LLM 的调用函数。 */
  readonly hostCall?: ManagerAiCall;
  /** 可注入的 `fetch` 实现，默认取全局 `globalThis.fetch`。 */
  readonly fetch?: typeof globalThis.fetch;
  /** 默认单次请求超时（毫秒），默认 45000。 */
  readonly defaultTimeoutMs?: number;
  /** 默认最大输出 token，默认 2048。 */
  readonly defaultMaxTokens?: number;
}

/** 校验并解析干净的 HTTP/HTTPS 端点基地址。 */
function normalizeCustomBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed || /[\s\\]/.test(trimmed)) {
    throw new ManagerAiError('invalid-base-url', '自定义 AI 接口地址为空或格式无效。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ManagerAiError('invalid-base-url', '自定义 AI 接口地址不是合法的 URL。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ManagerAiError('invalid-base-url', '自定义 AI 接口仅支持 HTTP 或 HTTPS 协议。');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ManagerAiError('invalid-base-url', '自定义 AI 接口地址不得包含凭据、查询参数或片段。');
  }
  return trimmed.replace(/\/+$/, '');
}

/** 拼接 OpenAI 兼容协议的 chat completions 端点。 */
function resolveOpenAiEndpoint(baseUrl: string): string {
  if (baseUrl.endsWith('/chat/completions')) return baseUrl;
  return `${baseUrl}/chat/completions`;
}

/** 拼接 Anthropic Messages API 端点。 */
function resolveAnthropicEndpoint(baseUrl: string): string {
  if (baseUrl.endsWith('/v1/messages') || baseUrl.endsWith('/messages')) return baseUrl;
  if (baseUrl.endsWith('/v1')) return `${baseUrl}/messages`;
  return `${baseUrl}/v1/messages`;
}

/** 将 HTTP 错误状态码映射为脱敏的分类错误。 */
function errorFromHttpStatus(status: number): ManagerAiError {
  if (status === 401 || status === 403) {
    return new ManagerAiError('auth-failed', '自定义模型鉴权失败，请检查 API Key 与权限设置。', { status });
  }
  if (status === 429) {
    return new ManagerAiError('rate-limited', '模型接口触发限流，请稍后重试。', { status });
  }
  if (status >= 500) {
    return new ManagerAiError('upstream-error', `模型服务端异常（HTTP ${status}）。`, { status });
  }
  return new ManagerAiError('request-failed', `模型请求被拒绝（HTTP ${status}）。`, { status });
}

/** 从 OpenAI 兼容响应 JSON 提取纯文本内容。 */
function extractOpenAiText(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return '';
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const first = choices[0] as { message?: { content?: unknown } };
  const content = first?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string') {
          return part.text;
        }
        return '';
      })
      .join('')
      .trim();
  }
  return '';
}

/** 从 Anthropic Messages 响应 JSON 提取纯文本内容。 */
function extractAnthropicText(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return '';
  const blocks = (payload as { content?: unknown }).content;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((block) => {
      if (
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'text' &&
        'text' in block &&
        typeof block.text === 'string'
      ) {
        return block.text;
      }
      return '';
    })
    .join('')
    .trim();
}

/** 将外部取消信号与内部超时定时器合并为单次请求的 AbortController。 */
function createTimeoutController(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): {
  readonly controller: AbortController;
  readonly isTimedOut: () => boolean;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => {
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  return {
    controller,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

/** 执行 custom 模式下的直连 HTTP 模型调用。 */
async function callCustomProvider(
  config: Readonly<ManagerAiConfig>,
  system: string,
  user: string,
  params: {
    readonly fetcher: typeof globalThis.fetch;
    readonly timeoutMs: number;
    readonly maxTokens: number;
    readonly temperature?: number;
    readonly signal?: AbortSignal;
  },
): Promise<string> {
  // apiKey 仅驻留内存请求头，禁止写日志或出现在任何错误消息中。
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new ManagerAiError('missing-api-key', '当前为自定义模型模式，但尚未配置 API Key。');
  }
  const baseUrl = normalizeCustomBaseUrl(config.baseUrl);
  const model = config.model.trim();
  if (!model) {
    throw new ManagerAiError('missing-model', '当前为自定义模型模式，但尚未配置模型名称。');
  }

  const isAnthropic = config.protocol === 'anthropic';
  const endpoint = isAnthropic ? resolveAnthropicEndpoint(baseUrl) : resolveOpenAiEndpoint(baseUrl);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  };
  let bodyPayload: Record<string, unknown>;

  if (isAnthropic) {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
    bodyPayload = {
      model,
      max_tokens: params.maxTokens,
      ...(system ? { system } : {}),
      messages: [{ role: 'user', content: user }],
      ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
    };
  } else {
    headers.authorization = `Bearer ${apiKey}`;
    bodyPayload = {
      model,
      max_tokens: params.maxTokens,
      stream: false,
      messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }],
      ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
    };
  }

  const timeoutHandle = createTimeoutController(params.timeoutMs, params.signal);
  let response: Response;
  try {
    response = await params.fetcher(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyPayload),
      signal: timeoutHandle.controller.signal,
      redirect: 'error',
    });
  } catch (error) {
    timeoutHandle.cleanup();
    if (timeoutHandle.isTimedOut()) {
      throw new ManagerAiError('timeout', `模型调用超时（>${params.timeoutMs}ms）。`);
    }
    if (params.signal?.aborted) {
      throw new ManagerAiError('aborted', '模型调用已取消。');
    }
    // 绝不透传可能含请求头或代理凭据的底层异常文本。
    throw new ManagerAiError('network-error', '无法连接到自定义模型接口，请检查网络与接口地址。', {
      cause: error instanceof Error ? error.name : undefined,
    });
  }

  try {
    if (!response.ok) {
      throw errorFromHttpStatus(response.status);
    }
    const payload = (await response.json()) as unknown;
    const text = isAnthropic ? extractAnthropicText(payload) : extractOpenAiText(payload);
    if (!text) {
      throw new ManagerAiError('empty-response', '模型返回内容为空。');
    }
    return text;
  } catch (error) {
    if (error instanceof ManagerAiError) throw error;
    if (timeoutHandle.isTimedOut()) {
      throw new ManagerAiError('timeout', `模型响应读取超时（>${params.timeoutMs}ms）。`);
    }
    if (params.signal?.aborted) {
      throw new ManagerAiError('aborted', '模型调用已取消。');
    }
    throw new ManagerAiError('upstream-error', '模型返回了无法解析的响应内容。');
  } finally {
    timeoutHandle.cleanup();
  }
}

/**
 * 创建电脑管家统一模型调用器。
 *
 * 当 `config.mode === 'custom'` 时直连 OpenAI-compatible 或 Anthropic 接口；
 * 当 `config.mode === 'inherit'` 时转发给注入的宿主 `hostCall(system, user)`。
 *
 * @param options - AI 配置源、宿主回调与可选 `fetch`/默认参数。
 * @returns 统一的 `(system, user, callOptions?) => Promise<string>` 调用函数。
 */
export function createManagerAiCaller(options: ManagerAiCallerOptions): ManagerAiCall {
  const resolveConfig = typeof options.config === 'function' ? options.config : () => options.config as ManagerAiConfig;
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_MANAGER_AI_TIMEOUT_MS;
  const defaultMaxTokens = options.defaultMaxTokens ?? DEFAULT_MANAGER_AI_MAX_TOKENS;

  return async (system: string, user: string, callOptions: ManagerAiCallOptions = {}): Promise<string> => {
    const activeConfig = resolveConfig();
    if (activeConfig.mode === 'inherit') {
      if (!options.hostCall) {
        throw new ManagerAiError('host-unavailable', '当前配置为继承 DSH 宿主模型，但未注入宿主模型调用通道。');
      }
      return options.hostCall(system, user, callOptions);
    }

    return callCustomProvider(activeConfig, system, user, {
      fetcher,
      timeoutMs: callOptions.timeoutMs ?? defaultTimeoutMs,
      maxTokens: callOptions.maxTokens ?? defaultMaxTokens,
      temperature: callOptions.temperature,
      signal: callOptions.signal,
    });
  };
}

/** 使用指定 Skill 调用模型的入参。 */
export interface InvokeSkillWithAiInput {
  readonly skillName: string;
  readonly userPrompt: string;
  readonly callModel: ManagerAiCall;
  readonly loaderOptions?: SkillLoaderOptions;
  readonly callOptions?: ManagerAiCallOptions;
}

/**
 * 加载指定名称的 Skill 正文作为系统提示词，并通过统一模型调用器执行推理。
 *
 * @param input - Skill 名称、用户输入与模型调用器。
 * @returns 模型生成的文本输出与命中的 Skill 来源信息。
 * @throws {ManagerAiError} Skill 不存在或模型调用失败时抛出。
 */
export async function invokeSkillWithAi(
  input: InvokeSkillWithAiInput,
): Promise<{ readonly text: string; readonly skillName: string; readonly skillSource: 'builtin' | 'user' }> {
  const skill = loadSkill(input.skillName, input.loaderOptions);
  if (!skill) {
    throw new ManagerAiError('skill-not-found', `未找到名为 ${input.skillName} 的内置或自定义 Skill。`);
  }
  const text = await input.callModel(skill.body, input.userPrompt, input.callOptions);
  return {
    text,
    skillName: skill.name,
    skillSource: skill.source,
  };
}
