/** 经典菜单键名保护、稳定 ID 与独立解析契约。 */
import { createHash } from 'node:crypto';
import { z } from 'zod';

/** 内置 Windows 资源管理器核心右键项保护白名单（统一小写比对，拒绝禁用）。 */
export const PROTECTED_CONTEXT_MENU_KEYS: ReadonlySet<string> = new Set([
  'open',
  'opennew',
  'opennewwindow',
  'openas',
  'openwith',
  'open with',
  'runas',
  'runasuser',
  'print',
  'printto',
  'edit',
  'find',
  'explore',
  'properties',
  'delete',
  'rename',
  'cut',
  'copy',
  'paste',
  'new',
  'workfolders',
  'sharing',
  'modernsharing',
  'copyaspathmenu',
  'copyaspath',
  'cmd',
  'powershell',
  'pintohome',
  'pintostartscreen',
  'pintotaskbar',
  'sendto',
  'encryption',
  'offline files',
  'windows.modernshare',
  'windows.share',
  'windows.openwith',
  '{f81e9010-6ea4-11ce-a7ff-00aa003ca9f6}',
  '{d969a300-e7ff-11d0-a93b-00a0c90f2719}',
  '{596ab062-b4d2-4215-9f74-e9109b0a8153}',
  '{a2a9545d-a0c2-42b4-9708-a0b2badd77c8}',
]);
/** 原始 shell 子项解析结构。 */
export interface ParsedShellContextMenuEntry {
  readonly keyName: string;
  readonly label: string;
  readonly command: string;
  readonly icon: string;
  readonly enabled: boolean;
}

/** 原始 shellex 子项解析结构。 */
export interface ParsedShellexContextMenuEntry {
  readonly keyName: string;
  readonly clsid: string;
  readonly enabled: boolean;
}

/** 为右键菜单注册表路径生成稳定唯一 ID。 */
export function buildContextMenuItemId(registryPath: string): string {
  const digest = createHash('sha256').update(registryPath.toLowerCase()).digest('hex').slice(0, 16);
  return `ctxmenu:${digest}`;
}

/**
 * 判断右键菜单子键名或 CLSID 是否命中 Windows 核心保护白名单。
 *
 * @param keyName - 注册表子键名。
 * @param clsid - 可选 CLSID（会剥离可能存在的 `-` 禁用前缀后再比对）。
 * @returns 命中保护白名单时返回 true。
 */
export function isProtectedContextMenuKey(keyName: string, clsid?: string): boolean {
  const normalizedKey = keyName.trim().toLowerCase();
  if (normalizedKey !== '' && PROTECTED_CONTEXT_MENU_KEYS.has(normalizedKey)) return true;
  if (clsid) {
    const cleanClsid = clsid.trim().replace(/^-+/, '').toLowerCase();
    if (cleanClsid !== '' && PROTECTED_CONTEXT_MENU_KEYS.has(cleanClsid)) return true;
  }
  return false;
}

/** 解析静态命令展示数据，损坏输出不能作为“没有菜单”。 */
export function parseShellContextMenuOutput(stdout: string): ParsedShellContextMenuEntry[] {
  const rows = z
    .array(
      z.object({
        keyName: z.string().min(1),
        muiVerb: z.string().optional(),
        defaultLabel: z.string().optional(),
        command: z.string().optional(),
        icon: z.string().optional(),
        legacyDisabled: z.boolean(),
      }),
    )
    .parse(JSON.parse(stdout));
  return rows.map((row) => ({
    keyName: row.keyName,
    label: row.muiVerb || row.defaultLabel || row.keyName,
    command: row.command ?? '',
    icon: row.icon ?? '',
    enabled: !row.legacyDisabled,
  }));
}

/** 动态扩展状态只用于显示，不从 CLSID 推断可写性。 */
export function parseShellexContextMenuOutput(stdout: string): ParsedShellexContextMenuEntry[] {
  return z
    .array(z.object({ keyName: z.string().min(1), clsid: z.string() }))
    .parse(JSON.parse(stdout))
    .map((row) => ({ ...row, enabled: !row.clsid.startsWith('-') }));
}

/** 仅支持已识别键名与可执行文件同时吻合的静态动词；其余只展示。 */
export function supportedMenuOwner(keyName: string, command: string): string | undefined {
  const target = /^(?:"([A-Z]:\\[^"\r\n]+\.exe)"|([A-Z]:\\[^\s"\r\n]+\.exe))(?:\s|$)/i.exec(command);
  const fullPath = target?.[1] ?? target?.[2];
  if (!fullPath || /\\(?:windows|system32|syswow64)\\/i.test(fullPath) || /(?:^|\\)\.{1,2}(?:\\|$)/.test(fullPath))
    return undefined;
  const executable = fullPath.split('\\').pop()?.toLowerCase();
  const products = [
    { key: /^vscode$/i, exe: 'code.exe', owner: 'Visual Studio Code' },
    { key: /^vscodeinsiders$/i, exe: 'code - insiders.exe', owner: 'Visual Studio Code Insiders' },
    { key: /^(?:git_shell|git(?:_|\s)?bash(?:\s?here)?)$/i, exe: 'git-bash.exe', owner: 'Git for Windows' },
    { key: /^git(?:_|\s)?gui(?:\s?here)?$/i, exe: 'git-gui.exe', owner: 'Git for Windows' },
  ];
  return products.find((product) => product.key.test(keyName) && product.exe === executable)?.owner;
}
