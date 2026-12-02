/**
 * 管理可识别的当前用户静态经典菜单。动态扩展和机器来源不写入。
 * 写前保留原始状态，只有同一条目、同一工具标记仍匹配时才能撤销。
 * 正在写入或写入失败的记录始终保留，以便人工核对。
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import {
  defaultCommandExecutor,
  isAccessDeniedOutput,
  resolveDefaultControlConfigDir,
  writeJsonAtomically,
} from './command-runner.ts';
import { conflict, previewRevision, readControlJournal, withJournalLock } from './control-item-journal.ts';
import { CONTEXT_MENU_SCAN_LOCATIONS, changeMenuMarker, readMenuRows, type MenuRow } from './context-menu-registry.ts';
import { buildContextMenuItemId, isProtectedContextMenuKey, supportedMenuOwner } from './context-menu-policy.ts';
import type { CommandExecutor, ContextMenuCategory, ContextMenuItem, ControlActionResult } from './types.ts';
export { CONTEXT_MENU_SCAN_LOCATIONS, type ContextMenuScanLocation } from './context-menu-registry.ts';
export {
  PROTECTED_CONTEXT_MENU_KEYS,
  buildContextMenuItemId,
  isProtectedContextMenuKey,
  parseShellContextMenuOutput,
  parseShellexContextMenuOutput,
  type ParsedShellContextMenuEntry,
  type ParsedShellexContextMenuEntry,
} from './context-menu-policy.ts';

/** 自有变更日志，不从当前系统状态猜测恢复值。 */
export const DISABLED_CONTEXT_MENU_FILENAME = 'disabled-context-menu.json';
const commonRecord = z.object({
  id: z.string(),
  keyName: z.string(),
  registryPath: z.string(),
  disabledAt: z.string(),
});
const legacyRecord = commonRecord.extend({ originalClsid: z.string() });
const markerRecord = commonRecord.extend({
  original: z.null(),
  marker: z.string().startsWith('dsh-pet:'),
  identity: z.string(),
  phase: z.enum(['pending', 'applied']),
});
const recordSchema = z.union([legacyRecord, markerRecord]);
/** 老的动态扩展记录保留，但不构成修改 CLSID 的授权。 */
export type DisabledContextMenuRecord = z.infer<typeof recordSchema>;
/** 额外的右键项受保护判定回调。 */
export type ProtectedContextMenuPredicate = (
  item: Pick<ContextMenuItem, 'keyName' | 'registryPath' | 'category'>,
) => boolean;

/** 右键菜单管理操作选项。 */
export interface ContextMenuControlOptions {
  /** 可注入的安全命令执行器。 */
  readonly executor?: CommandExecutor;
  /** 用户配置目录（默认 `$DSH_HOME/dsh-pet`），用于存放 `disabled-context-menu.json`。 */
  readonly configDir?: string;
  /** 直接覆写备份清单文件路径（优先级高于 `configDir`）。 */
  readonly backupFilePath?: string;
  /** 可选分类筛选（仅在 `listContextMenuItems` 时生效）。 */
  readonly category?: ContextMenuCategory;
  /** 外部扩展的右键保护判定回调。 */
  readonly isProtectedContextMenu?: ProtectedContextMenuPredicate;
  /** 环境变量覆写（单测用），默认 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 运行平台覆写（单测用），默认 `process.platform`。 */
  readonly platform?: NodeJS.Platform;
  /** 当前时间提供器（单测用），默认 `() => new Date()`。 */
  readonly now?: () => Date;
}

function journalPath(opts: ContextMenuControlOptions) {
  return (
    opts.backupFilePath ??
    join(opts.configDir ?? resolveDefaultControlConfigDir(opts.env), DISABLED_CONTEXT_MENU_FILENAME)
  );
}

/** 旧版仅允许作为只读记录读取；新写入使用版本 2。 */
export async function readDisabledContextMenuBackups(
  opts: ContextMenuControlOptions = {},
): Promise<DisabledContextMenuRecord[]> {
  const raw = await readControlJournal(journalPath(opts));
  if (raw === undefined) return [];
  return z
    .union([
      z.object({ version: z.literal(1), items: z.array(legacyRecord) }),
      z.object({ version: z.literal(2), items: z.array(recordSchema) }),
    ])
    .parse(raw).items;
}

function identity(row: MenuRow) {
  return previewRevision(row.root, row.keyName, row.label, row.command, row.icon, row.simple, row.clsid);
}

function inspectRow(
  row: MenuRow,
  records: DisabledContextMenuRecord[],
  mixed: boolean,
  opts: ContextMenuControlOptions,
): ContextMenuItem {
  const root = CONTEXT_MENU_SCAN_LOCATIONS[row.root];
  const registryPath = root.fullPath + '\\' + row.keyName;
  const id = buildContextMenuItemId(registryPath);
  const record = records.find((entry) => entry.id === id);
  const owner = supportedMenuOwner(row.keyName, row.command);
  const protectedKey =
    isProtectedContextMenuKey(row.keyName, row.clsid) ||
    !!opts.isProtectedContextMenu?.({ keyName: row.keyName, registryPath, category: root.category });
  const enabled = root.handlerKind === 'shell' ? row.marker === null : !row.clsid.startsWith('-');
  let reason: string | undefined;
  if (protectedKey) reason = 'Windows 核心菜单，系统保护';
  else if (root.handlerKind === 'shellex' || !row.simple) reason = '动态扩展、级联或非标准命令，仅供查看';
  else if (root.hive !== 'HKCU' || mixed) reason = '机器级、合并视图或归属不明确，仅供查看';
  else if (!owner) reason = '未识别为支持的第三方静态命令';
  else if (
    record &&
    (!('marker' in record) ||
      record.phase !== 'applied' ||
      record.marker !== row.marker ||
      record.identity !== identity(row))
  )
    reason = '恢复记录与当前状态冲突或未完成，记录已保留';
  else if (!enabled && !record) reason = '不是管家禁用的菜单，无恢复记录';
  return {
    id,
    registryPath,
    keyName: row.keyName,
    label: row.label,
    category: root.category,
    scene: root.scene,
    handlerKind: root.handlerKind,
    hive: root.hive,
    command: row.command || row.clsid,
    icon: row.icon || undefined,
    clsid: row.clsid || undefined,
    owner: protectedKey ? 'Windows' : (owner ?? '未核实'),
    enabled,
    protected: protectedKey,
    requiresAdmin: root.requiresAdmin,
    ...(reason ? { readOnlyReason: reason } : { revision: previewRevision(row, record ?? null) }),
  };
}

async function snapshot(opts: ContextMenuControlOptions) {
  if ((opts.platform ?? process.platform) !== 'win32') throw new Error('经典右键菜单仅可在 Windows 上读取。');
  const [rows, records] = await Promise.all([
    readMenuRows(opts.executor ?? defaultCommandExecutor),
    readDisabledContextMenuBackups(opts),
  ]);
  const groups = new Map<string, MenuRow[]>();
  for (const row of rows) {
    const root = CONTEXT_MENU_SCAN_LOCATIONS[row.root];
    const key = [root.scene, root.handlerKind, row.keyName.toLowerCase()].join(':');
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const entries = [...groups.values()].flatMap((group) => {
    const physical = group.filter((row) => CONTEXT_MENU_SCAN_LOCATIONS[row.root].hive !== 'HKCR');
    const merged = group.find((row) => CONTEXT_MENU_SCAN_LOCATIONS[row.root].hive === 'HKCR');
    return (physical.length ? physical : group).map((row) => {
      const mixed =
        physical.length > 1 ||
        (!!merged && identity({ ...merged, root: row.root }) !== identity(row)) ||
        (!!merged && merged.marker !== row.marker);
      return { row, item: inspectRow(row, records, mixed, opts) };
    });
  });
  return { entries, records };
}

/** 读取受支持的经典菜单位置；读取失败向上传播，不冒充空列表。 */
export async function listContextMenuItems(opts: ContextMenuControlOptions = {}): Promise<ContextMenuItem[]> {
  const { entries, records } = await snapshot(opts);
  const items = entries.map((entry) => entry.item);
  for (const record of records) {
    if (items.some((item) => item.id === record.id)) continue;
    const root = CONTEXT_MENU_SCAN_LOCATIONS.find(
      (loc) => (loc.fullPath + '\\' + record.keyName).toLowerCase() === record.registryPath.toLowerCase(),
    );
    if (!root) throw new Error('右键菜单恢复记录位置无法核对。');
    items.push({
      id: record.id,
      keyName: record.keyName,
      label: record.keyName,
      registryPath: record.registryPath,
      hive: root.hive,
      category: root.category,
      scene: root.scene,
      handlerKind: root.handlerKind,
      command: '',
      enabled: false,
      protected: false,
      requiresAdmin: root.requiresAdmin,
      readOnlyReason: '原位置已不存在；保留记录，不能恢复。',
    });
  }
  return items
    .filter((item) => !opts.category || item.category === opts.category)
    .sort((left, right) => left.label.localeCompare(right.label));
}

async function toggle(
  item: Pick<ContextMenuItem, 'id' | 'revision' | 'readOnlyReason'>,
  restore: boolean,
  opts: ContextMenuControlOptions,
): Promise<ControlActionResult> {
  if (!item.revision)
    return { ok: false, code: 'protected-target', message: item.readOnlyReason ?? '需要受支持条目的最新预览。' };
  return withJournalLock(journalPath(opts), async () => {
    const { entries, records } = await snapshot(opts);
    const selected = entries.find((entry) => entry.item.id === item.id);
    if (
      !selected ||
      selected.item.readOnlyReason ||
      selected.item.revision !== item.revision ||
      selected.item.enabled === restore
    )
      return conflict();
    const existing = records.find((record) => record.id === item.id);
    const record = existing && 'marker' in existing ? existing : undefined;
    if ((restore && !record) || (!restore && existing)) return conflict();
    const marker = record?.marker ?? 'dsh-pet:' + randomUUID();
    const pending = {
      id: item.id,
      keyName: selected.row.keyName,
      registryPath: selected.item.registryPath,
      original: null,
      marker,
      identity: identity(selected.row),
      disabledAt: (opts.now?.() ?? new Date()).toISOString(),
      phase: 'pending' as const,
    };
    const save = (items: DisabledContextMenuRecord[]) => writeJsonAtomically(journalPath(opts), { version: 2, items });
    if (!restore) await save([...records, pending]);
    const executor = opts.executor ?? defaultCommandExecutor;
    const res = await changeMenuMarker(executor, selected.row, marker, restore);
    if (res.exitCode === 12) return conflict();
    if (res.exitCode !== 0)
      return {
        ok: false,
        code: isAccessDeniedOutput(res.stderr) ? 'access-denied' : 'command-failed',
        message: '右键菜单写入失败，请检查权限；原值记录已保留。',
      };
    const after = (await readMenuRows(executor)).find(
      (row) => row.root === selected.row.root && row.keyName === selected.row.keyName,
    );
    if (!after || after.marker !== (restore ? null : marker) || identity(after) !== pending.identity) return conflict();
    await save(
      restore ? records.filter((entry) => entry.id !== item.id) : [...records, { ...pending, phase: 'applied' }],
    );
    return { ok: true, message: restore ? '已撤销管家对该菜单的禁用。' : '已隐藏该经典菜单，可从此处撤销。' };
  });
}

/** 按预览禁用一个已识别的当前用户静态菜单。 */
export function disableContextMenuItem(item: ContextMenuItem, opts: ContextMenuControlOptions = {}) {
  return toggle(item, false, opts);
}
/** 仅撤销带有本工具标记、身份与日志一致的菜单。 */
export function enableContextMenuItem(item: ContextMenuItem, opts: ContextMenuControlOptions = {}) {
  return toggle(item, true, opts);
}

/** 服务门面只接受 ID、方向与预览版本，绝不接受客户端注册表路径。 */
export function applyMenuPreview(id: string, enabled: boolean, revision: string, opts: ContextMenuControlOptions) {
  return toggle({ id, revision }, enabled, opts);
}
