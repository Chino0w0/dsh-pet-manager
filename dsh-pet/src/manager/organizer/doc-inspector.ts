/**
 * 本地轻量文档与快捷方式摘要提取器：跳过敏感凭据文件，零外部依赖支持文本、.docx、.url 与 .lnk 识别。
 * 不写入源文件；Windows 通过无召回句柄读取已复核身份；.docx 仅通过 node:zlib 最小 ZIP 解压读取 word/document.xml。
 * @module dsh-pet/src/manager/organizer/doc-inspector
 */
import {
  discoveredIdentity,
  localPath,
  readFileIdentity,
  readSafePrefix,
  type FileIdentity,
} from '../discovery/metadata.ts';
import { bounded } from '../discovery/walk.ts';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

/** 文档摘要默认最大字符数。 */
const DEFAULT_MAX_CHARS = 500;
/** 批量检查文档时的默认文件数上限。 */
const DEFAULT_MAX_FILES = 50;
/** 读取 .docx 文件体积上限（512 KiB），防止异常大文件耗尽内存。 */
const MAX_DOCX_FILE_BYTES = 512 * 1024;
/** 解压 word/document.xml 后的最大输出字节上限（5 MiB），防御 ZIP 炸弹。 */
const MAX_DOCX_XML_BYTES = 5 * 1024 * 1024;
/** ZIP 尾部 EOCD 搜索窗口（标准最大注释长度 65535 + EOCD 头部 22 字节）。 */
const MAX_EOCD_SCAN_BYTES = 65_557;
/** ZIP 签名常量。 */
const ZIP_SIG_EOCD = 0x06054b50;
const ZIP_SIG_CENTRAL_DIR = 0x02014b50;
const ZIP_SIG_LOCAL_HEADER = 0x04034b50;

/** 严格禁止读取内容的敏感扩展名集合。 */
const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.pfx', '.p12', '.jks', '.kdbx', '.ppk', '.der']);
/** 严格禁止读取内容的精确文件名集合（小写）。 */
const SENSITIVE_EXACT_NAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  'id_rsa',
  'id_ed25519',
  'id_dsa',
  'id_ecdsa',
  'credentials.json',
  'secrets.json',
  'wallet.dat',
]);
/** 文件名敏感词匹配正则（命中后跳过内容读取，防止密钥与凭据泄露给模型）。 */
const SENSITIVE_NAME_PATTERN = /(secret|password|passwd|token|credential|api[-_]?key|private[-_]?key|keystore)/i;
/** 纯文本类扩展名到 DocumentKind 的映射。 */
const TEXT_EXTENSION_KIND: Record<string, DocumentKind> = {
  '.txt': 'text',
  '.log': 'text',
  '.ini': 'text',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.json': 'json',
  '.csv': 'csv',
};

/** 识别出的文档或快捷方式类型。 */
export type DocumentKind =
  'text' | 'markdown' | 'json' | 'csv' | 'docx' | 'web-shortcut' | 'app-shortcut' | 'sensitive' | 'unsupported';

/** 单个文档的轻量检查结果。 */
export interface InspectedDocument {
  readonly path: string;
  readonly name: string;
  readonly extension: string;
  readonly kind: DocumentKind;
  readonly sizeBytes: number;
  /** 是否因命中敏感文件规则而跳过正文读取。 */
  readonly skippedSensitive: boolean;
  /** 提取的前段纯文本摘要；敏感或不支持类型为空字符串。 */
  readonly snippet: string;
  /** 仅 .url 文件提取的目标网址。 */
  readonly targetUrl?: string;
  /** 可选附加说明（如跳过原因或解析失败提示）。 */
  readonly note?: string;
}

/** 文档检查选项。 */
export interface InspectDocumentOptions {
  /** 单文件最大提取字符数；缺省 500。 */
  readonly maxChars?: number;
  /** 批量检查时的最大文件数；缺省 50。 */
  readonly maxFiles?: number;
  /** 取消信号。 */
  readonly signal?: AbortSignal;
}

/**
 * 判断文件路径是否属于敏感凭据文件（.env、密钥、证书、文件名含 secret/password/token/credential 等）。
 *
 * @param filePath - 文件路径或文件名。
 * @returns 命中敏感规则返回 true。
 */
export function isSensitiveDocumentPath(filePath: string): boolean {
  const baseName = path.basename(filePath);
  const lowerName = baseName.toLowerCase();
  const ext = path.extname(lowerName);

  if (SENSITIVE_EXACT_NAMES.has(lowerName)) return true;
  if (lowerName.startsWith('.env.')) return true;
  if (SENSITIVE_EXTENSIONS.has(ext)) return true;
  return SENSITIVE_NAME_PATTERN.test(lowerName);
}

/** 折叠多余空白并截取前 maxChars 字符。 */
function cleanSnippet(rawText: string, maxChars: number): string {
  const normalized = rawText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(0, maxChars).trimEnd();
}

/** 解码 Word XML 中常见的实体引用。 */
function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return '';
  });
}

/** 从 ZIP 缓冲区中通过中央目录定位并解压指定条目（支持存储与 Deflate，防 ZIP 炸弹）。 */
function extractZipEntry(zipBuffer: Buffer, targetEntryLower: string): Buffer | null {
  const minOffset = Math.max(0, zipBuffer.length - MAX_EOCD_SCAN_BYTES);
  let eocdOffset = -1;
  for (let pos = zipBuffer.length - 22; pos >= minOffset; pos -= 1) {
    if (zipBuffer.readUInt32LE(pos) === ZIP_SIG_EOCD) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) return null;

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const centralDirEnd = centralDirOffset + centralDirSize;
  if (centralDirEnd > zipBuffer.length) return null;

  let cursor = centralDirOffset;
  for (let i = 0; i < totalEntries && cursor + 46 <= centralDirEnd; i += 1) {
    if (zipBuffer.readUInt32LE(cursor) !== ZIP_SIG_CENTRAL_DIR) break;
    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const entryName = zipBuffer
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString('utf8')
      .replace(/\\/g, '/')
      .toLowerCase();
    cursor += 46 + nameLen + extraLen + commentLen;

    if (entryName !== targetEntryLower) continue;
    if (uncompressedSize > MAX_DOCX_XML_BYTES) {
      throw new Error('word/document.xml 解压体积超出安全上限');
    }
    if (localHeaderOffset + 30 > zipBuffer.length) return null;
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== ZIP_SIG_LOCAL_HEADER) return null;

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) return null;

    const rawSlice = zipBuffer.subarray(dataStart, dataEnd);
    if (compressionMethod === 0) {
      if (rawSlice.length > MAX_DOCX_XML_BYTES || rawSlice.length !== uncompressedSize) throw new Error('解压长度无效');
      return rawSlice;
    }
    if (compressionMethod === 8) {
      return inflateRawSync(rawSlice, { maxOutputLength: MAX_DOCX_XML_BYTES });
    }
    throw new Error(`不支持的 ZIP 压缩算法 (${compressionMethod})`);
  }
  return null;
}

/**
 * 从 .docx 二进制缓冲区提取 word/document.xml 纯文本前段摘要（零外部依赖）。
 *
 * @param zipBuffer - .docx 文件内容缓冲区。
 * @param maxChars - 提取的最大字符数；缺省 500。
 * @returns 去除 XML 标签并解码实体后的纯文本摘要。
 */
export function extractDocxTextFromBuffer(zipBuffer: Buffer, maxChars: number = DEFAULT_MAX_CHARS): string {
  const xmlBuf = extractZipEntry(zipBuffer, 'word/document.xml');
  if (!xmlBuf) {
    throw new Error('docx 中未找到 word/document.xml');
  }
  const xmlText = xmlBuf.toString('utf8');
  const withBreaks = xmlText
    .replace(/<\/w:p>/gi, '\n')
    .replace(/<w:br\b[^>]*\/?>/gi, '\n')
    .replace(/<w:tab\b[^>]*\/?>/gi, '\t')
    .replace(/<\/w:tc>/gi, ' ')
    .replace(/<[^>]+>/g, '');
  return cleanSnippet(decodeXmlEntities(withBreaks), Math.max(1, maxChars));
}

/** 解析 Windows .url 快捷方式文本中的目标网址。 */
export function parseUrlShortcutContent(content: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^url\s*=/i.test(trimmed)) continue;
    const value = trimmed.slice(trimmed.indexOf('=') + 1).trim();
    if (!value) continue;
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
    } catch {
      // 非标准 URL 时忽略
    }
  }
  return undefined;
}

/**
 * 读取单个本地文档或快捷方式的轻量元数据与内容摘要；敏感文件自动跳过正文读取。
 *
 * @param filePath - 本地文件路径。
 * @param options - 摘要字符上限配置。
 * @returns 结构化的文档摘要与类型信息。
 */
export async function inspectDocument(
  filePath: string | { readonly path: string },
  options?: InspectDocumentOptions,
): Promise<InspectedDocument> {
  const rawPath = typeof filePath === 'string' ? filePath : filePath.path;
  const resolvedPath = rawPath;
  const name = path.basename(resolvedPath);
  const extension = path.extname(name).toLowerCase();
  const maxChars = bounded(options?.maxChars, DEFAULT_MAX_CHARS, 4096);

  let sizeBytes: number;
  let id: FileIdentity;
  try {
    localPath(resolvedPath);
    const expected = typeof filePath === 'string' ? await readFileIdentity(resolvedPath) : discoveredIdentity(filePath);
    if (!expected || expected.nlink !== 1) throw new Error('缺少可信文件身份或存在硬链接');
    id = expected;
    sizeBytes = id.sizeBytes;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'ERR';
    return {
      path: resolvedPath,
      name,
      extension,
      kind: 'unsupported',
      sizeBytes: 0,
      skippedSensitive: false,
      snippet: '',
      note: `身份无法安全核实（链接、占位、不可访问或无本机快照），已跳过正文 (${code})`,
    };
  }

  const readText = async (max: number) =>
    (await readSafePrefix(resolvedPath, id, max, options?.signal)).toString('utf8').replace(/^\uFEFF/, '');
  if (isSensitiveDocumentPath(resolvedPath)) {
    return {
      path: resolvedPath,
      name,
      extension,
      kind: 'sensitive',
      sizeBytes,
      skippedSensitive: true,
      snippet: '',
      note: '命中敏感文件保护规则，已跳过正文读取',
    };
  }

  if (extension === '.lnk') {
    const displayName = path.basename(name, path.extname(name));
    return {
      path: resolvedPath,
      name,
      extension,
      kind: 'app-shortcut',
      sizeBytes,
      skippedSensitive: false,
      snippet: `软件快捷方式：${displayName}`,
      note: 'Windows 应用程序快捷方式，可归类到软件快捷方式目录',
    };
  }

  if (extension === '.url') {
    try {
      const raw = await readText(8192);
      const targetUrl = parseUrlShortcutContent(raw);
      return {
        path: resolvedPath,
        name,
        extension,
        kind: 'web-shortcut',
        sizeBytes,
        skippedSensitive: false,
        snippet: targetUrl ? `网页快捷方式：${targetUrl}` : `网页快捷方式：${name}`,
        ...(targetUrl ? { targetUrl } : {}),
      };
    } catch (error) {
      return {
        path: resolvedPath,
        name,
        extension,
        kind: 'web-shortcut',
        sizeBytes,
        skippedSensitive: false,
        snippet: '',
        note: `解析 .url 失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (extension === '.docx') {
    if (sizeBytes > MAX_DOCX_FILE_BYTES) {
      return {
        path: resolvedPath,
        name,
        extension,
        kind: 'docx',
        sizeBytes,
        skippedSensitive: false,
        snippet: '',
        note: 'docx 文件体积超过轻量读取上限，已跳过正文解析',
      };
    }
    try {
      const buf = await readSafePrefix(resolvedPath, id, sizeBytes, options?.signal);
      const snippet = extractDocxTextFromBuffer(buf, maxChars);
      return { path: resolvedPath, name, extension, kind: 'docx', sizeBytes, skippedSensitive: false, snippet };
    } catch (error) {
      return {
        path: resolvedPath,
        name,
        extension,
        kind: 'docx',
        sizeBytes,
        skippedSensitive: false,
        snippet: '',
        note: `解析 docx 失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const textKind = TEXT_EXTENSION_KIND[extension];
  if (textKind) {
    try {
      const raw = await readText(Math.min(Math.max(maxChars * 4 + 1024, 4096), 256 * 1024));
      return {
        path: resolvedPath,
        name,
        extension,
        kind: textKind,
        sizeBytes,
        skippedSensitive: false,
        snippet: cleanSnippet(raw, maxChars),
      };
    } catch (error) {
      return {
        path: resolvedPath,
        name,
        extension,
        kind: textKind,
        sizeBytes,
        skippedSensitive: false,
        snippet: '',
        note: `读取文本失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  return {
    path: resolvedPath,
    name,
    extension,
    kind: 'unsupported',
    sizeBytes,
    skippedSensitive: false,
    snippet: '',
    note: '不支持内容提取的二进制或未知文件类型',
  };
}

/**
 * 批量检查本地文档摘要，受 maxFiles 与取消信号约束。
 *
 * @param filePaths - 待检查文件路径列表。
 * @param options - 摘要长度、文件数量上限与取消信号。
 * @returns 检查结果数组（顺序与输入一致）。
 */
export async function inspectDocuments(
  filePaths: readonly (string | { readonly path: string })[],
  options?: InspectDocumentOptions,
): Promise<readonly InspectedDocument[]> {
  const maxFiles = bounded(options?.maxFiles, DEFAULT_MAX_FILES, 50);
  const results: InspectedDocument[] = [];
  for (const filePath of filePaths.slice(0, maxFiles)) {
    if (options?.signal?.aborted) break;
    results.push(await inspectDocument(filePath, options));
  }
  return results;
}
