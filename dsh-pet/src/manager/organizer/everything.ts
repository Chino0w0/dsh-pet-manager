/**
 * Voidtools Everything 文件检索适配器：优先本机 es.exe，失败则有界遍历；只有显式选择 HTTP 才访问回环地址。
 * 所有外部命令均经参数数组 spawn 调用，绝不拼接 shell 字符串；支持注入 fetch 与 CLI 执行器用于单测。
 * @module dsh-pet/src/manager/organizer/everything
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { validateRankedWindows, validateRankedMetadata, type RankedRow } from '../discovery/large-index.ts';
import { loopbackEndpoint } from '../discovery/endpoint.ts';
import { checkedRoot, localPath, withinRoot, readFileIdentity, bindIdentity } from '../discovery/metadata.ts';
import {
  bounded,
  discover,
  type DiscoveryOptions,
  type DiscoveryCoverage,
  type DiscoveryResult,
} from '../discovery/walk.ts';

/** Everything 接入模式（auto 按 cli → native 自动探测回退）。 */
export type EverythingMode = 'auto' | 'http' | 'cli' | 'native';

/** 当前实际生效的检索后端。 */
export type EverythingBackend = 'http' | 'cli' | 'native';

/** 检索结果排序方式。 */
export type EverythingSortBy = 'relevance' | 'size-desc' | 'modified-desc' | 'name-asc';

/** 单条检索命中的文件或目录元数据。 */
export interface EverythingEntry {
  readonly path: string;
  readonly name: string;
  readonly isDirectory: boolean;
  /** 文件占用字节数；目录缺省为 0。 */
  readonly sizeBytes: number;
  /** 最近修改时间（ISO 8601 字符串，未知时为空字符串）。 */
  readonly modifiedAt: string;
  /** 小写扩展名（含点号，如 '.docx'）；无扩展名或目录时为空字符串。 */
  readonly extension: string;
}

/** Everything 可用性探测结果（供前端展示连接状态）。 */
export interface EverythingStatus {
  /** 是否连上真实的 Everything（http 或 cli）；为 false 时自动使用 native 回退。 */
  readonly available: boolean;
  readonly backend: EverythingBackend;
  readonly configuredMode: EverythingMode;
  readonly httpReachable: boolean;
  readonly cliPath: string | null;
  readonly message: string;
}

/** 检索参数选项。 */
export interface EverythingSearchOptions extends DiscoveryOptions {
  /** 所有后端均要求显式的本机受管目录。 */
  readonly rootDir: string;
  /** 返回结果数量上限；缺省 100。 */
  readonly limit?: number;
  /** 排序方式；缺省 'relevance'。 */
  readonly sortBy?: EverythingSortBy;
  /** 是否仅返回文件（排除目录）；缺省 false。 */
  readonly filesOnly?: boolean;
  /** native 模式最大遍历深度；缺省 8。 */
  readonly maxDepth?: number;
  /** 取消信号。 */
  readonly signal?: AbortSignal;
}

/** 单次检索结果。 */
export interface EverythingSearchResult {
  readonly backend: EverythingBackend;
  readonly query: string;
  readonly totalResults: number;
  readonly coverage: DiscoveryCoverage;
  readonly items: readonly EverythingEntry[];
  /** 从首选模式回退到其他后端时的原因说明。 */
  readonly fallbackReason?: string;
}

/** 扩展名分布统计桶。 */
export interface ExtensionBucket {
  /** 小写扩展名；无扩展名文件记为 '(none)'。 */
  readonly extension: string;
  readonly count: number;
  readonly totalBytes: number;
}

/** 一级子目录汇总画像。 */
export interface SubdirectorySummary {
  readonly name: string;
  readonly path: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/** 提供给模型或 DSH Agent 的紧凑目录画像。 */
export interface DirectorySummary {
  readonly rootDir: string;
  readonly backend: EverythingBackend;
  readonly totalFiles: number;
  readonly totalDirectories: number;
  readonly totalBytes: number;
  readonly extensionDistribution: readonly ExtensionBucket[];
  readonly topSubdirectories: readonly SubdirectorySummary[];
  readonly representativeFiles: readonly EverythingEntry[];
  /** 是否因达到最大采样上限而截断。 */
  readonly truncated: boolean;
  readonly generatedAt: string;
  readonly coverage: DiscoveryCoverage;
}

/** 生成目录画像的配置项。 */
export interface SummarizeDirectoryOptions {
  /** 最多采样条目数；缺省 5000。 */
  readonly maxEntries?: number;
  /** 最大遍历深度（native 模式）；缺省 8。 */
  readonly maxDepth?: number;
  /** 扩展名分布最多保留条数；缺省 20。 */
  readonly maxExtensions?: number;
  /** Top 子目录最多保留条数；缺省 15。 */
  readonly maxSubdirectories?: number;
  /** 代表性文件最多保留条数；缺省 60。 */
  readonly maxRepresentativeFiles?: number;
  /** 取消信号。 */
  readonly signal?: AbortSignal;
}

/** CLI 命令执行结果。 */
export interface CliExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** 可注入的 es.exe CLI 执行器，用于单元测试隔离。 */
export type EverythingCliExecutor = (
  cliPath: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<CliExecResult>;

/** 创建 EverythingClient 的配置选项。 */
export interface EverythingClientOptions {
  readonly isProtectedPath?: (path: string) => boolean;
  /** 接入模式；缺省 'auto'。 */
  readonly mode?: EverythingMode;
  /** Everything HTTP Server 基地址；缺省 'http://127.0.0.1:8080'。 */
  readonly httpUrl?: string;
  /** 自定义 es.exe 路径；缺省自动探测 PATH 与常见安装目录。 */
  readonly cliPath?: string;
  /** 单次 HTTP/CLI 调用超时（ms）；缺省 5000。 */
  readonly timeoutMs?: number;
  /** 注入的 fetch 实现。 */
  readonly fetchImpl?: typeof fetch;
  /** 注入的 CLI 执行器。 */
  readonly execCli?: EverythingCliExecutor;
  /** 注入的 es.exe 探测函数。 */
  readonly findCliPath?: (signal?: AbortSignal) => Promise<string | null>;
}

/** 默认 Everything HTTP Server 地址。 */
const DEFAULT_HTTP_URL = 'http://127.0.0.1:8080';
/** 默认 HTTP/CLI 请求超时（ms）。 */
const DEFAULT_TIMEOUT_MS = 5_000;
/** 默认单次检索上限。 */
const DEFAULT_SEARCH_LIMIT = 100;
/** 默认原生遍历最大深度。 */
const DEFAULT_NATIVE_MAX_DEPTH = 8;

/** CLI stdout 最大缓存字节数（16 MiB）。 */
const MAX_CLI_STDOUT_BYTES = 16 * 1024 * 1024;
/** Windows FILETIME 纪元（1601-01-01）与 Unix 纪元（1970-01-01）的 100ns 差值。 */
const WINDOWS_EPOCH_OFFSET_100NS = 116_444_736_000_000_000n;
/** 判定 18 位 Windows FILETIME 的下界（1970 年后）。 */
const FILETIME_MIN_THRESHOLD = 116_444_736_000_000_000n;

/** 规范化路径比较键；Windows 下大小写无关。 */
function pathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 校验目标路径是否位于根目录之内。 */
function isPathInside(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(pathKey(rootDir), pathKey(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 将 Everything 的 Windows FILETIME、Unix 时间戳或日期文本统一转换为 ISO 8601 字符串。 */
export function parseEverythingTimestamp(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return '';
    const ms = raw >= 1e12 ? raw : raw * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
  }
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  if (/^\d+$/.test(trimmed)) {
    const num = BigInt(trimmed);
    if (num >= FILETIME_MIN_THRESHOLD) {
      const unixMs = Number((num - WINDOWS_EPOCH_OFFSET_100NS) / 10_000n);
      const date = new Date(unixMs);
      return Number.isNaN(date.getTime()) ? '' : date.toISOString();
    }
    const asNumber = Number(trimmed);
    if (!Number.isFinite(asNumber) || asNumber <= 0) return '';
    const date = new Date(asNumber >= 1e12 ? asNumber : asNumber * 1000);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
  }

  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? '' : new Date(parsed).toISOString();
}

/** 安全解析非负整数文件大小。 */
function parseSizeBytes(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/,/g, '').trim();
    if (!/^\d+$/.test(cleaned)) return 0;
    const value = Number(cleaned);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  }
  return 0;
}

/** 提取小写扩展名；目录返回空字符串。 */
function extensionOf(name: string, isDirectory: boolean): string {
  if (isDirectory) return '';
  return path.extname(name).toLowerCase();
}

/** 解析单行 RFC-4180 CSV（兼容带逗号引号字段与双引号转义）。 */
export function parseCsvRow(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

/** 将 es.exe -csv 输出解析为统一的 EverythingEntry 列表。 */
export function parseEverythingCsvOutput(stdout: string): EverythingEntry[] {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return [];

  let pathCol = 0;
  let sizeCol = 1;
  let dateCol = 2;
  let startIndex = 0;

  const firstRow = parseCsvRow(lines[0]).map((cell) => cell.trim().toLowerCase());
  const detectedPathCol = firstRow.findIndex((cell) => cell === 'filename' || cell === 'name' || cell === 'path');
  if (detectedPathCol !== -1) {
    pathCol = detectedPathCol;
    sizeCol = firstRow.findIndex((cell) => cell === 'size');
    dateCol = firstRow.findIndex((cell) => cell === 'date modified' || cell === 'dm' || cell === 'modified');
    startIndex = 1;
  }

  const entries: EverythingEntry[] = [];
  for (let i = startIndex; i < lines.length; i += 1) {
    const row = parseCsvRow(lines[i]);
    if (row.length === 0) continue;

    let rawPath = row[pathCol]?.trim() ?? '';
    let rawSize = sizeCol >= 0 ? row[sizeCol]?.trim() : '';
    let rawDate = dateCol >= 0 ? row[dateCol]?.trim() : '';

    // 无表头且首列是纯数字时，兼容 `Size,Date Modified,Filename` 排列
    if (startIndex === 0 && row.length >= 3 && /^\d*$/.test(rawPath) && /[\\/]/.test(row[2] ?? '')) {
      rawSize = row[0]?.trim() ?? '';
      rawDate = row[1]?.trim() ?? '';
      rawPath = row[2]?.trim() ?? '';
    }
    if (!rawPath || !path.isAbsolute(rawPath)) continue;

    let fullPath: string;
    try {
      fullPath = localPath(rawPath);
    } catch {
      continue;
    }
    const name = path.basename(fullPath) || fullPath;
    const hasExplicitEmptySize = sizeCol >= 0 && row.length > sizeCol && rawSize === '';
    const isDirectory = hasExplicitEmptySize || rawPath.endsWith('\\') || rawPath.endsWith('/');
    const sizeBytes = isDirectory ? 0 : parseSizeBytes(rawSize);
    entries.push({
      path: fullPath,
      name,
      isDirectory,
      sizeBytes,
      modifiedAt: parseEverythingTimestamp(rawDate),
      extension: extensionOf(name, isDirectory),
    });
  }
  return entries;
}

/** 探测本机 es.exe 路径：依次检查自定义路径、PATH 与常见安装目录。 */
export async function detectEverythingCliPath(
  customPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<string | null> {
  const candidates: string[] = [];
  if (customPath?.trim()) {
    candidates.push(localPath(customPath.trim()));
  }

  const exeName = process.platform === 'win32' ? 'es.exe' : 'es';
  const envPath = env.PATH ?? env.Path ?? '';
  for (const dir of envPath.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (trimmed && path.isAbsolute(trimmed)) candidates.push(path.join(trimmed, exeName));
  }

  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Everything\\es.exe',
      'C:\\Program Files (x86)\\Everything\\es.exe',
      'C:\\Program Files\\Everything 1.5a\\es.exe',
    );
    if (env.LOCALAPPDATA) {
      candidates.push(path.join(env.LOCALAPPDATA, 'Everything', 'es.exe'));
    }
  }

  const seen = new Set<string>();
  for (const candidate of customPath?.trim() ? candidates.slice(0, 1) : candidates.slice(0, 128)) {
    signal?.throwIfAborted();
    const key = pathKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      localPath(candidate);
      if (path.basename(candidate).toLowerCase() !== exeName) continue;
      await readFileIdentity(candidate, signal);
      return path.resolve(candidate);
    } catch {
      // 候选路径不存在时继续探测下一个
    }
  }
  return null;
}

/** 默认的 es.exe 子进程执行器：严格以参数数组调用，禁止 shell 解释。 */
function defaultExecCli(
  cliPath: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CliExecResult> {
  return new Promise<CliExecResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Everything CLI 检索已取消'));
      return;
    }

    const child = spawn(cliPath, [...args], { shell: false, windowsHide: true });
    const outputLimit = args.some((arg) => arg.startsWith('-sort-size-')) ? 2 * 1024 * 1024 : MAX_CLI_STDOUT_BYTES;
    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill();
      reject(error);
    };

    const onAbort = (): void => fail(new Error('Everything CLI 检索已取消'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => fail(new Error(`Everything CLI 执行超时（${timeoutMs}ms）`)), timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > outputLimit) {
        fail(new Error('Everything CLI 输出超过安全上限'));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > outputLimit) {
        fail(new Error('Everything CLI 输出超过安全上限'));
        return;
      }
      stderrChunks.push(chunk);
    });
    child.on('error', (error) => fail(error));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

/** 解析原生遍历模式下的轻量搜索词（支持 ext:pdf、*.pdf 与关键词与匹配）。 */
function compileNativeQueryMatcher(query: string): (entry: EverythingEntry, relativePath: string) => boolean {
  const tokens = query
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0 && token.toLowerCase() !== 'file:');
  if (tokens.length === 0) return () => true;

  const allowedExtensions = new Set<string>();
  const substrings: string[] = [];

  for (const rawToken of tokens) {
    const lower = rawToken.toLowerCase();
    if (lower.startsWith('ext:') && lower.length > 4) {
      for (const ext of lower.slice(4).split(';')) {
        const clean = ext.trim().replace(/^\./, '');
        if (clean) allowedExtensions.add(`.${clean}`);
      }
    } else if (/^\*\.[a-z0-9_-]+$/i.test(lower)) {
      allowedExtensions.add(lower.slice(1));
    } else {
      substrings.push(lower);
    }
  }

  return (entry, relativePath) => {
    if (allowedExtensions.size > 0 && !allowedExtensions.has(entry.extension)) {
      return false;
    }
    if (substrings.length === 0) return true;
    const haystack = `${entry.name}\n${relativePath}`.toLowerCase();
    return substrings.every((needle) => haystack.includes(needle));
  };
}

/** 按指定排序规则对检索结果排序。 */
function sortEntries(entries: EverythingEntry[], sortBy: EverythingSortBy): void {
  if (sortBy === 'size-desc') {
    entries.sort((left, right) => right.sizeBytes - left.sizeBytes || left.path.localeCompare(right.path));
  } else if (sortBy === 'modified-desc') {
    entries.sort(
      (left, right) => right.modifiedAt.localeCompare(left.modifiedAt) || left.path.localeCompare(right.path),
    );
  } else if (sortBy === 'name-asc') {
    entries.sort((left, right) => left.name.localeCompare(right.name) || left.path.localeCompare(right.path));
  }
}

/** 检查字符串是否包含 ASCII 控制字符（含 \0、\r、\n）。 */
function containsControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 校验并拆分 es.exe 查询词，阻断 `-` / `/` 开关参数注入与控制字符。 */
function parseSafeCliQueryTokens(query: string): string[] {
  if (containsControlChars(query)) {
    throw new Error('Everything CLI 查询包含非法控制字符，已拒绝执行');
  }
  const trimmed = query.trim();
  if (!trimmed) return [];
  const tokens = trimmed.split(/\s+/);
  for (const token of tokens) {
    if (
      !/^(?:file:|ext:[\p{L}\p{N}_-]+(?:;[\p{L}\p{N}_-]+)*|\*\.[\p{L}\p{N}_-]+|[\p{L}\p{N}_.][\p{L}\p{N}_.-]*)$/iu.test(
        token,
      )
    )
      throw new Error('不安全的索引查询，已拒绝执行');
  }
  return tokens;
}

/** 构建带超时的取消信号。 */
function buildTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
}

/** 受管根内的 Everything 检索客户端；不安装依赖或启动索引服务。 */
export class EverythingClient {
  // 用 declare + 构造器赋值，避免 es2020 编译产出 @oxc-project/runtime 类字段 helper
  declare private readonly isProtectedPath: EverythingClientOptions['isProtectedPath'];
  declare private readonly mode: EverythingMode;
  declare private readonly httpBaseUrl: string;
  declare private readonly configuredCliPath: string | undefined;
  declare private readonly timeoutMs: number;
  declare private readonly fetchImpl: typeof fetch;
  declare private readonly execCli: EverythingCliExecutor;
  declare private readonly findCliPath: (signal?: AbortSignal) => Promise<string | null>;

  constructor(options?: EverythingClientOptions) {
    this.isProtectedPath = options?.isProtectedPath;
    this.mode = options?.mode ?? 'auto';
    this.httpBaseUrl = loopbackEndpoint(options?.httpUrl ?? DEFAULT_HTTP_URL);
    this.configuredCliPath = options?.cliPath;
    this.timeoutMs = Math.max(200, options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.execCli = options?.execCli ?? defaultExecCli;
    this.findCliPath =
      options?.findCliPath ??
      ((signal) =>
        process.platform === 'win32'
          ? detectEverythingCliPath(this.configuredCliPath, process.env, signal)
          : Promise.resolve(null));
  }

  /** 探测当前 Everything 连接状态与生效后端。 */
  async probeStatus(dir?: string, signal?: AbortSignal): Promise<EverythingStatus> {
    const unavailable = (message: string): EverythingStatus => ({
      available: false,
      backend: 'native',
      configuredMode: this.mode,
      httpReachable: false,
      cliPath: null,
      message,
    });
    if (this.mode === 'native' || !dir) return unavailable(dir ? '已配置本机遍历' : '未指定受管目录，尚未执行索引探测');
    const rootDir = await checkedRoot(dir, this.isProtectedPath, signal);
    try {
      const opts = { rootDir, limit: 1, sortBy: 'relevance' as const, signal };
      let cliPath: string | null = null;
      if (this.mode === 'http') await this.searchViaHttp('', opts);
      else {
        cliPath = await this.findCliPath(signal);
        if (!cliPath) return unavailable('未找到本机 es.exe');
        await this.searchViaCli(cliPath, '', opts);
      }
      return {
        available: true,
        backend: cliPath ? 'cli' : 'http',
        configuredMode: this.mode,
        httpReachable: !cliPath,
        cliPath,
        message: '受管目录内的索引查询成功',
      };
    } catch {
      signal?.throwIfAborted();
      return unavailable('本机索引查询未成功，使用有界遍历');
    }
  }

  /** 索引只提供候选，大小、路径和身份由本机核实；缺失索引时沿用相同预算。 */
  async discoverMetadata(
    dir: string,
    options: DiscoveryOptions = {},
    query = '',
    sortBy: EverythingSortBy = 'relevance',
    filesOnly = false,
    rankedLimit?: number,
  ): Promise<DiscoveryResult> {
    const protect = (p: string) => !!(this.isProtectedPath?.(p) || options.isProtectedPath?.(p));
    const duration = bounded(options.timeoutMs, 10000, 60000);
    const end = performance.now() + duration;
    const deadline = AbortSignal.timeout(duration);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const timedOut = (): DiscoveryResult => ({
      entries: [],
      coverage: {
        source: 'native',
        visited: 0,
        metadataReads: 0,
        readBytes: 0,
        truncated: true,
        reasons: ['time-budget'],
      },
    });
    let rootDir: string;
    try {
      rootDir = await checkedRoot(dir, protect, signal);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (deadline.aborted) return timedOut();
      throw error;
    }
    const remaining = () => Math.max(1, Math.ceil(end - performance.now()));
    const opts = {
      ...options,
      isProtectedPath: protect,
      rootDir,
      limit: bounded(options.maxVisited, 10000, 20000),
      sortBy,
      filesOnly,
    };
    let fallbackReason: string | undefined;
    if (this.mode !== 'native') {
      try {
        parseSafeCliQueryTokens(query);
        if (rankedLimit !== undefined) {
          const limit = bounded(rankedLimit, 128, 256);
          const source = this.mode === 'http' ? 'http' : 'cli';
          const cli = source === 'cli' ? await this.findCliPath(signal) : undefined;
          if (source === 'cli' && !cli) throw new Error('索引未就绪');
          const read = async (ascending: boolean) => {
            const args = {
              ...opts,
              signal,
              limit: ascending ? 2 : limit,
              sortBy: 'size-desc' as const,
              filesOnly: true,
              ranked: true,
              ascending,
            };
            return source === 'http' ? this.searchViaHttp('', args) : this.searchViaCli(cli!, '', args);
          };
          const desc = await read(false);
          const asc = await read(true);
          validateRankedWindows(rootDir, desc.rows ?? [], asc.rows ?? [], limit);
          const sample = await discover(
            dir,
            { ...opts, timeoutMs: remaining() },
            { source, paths: asc.paths, capped: false },
          );
          validateRankedMetadata(sample, asc.rows!, true);
          const found = await discover(
            dir,
            { ...opts, timeoutMs: remaining() },
            { source, paths: desc.paths, capped: desc.capped },
          );
          validateRankedMetadata(found, desc.rows!);
          found.coverage.visited += sample.coverage.visited;
          found.coverage.metadataReads += sample.coverage.metadataReads;
          return found;
        }
        if (this.mode === 'http') {
          const hit = await this.searchViaHttp(query, { ...opts, signal });
          return await discover(dir, { ...opts, timeoutMs: remaining() }, { source: 'http', ...hit });
        }
        const cli = await this.findCliPath(signal);
        if (!cli) throw new Error();
        const hit = await this.searchViaCli(cli, query, { ...opts, signal });
        return await discover(dir, { ...opts, timeoutMs: remaining() }, { source: 'cli', ...hit });
      } catch {
        options.signal?.throwIfAborted();
        fallbackReason =
          rankedLimit !== undefined
            ? '索引不可用或无法核实范围、大小和排序，改用同根有界遍历。'
            : '索引查询不可用或已拒绝执行，改为有界本机遍历';
      }
    }
    if (deadline.aborted) return timedOut();
    return { ...(await discover(dir, { ...opts, timeoutMs: remaining() })), fallbackReason };
  }

  /** 搜索显式目录中的已复核文件；总数仅表示预算范围内的命中数。 */
  async search(query: string, opts: EverythingSearchOptions): Promise<EverythingSearchResult> {
    if (typeof query !== 'string' || query.length > 512) throw new TypeError('查询过长');
    const limit = bounded(opts?.limit, DEFAULT_SEARCH_LIMIT, 20000);
    const sortBy = opts?.sortBy ?? 'relevance';
    const found = await this.discoverMetadata(opts?.rootDir, opts, query, sortBy, opts?.filesOnly);
    const matcher = compileNativeQueryMatcher(query);
    const entries = found.entries.filter(
      (entry) => (!opts.filesOnly || !entry.isDirectory) && matcher(entry, path.relative(opts.rootDir, entry.path)),
    );
    sortEntries(entries, sortBy);
    const coverage = found.coverage;
    if (entries.length > limit) {
      coverage.truncated = true;
      coverage.reasons.push('result-limit');
    }
    return {
      backend: coverage.source,
      query,
      totalResults: entries.length,
      items: entries.slice(0, limit).map(({ identity, ...entry }) => bindIdentity(entry, identity)),
      coverage,
      fallbackReason: found.fallbackReason,
    };
  }

  /**
   * 查找指定目录下体积最大的文件列表（按字节数降序）。
   *
   * @param dir - 目标根目录。
   * @param limit - 返回条数上限；缺省 20。
   * @param opts - 可选遍历深度与取消信号。
   * @returns 仅包含文件且位于 dir 内的大文件检索结果。
   */
  async findLargest(
    dir: string,
    limit: number = 20,
    opts?: { readonly maxDepth?: number; readonly signal?: AbortSignal },
  ): Promise<EverythingSearchResult> {
    const resolvedDir = await checkedRoot(dir, this.isProtectedPath, opts?.signal);
    const result = await this.search('', {
      rootDir: resolvedDir,
      limit: Math.max(1, limit),
      sortBy: 'size-desc',
      filesOnly: true,
      maxDepth: opts?.maxDepth,
      signal: opts?.signal,
    });
    const filtered = result.items.filter((item) => !item.isDirectory && isPathInside(resolvedDir, item.path));
    sortEntries(filtered, 'size-desc');
    return { ...result, items: filtered.slice(0, Math.max(1, limit)) };
  }

  /**
   * 生成面向模型与 DSH Agent 的紧凑目录画像：统计文件总数、体积、扩展名分布、Top 子目录与代表性文件。
   *
   * @param dir - 待画像的目标根目录。
   * @param opts - 采样上限与输出截断配置。
   * @returns 结构化紧凑目录画像。
   */
  async summarizeDirectory(dir: string, opts?: SummarizeDirectoryOptions): Promise<DirectorySummary> {
    const rootDir = await checkedRoot(dir, this.isProtectedPath, opts?.signal);
    const maxEntries = Math.max(1, opts?.maxEntries ?? 5_000);
    const maxExtensions = Math.max(1, opts?.maxExtensions ?? 20);
    const maxSubdirectories = Math.max(1, opts?.maxSubdirectories ?? 15);
    const maxRepresentativeFiles = Math.max(1, opts?.maxRepresentativeFiles ?? 60);

    const searchResult = await this.search('', {
      rootDir,
      limit: maxEntries,
      maxVisited: maxEntries,
      sortBy: 'relevance',
      filesOnly: false,
      maxDepth: opts?.maxDepth ?? DEFAULT_NATIVE_MAX_DEPTH,
      signal: opts?.signal,
    });

    const entries = searchResult.items.filter(
      (entry) => pathKey(entry.path) !== pathKey(rootDir) && isPathInside(rootDir, entry.path),
    );

    const extensionStats = new Map<string, { count: number; totalBytes: number }>();
    const subdirStats = new Map<string, { name: string; path: string; fileCount: number; totalBytes: number }>();
    const files: EverythingEntry[] = [];
    let totalDirectories = 0;
    let totalBytes = 0;

    for (const entry of entries) {
      const rel = path.relative(rootDir, entry.path);
      const firstSegment = rel.split(path.sep)[0];

      if (entry.isDirectory) {
        totalDirectories += 1;
        if (firstSegment && !rel.includes(path.sep) && !subdirStats.has(firstSegment.toLowerCase())) {
          subdirStats.set(firstSegment.toLowerCase(), {
            name: firstSegment,
            path: entry.path,
            fileCount: 0,
            totalBytes: 0,
          });
        }
        continue;
      }

      files.push(entry);
      totalBytes += entry.sizeBytes;

      const extKey = entry.extension || '(none)';
      const bucket = extensionStats.get(extKey);
      if (bucket) {
        bucket.count += 1;
        bucket.totalBytes += entry.sizeBytes;
      } else {
        extensionStats.set(extKey, { count: 1, totalBytes: entry.sizeBytes });
      }

      if (firstSegment && rel.includes(path.sep)) {
        const subKey = firstSegment.toLowerCase();
        const existing = subdirStats.get(subKey);
        if (existing) {
          existing.fileCount += 1;
          existing.totalBytes += entry.sizeBytes;
        } else {
          subdirStats.set(subKey, {
            name: firstSegment,
            path: path.join(rootDir, firstSegment),
            fileCount: 1,
            totalBytes: entry.sizeBytes,
          });
        }
      }
    }

    const extensionDistribution: ExtensionBucket[] = [...extensionStats.entries()]
      .map(([extension, stats]) => ({ extension, count: stats.count, totalBytes: stats.totalBytes }))
      .sort((left, right) => right.totalBytes - left.totalBytes || right.count - left.count)
      .slice(0, maxExtensions);

    const topSubdirectories: SubdirectorySummary[] = [...subdirStats.values()]
      .sort((left, right) => right.totalBytes - left.totalBytes || right.fileCount - left.fileCount)
      .slice(0, maxSubdirectories);

    const representativeFiles = selectRepresentativeFiles(rootDir, files, maxRepresentativeFiles);
    return {
      rootDir,
      backend: searchResult.backend,
      totalFiles: files.length,
      totalDirectories,
      totalBytes,
      extensionDistribution,
      topSubdirectories,
      representativeFiles,
      truncated: searchResult.coverage.truncated,
      coverage: searchResult.coverage,
      generatedAt: new Date().toISOString(),
    };
  }

  /** 经 Everything HTTP Server 执行检索。 */
  private async searchViaHttp(
    query: string,
    opts: EverythingSearchOptions & {
      readonly limit: number;
      readonly sortBy: EverythingSortBy;
      readonly ranked?: boolean;
      readonly ascending?: boolean;
    },
  ): Promise<{ paths: string[]; capped: boolean; rows?: RankedRow[] }> {
    const queryParts: string[] = [];
    if (opts.rootDir) {
      const resolvedRoot = localPath(opts.rootDir);
      if (/["*?|<>]/.test(resolvedRoot)) throw new Error('不支持的索引根');
      const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
      queryParts.push(`"${prefix}"`);
    }
    if (opts.filesOnly) queryParts.push('file:');
    if (query.trim()) queryParts.push(query.trim());
    const effectiveQuery = queryParts.join(' ');

    const url = new URL('/', this.httpBaseUrl);
    url.searchParams.set('search', effectiveQuery);
    url.searchParams.set('json', '1');
    url.searchParams.set('path_column', '1');
    url.searchParams.set('size_column', '1');
    url.searchParams.set('date_modified_column', '1');
    url.searchParams.set('count', String(opts.limit));

    if (opts.sortBy === 'size-desc') {
      url.searchParams.set('sort', 'size');
      url.searchParams.set('ascending', opts.ascending ? '1' : '0');
    } else if (opts.sortBy === 'modified-desc') {
      url.searchParams.set('sort', 'date_modified');
      url.searchParams.set('ascending', '0');
    } else if (opts.sortBy === 'name-asc') {
      url.searchParams.set('sort', 'name');
      url.searchParams.set('ascending', '1');
    }

    const response = await this.fetchImpl(url.toString(), {
      signal: buildTimeoutSignal(this.timeoutMs, opts.signal),
      redirect: 'error',
    });
    if (!response.ok) {
      throw new Error(`HTTP 状态异常 (${response.status})`);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error('缺少响应体');
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > (opts.ranked ? 2 * 1024 * 1024 : MAX_CLI_STDOUT_BYTES)) {
          await reader.cancel();
          throw new Error('索引响应过大');
        }
        chunks.push(Buffer.from(part.value));
      }
    } finally {
      reader.releaseLock();
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      totalResults?: number | string;
      results?: readonly {
        readonly type?: string;
        readonly name?: string;
        readonly path?: string;
        readonly size?: number | string;
        readonly date_modified?: number | string;
      }[];
    };
    if (!Array.isArray(body?.results)) {
      throw new Error('Everything HTTP 响应缺少 results 数组');
    }

    const paths: string[] = [];
    const rows: RankedRow[] = [];
    if (opts.ranked && body.results.length > opts.limit) throw new Error('索引未遵守窗口');
    for (const raw of body.results.slice(0, opts.limit)) {
      if (
        typeof raw?.path !== 'string' ||
        typeof raw.name !== 'string' ||
        path.basename(raw.name) !== raw.name ||
        !raw.name ||
        raw.name === '..' ||
        raw.name === '.'
      )
        continue;
      try {
        const target = localPath(path.join(localPath(raw.path), raw.name));
        if (withinRoot(opts.rootDir, target)) {
          paths.push(target);
          if (opts.ranked) {
            if (raw.type !== 'file' || !/^\d+$/.test(String(raw.size))) throw new Error('缺少文件大小');
            rows.push({ path: target, size: Number(raw.size) });
          }
        }
      } catch {
        continue;
      }
    }
    return {
      paths,
      rows: opts.ranked && rows.length === body.results.length ? rows : undefined,
      capped:
        body.results.length >= opts.limit ||
        parseSizeBytes(body.totalResults) > body.results.length ||
        paths.length < body.results.length,
    };
  }

  /** 经 es.exe CLI 参数数组执行检索。 */
  private async searchViaCli(
    cliPath: string,
    query: string,
    opts: EverythingSearchOptions & {
      readonly limit: number;
      readonly sortBy: EverythingSortBy;
      readonly ranked?: boolean;
      readonly ascending?: boolean;
    },
  ): Promise<{ paths: string[]; capped: boolean; rows?: RankedRow[] }> {
    const args: string[] = ['-utf8', '-n', String(opts.limit), '-size', '-dm', '-csv'];
    if (opts.sortBy === 'size-desc') args.push(opts.ascending ? '-sort-size-ascending' : '-sort-size-descending');
    else if (opts.sortBy === 'modified-desc') args.push('-sort-date-modified-descending');
    else if (opts.sortBy === 'name-asc') args.push('-sort-name-ascending');

    if (opts.filesOnly) args.push('/a-d');
    if (opts.rootDir) {
      if (containsControlChars(opts.rootDir)) {
        throw new Error('Everything CLI 根目录包含非法控制字符，已拒绝执行');
      }
      args.push('-path', path.resolve(opts.rootDir));
    }
    const safeTokens = parseSafeCliQueryTokens(query);
    if (safeTokens.length > 0) {
      args.push(...safeTokens);
    }

    const result = await this.execCli(cliPath, args, this.timeoutMs, opts.signal);
    if (result.exitCode !== 0) {
      throw new Error(`es.exe 查询失败（退出码 ${result.exitCode}）`);
    }

    if (
      opts.ranked &&
      (Buffer.byteLength(result.stdout) > 2 * 1024 * 1024 ||
        result.stdout.trimEnd().split(/\r?\n/).length > opts.limit + 1)
    )
      throw new Error('索引输出超过小窗口');
    const parsed = parseEverythingCsvOutput(result.stdout);
    let rows: RankedRow[] | undefined;
    if (opts.ranked) {
      const lines = result.stdout.trimEnd().split(/\r?\n/);
      const headers = parseCsvRow(lines.shift() ?? '').map((s) => s.trim().toLowerCase());
      const sizeColumn = headers.indexOf('size');
      if (
        sizeColumn < 0 ||
        lines.length !== parsed.length ||
        lines.some((line) => !/^\d+$/.test(parseCsvRow(line)[sizeColumn]?.trim() ?? ''))
      )
        throw new Error('索引未提供可验证的字节数');
      rows = parsed.map((e) => ({ path: e.path, size: e.sizeBytes }));
    }

    return {
      rows,
      paths: parsed.map((entry) => entry.path).filter((p) => withinRoot(opts.rootDir, p)),
      capped: parsed.length >= opts.limit || parsed.some((entry) => !withinRoot(opts.rootDir, entry.path)),
    };
  }
}

/** 挑选兼顾根层直属文件、最大体积文件与扩展名多样性的代表性文件样本。 */
function selectRepresentativeFiles(
  rootDir: string,
  files: readonly EverythingEntry[],
  limit: number,
): readonly EverythingEntry[] {
  const selected: EverythingEntry[] = [];
  const seen = new Set<string>();
  const pushUnique = (entry: EverythingEntry): void => {
    const key = pathKey(entry.path);
    if (seen.has(key) || selected.length >= limit) return;
    seen.add(key);
    selected.push(entry);
  };

  // 1. 优先保留根层直属文件（如桌面/下载根目录散落文件，整理价值最高）
  const rootDirectFiles = files
    .filter((file) => !path.relative(rootDir, file.path).includes(path.sep))
    .sort((left, right) => right.sizeBytes - left.sizeBytes || left.name.localeCompare(right.name));
  const directQuota = Math.ceil(limit * 0.6);
  for (const file of rootDirectFiles.slice(0, directQuota)) {
    pushUnique(file);
  }

  // 2. 再按体积降序补充全局大文件
  const bySize = [...files].sort(
    (left, right) => right.sizeBytes - left.sizeBytes || left.path.localeCompare(right.path),
  );
  for (const file of bySize) {
    if (selected.length >= limit) break;
    pushUnique(file);
  }
  return selected;
}
