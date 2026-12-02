/** 文件级清理白名单；发现分类或模型建议本身不赋予回收权限。 */
import path from 'node:path';
import type { FileIdentity } from '../discovery/metadata.ts';
import type { JunkItem } from './types.ts';

const WEEK_MS = 7 * 24 * 3_600_000;
const SENSITIVE_SEGMENT =
  /^(?:desktop|documents|downloads|pictures|videos|music|onedrive(?:\s*-.*)?|dropbox|icloud(?: drive)?|google drive|\.git|\.ssh|\.aws|\.gnupg|node_modules|cookies|bookmarks|login data|local storage|桌面|文档|下载|图片)$/i;
const SENSITIVE_NAME =
  /(?:password|credential|secret|token|cookies?|bookmark|wallet|private[-_ ]?key|(?:^|\.)env(?:\.|$))/i;
const UNSAFE_ATTRIBUTES = 0x1 | 0x2 | 0x4 | 0x400 | 0x1000 | 0x4000 | 0x40000 | 0x400000;

/** 身份必须可辨别、单链接且可直接访问本地内容。 */
export function sameCleanupIdentity(expected: FileIdentity | undefined, actual: FileIdentity): boolean {
  return Boolean(
    expected &&
    expected.ino !== '0' &&
    actual.nlink === 1 &&
    expected.nlink === 1 &&
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.sizeBytes === actual.sizeBytes &&
    expected.mtimeNs === actual.mtimeNs &&
    expected.ctimeNs === actual.ctimeNs &&
    expected.windowsAttributes === actual.windowsAttributes &&
    (process.platform !== 'win32' || actual.windowsAttributes !== null) &&
    !((actual.windowsAttributes ?? 0) & UNSAFE_ATTRIBUTES),
  );
}

/** 比较来自同一服务端扫描的路径，不对客户端路径做模糊匹配。 */
export function cleanupPathKey(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

/** 缓存和旧临时文件必须同时满足路径、来源、文件名与年龄；转储/开发缓存只供审阅。 */
export function isCleanupEligible(item: JunkItem, referenceMs: number): boolean {
  if (
    item.isDirectory ||
    !item.identity ||
    !item.scanRoot ||
    !path.isAbsolute(item.scanRoot) ||
    path.parse(item.scanRoot).root === item.scanRoot ||
    !sameCleanupIdentity(item.identity, item.identity) ||
    item.sizeBytes !== item.identity.sizeBytes ||
    !path.isAbsolute(item.path) ||
    path.normalize(item.path) !== item.path
  )
    return false;
  const relative = path.relative(item.scanRoot, item.path);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const parts = item.path.split(path.sep);
  const name = path.basename(item.path);
  const modifiedMs = Date.parse(item.modifiedAt);
  if (modifiedMs !== Number(BigInt(item.identity.mtimeNs) / 1000000n)) return false;
  const ageMs = referenceMs - modifiedMs;
  if (!(ageMs >= WEEK_MS) || parts.some((part) => SENSITIVE_SEGMENT.test(part) || SENSITIVE_NAME.test(part)))
    return false;
  if (item.source === 'windows-temp' && item.category === 'temp') {
    // 不把临时目录内的工程、嵌套目录或带双重后缀的个人稿件当成临时文件。
    return relative === name && /^tmp[a-f0-9]{1,8}\.tmp$/i.test(name);
  }
  if (item.category !== 'browser-cache') return false;
  const chromium = /^(?:edge-cache|chrome-cache):(?:Default|Profile \d+)\/(?:Cache|Code Cache|GPUCache)$/.test(
    item.source,
  );
  const firefox = /^firefox:[a-z0-9_.-]+\/cache2$/i.test(item.source);
  return (
    (chromium &&
      ['.', 'Cache_Data', 'js', 'wasm'].includes(path.dirname(relative)) &&
      /^(?:f_[a-f\d]{6}|data_[0-3]|[a-f\d]{16}_[0-3])$/i.test(name)) ||
    (firefox && path.dirname(relative) === 'entries' && /^[a-f\d]{40}$/i.test(name))
  );
}
