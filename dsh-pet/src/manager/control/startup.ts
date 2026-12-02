/**
 * 从物理 Run 键和启动文件夹构建登录启动项预览。
 * 系统范围及未知类型只读；写前记录原态，写后核对预期状态才开放撤销。
 * 旧记录及未完成事务保留只读，不把孤立文件当成管家的操作。
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import {
  defaultCommandExecutor,
  isAccessDeniedOutput,
  resolveDefaultControlConfigDir,
  writeJsonAtomically,
} from './command-runner.ts';
import { conflict, previewRevision, readControlJournal, withJournalLock } from './control-item-journal.ts';
import { STARTUP_REGISTRY_SOURCES, queryRunValues, changeRunValue } from './startup-registry.ts';
import { resolveStartupFolders, fingerprintShortcut, readStartupFolder, moveShortcut } from './startup-folder.ts';
import {
  StartupSourceSchema,
  type StartupItem,
  type StartupSource,
  type ControlActionResult,
  type CommandExecutor,
} from './types.ts';
export {
  STARTUP_REGISTRY_SOURCES,
  STARTUP_RUN_SUBKEY,
  parseStartupRegistryOutput,
  type ParsedStartupRegistryEntry,
} from './startup-registry.ts';
export { resolveStartupFolders } from './startup-folder.ts';
/** 默认已禁用启动项备份文件名。 */
export const DISABLED_STARTUP_FILENAME = 'disabled-startup.json';
/** 已禁用启动项备份记录 schema。 */
const DisabledStartupRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  command: z.string(),
  source: StartupSourceSchema,
  location: z.string().min(1),
  requiresAdmin: z.boolean(),
  registryValueType: z.string().optional(),
  disabledAt: z.string().min(1),
  phase: z.enum(['pending', 'applied']).optional(),
  fileFingerprint: z.string().optional(),
});
/** 单条已禁用启动项备份记录。 */
export type DisabledStartupRecord = Readonly<z.infer<typeof DisabledStartupRecordSchema>>;

/** 启动项操作通用选项（支持注入路径、执行器与文件重命名函数以便完全离线测试）。 */
export interface StartupControlOptions {
  /** 可注入的安全命令执行器。 */
  readonly executor?: CommandExecutor;
  /** 用户配置目录（默认 `$DSH_HOME/dsh-pet`），用于定位 `disabled-startup.json`。 */
  readonly configDir?: string;
  /** 直接覆写备份清单文件路径（优先级高于 `configDir`）。 */
  readonly backupFilePath?: string;
  /** 覆写当前用户启动文件夹路径（单测用）。 */
  readonly userStartupDir?: string;
  /** 覆写公共启动文件夹路径（单测用）。 */
  readonly commonStartupDir?: string;
  /** 环境变量覆写（单测用），默认 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 运行平台覆写（单测用），默认 `process.platform`。 */
  readonly platform?: NodeJS.Platform;
  /** 当前时间提供器（单测用），默认 `() => new Date()`。 */
  readonly now?: () => Date;
}
/**
 * 为启动项生成稳定的 URL 安全标识（基于来源与名称大小写无关哈希）。
 *
 * @param source - 启动项来源分类。
 * @param name - 启动项名称。
 * @returns 稳定唯一 ID。
 */
export function buildStartupItemId(source: StartupSource, name: string): string {
  const digest = createHash('sha256').update(`${source}\0${name.toLowerCase()}`).digest('hex').slice(0, 16);
  return `${source}:${digest}`;
}
/** 计算 `disabled-startup.json` 绝对路径。 */
function resolveBackupFilePath(options: StartupControlOptions): string {
  if (options.backupFilePath) return options.backupFilePath;
  const configDir = options.configDir ?? resolveDefaultControlConfigDir(options.env);
  return join(configDir, DISABLED_STARTUP_FILENAME);
}

/** 版本 1 不证明系统写入已完成，保留原记录但不签发恢复预览。 */
export async function readDisabledStartupBackups(opts: StartupControlOptions = {}): Promise<DisabledStartupRecord[]> {
  const raw = await readControlJournal(resolveBackupFilePath(opts));
  if (raw === undefined) return [];
  const parsed = z
    .object({ version: z.union([z.literal(1), z.literal(2)]), items: z.array(DisabledStartupRecordSchema) })
    .parse(raw);
  return parsed.version === 1 ? parsed.items.map((record) => ({ ...record, phase: undefined })) : parsed.items;
}

function sourceReason(item: StartupItem) {
  if (item.source === 'registry-hklm' || item.source === 'folder-common')
    return '所有用户或机器级来源，只读；不会请求提升权限。';
  if (
    /^(?:securityhealth|windowsdefender|onedrivesetup|windows security)(?:\.exe)?$/i.test(item.name) ||
    /(?:%windir%|%systemroot%|[A-Z]:\\Windows)\\/i.test(item.command)
  )
    return 'Windows 核心或系统目录启动项，仅供查看。';
  if (item.source === 'folder-user' && !item.fileFingerprint) return '只支持可核对的普通用户快捷方式。';
  if (item.source === 'registry-hkcu' && !['String', 'ExpandString'].includes(item.registryValueType ?? ''))
    return '不支持无损写回该注册表类型。';
  return undefined;
}

async function activeItems(opts: StartupControlOptions): Promise<StartupItem[]> {
  if ((opts.platform ?? process.platform) !== 'win32') throw new Error('登录启动项仅可在 Windows 上读取。');
  const executor = opts.executor ?? defaultCommandExecutor;
  const { userDir, commonDir } = resolveStartupFolders(opts);
  const result: StartupItem[] = [];
  for (const spec of STARTUP_REGISTRY_SOURCES) {
    const rows = await queryRunValues(spec.hive, executor);
    for (const row of rows)
      result.push({
        id: buildStartupItemId(spec.source, row.name),
        name: row.name,
        command: row.command,
        source: spec.source,
        location: spec.fullPath,
        enabled: true,
        requiresAdmin: spec.requiresAdmin,
        registryValueType: row.valueType,
      });
  }
  for (const [dir, source] of [
    [userDir, 'folder-user'],
    [commonDir, 'folder-common'],
  ] as const) {
    for (const entry of await readStartupFolder(dir)) {
      const enabled = !entry.name.toLowerCase().endsWith('.disabled');
      const name = enabled ? entry.name : entry.name.slice(0, -'.disabled'.length);
      const location = join(dir!, name);
      const fileFingerprint =
        source === 'folder-user' && entry.regular && /\.lnk$/i.test(name)
          ? await fingerprintShortcut(join(dir!, entry.name))
          : undefined;
      result.push({
        id: buildStartupItemId(source, name),
        name,
        command: location,
        location,
        source,
        enabled,
        requiresAdmin: source === 'folder-common',
        fileFingerprint,
      });
    }
  }
  return result;
}

function buildPreview(
  item: StartupItem,
  siblings: StartupItem[],
  record: DisabledStartupRecord | undefined,
  opts: StartupControlOptions,
): StartupItem {
  let reason = sourceReason(item);
  if (siblings.length > 1) reason = '原位置与禁用位置同时存在，不会覆盖任何文件。';
  if (record) {
    const { userDir } = resolveStartupFolders(opts);
    const expected =
      item.source === 'registry-hkcu' ? STARTUP_REGISTRY_SOURCES[0].fullPath : join(userDir ?? '', item.name);
    if (
      record.phase !== 'applied' ||
      record.id !== buildStartupItemId(record.source, record.name) ||
      record.location !== expected ||
      record.name !== item.name ||
      record.source !== item.source ||
      item.enabled ||
      (item.source === 'folder-user' && (siblings.length !== 1 || record.fileFingerprint !== item.fileFingerprint))
    )
      reason = '外部变更、旧记录或未完成写入：已保留记录，不能自动撤销。';
  } else if (!item.enabled) reason = '不是管家禁用的启动项，无恢复记录。';
  return { ...item, ...(reason ? { readOnlyReason: reason } : { revision: previewRevision(item, record ?? null) }) };
}

/** 读取失败即抛出，不将权限不足、损坏的备份或不完整扫描当作空列表。 */
export async function listStartupItems(opts: StartupControlOptions = {}): Promise<StartupItem[]> {
  const [live, records] = await Promise.all([activeItems(opts), readDisabledStartupBackups(opts)]);
  const groups = new Map<string, StartupItem[]>();
  for (const item of live) {
    const group = groups.get(item.id) ?? [];
    group.push(item);
    groups.set(item.id, group);
  }
  const byId = new Map(records.map((record) => [record.id, record]));
  const result: StartupItem[] = [];
  for (const id of new Set([...groups.keys(), ...byId.keys()])) {
    const siblings = groups.get(id) ?? [];
    const record = byId.get(id);
    const item =
      siblings.find((entry) => entry.enabled) ??
      siblings[0] ??
      (record && {
        id,
        name: record.name,
        command: record.command,
        source: record.source,
        location: record.location,
        enabled: false,
        requiresAdmin: record.requiresAdmin,
        registryValueType: record.registryValueType,
        disabledAt: record.disabledAt,
      });
    if (item) result.push(buildPreview(item, siblings, record, opts));
  }
  return result.sort(
    (a, b) =>
      Number(b.enabled) - Number(a.enabled) ||
      ['registry-hkcu', 'registry-hklm', 'folder-user', 'folder-common'].indexOf(a.source) -
        ['registry-hkcu', 'registry-hklm', 'folder-user', 'folder-common'].indexOf(b.source) ||
      a.name.localeCompare(b.name),
  );
}

async function toggle(
  id: string,
  restore: boolean,
  revision: string | undefined,
  opts: StartupControlOptions,
): Promise<ControlActionResult> {
  if (!revision) return conflict('需要该启动项的最新可操作预览。');
  return withJournalLock(resolveBackupFilePath(opts), async () => {
    const item = (await listStartupItems(opts)).find((entry) => entry.id === id);
    if (!item || item.readOnlyReason || item.enabled === restore || item.revision !== revision)
      return conflict(item?.readOnlyReason);
    const records = await readDisabledStartupBackups(opts);
    const previous = records.find((entry) => entry.id === id);
    if ((restore && !previous) || (!restore && previous)) return conflict();
    const pending: DisabledStartupRecord = {
      id,
      name: item.name,
      command: item.command,
      source: item.source,
      location: item.location,
      requiresAdmin: item.requiresAdmin,
      registryValueType: item.registryValueType,
      fileFingerprint: item.fileFingerprint,
      disabledAt: (opts.now?.() ?? new Date()).toISOString(),
      phase: 'pending',
    };
    const save = (items: DisabledStartupRecord[]) =>
      writeJsonAtomically(resolveBackupFilePath(opts), { version: 2, items });
    if (!restore) await save([...records, pending]);
    const executor = opts.executor ?? defaultCommandExecutor;
    if (item.source === 'registry-hkcu') {
      const res = await changeRunValue(item, restore, executor);
      if (res.exitCode === 12) return conflict();
      if (res.exitCode !== 0)
        return {
          ok: false,
          code: isAccessDeniedOutput(res.stderr) ? 'access-denied' : 'command-failed',
          message: '启动项写入失败，请检查权限；恢复记录已保留。',
        };
    } else {
      const original = item.location,
        disabled = original + '.disabled';
      const from = restore ? disabled : original;
      if ((await fingerprintShortcut(from)) !== item.fileFingerprint) return conflict();
      const code = await moveShortcut(from, restore ? original : disabled, item.fileFingerprint!, executor);
      if (code === 12) return conflict();
      if (code !== 0)
        return {
          ok: false,
          code: 'command-failed',
          message: '快捷方式未能完成改名，目标可能已存在、被占用或权限不足。请刷新；恢复记录已保留。',
        };
    }
    const matches = (await activeItems(opts)).filter((entry) => entry.id === id);
    if (
      item.source === 'registry-hkcu' && !restore
        ? matches.length !== 0
        : matches.length !== 1 ||
          matches[0].enabled !== restore ||
          matches[0].command !== item.command ||
          matches[0].registryValueType !== item.registryValueType ||
          matches[0].fileFingerprint !== item.fileFingerprint
    )
      return conflict();
    await save(restore ? records.filter((entry) => entry.id !== id) : [...records, { ...pending, phase: 'applied' }]);
    return { ok: true, message: restore ? '已撤销本工具对该登录启动项的禁用。' : '已禁用该登录启动项，原状态已记录。' };
  });
}

/** 禁用操作绑定具体项的最新预览，不信任调用方提交的路径。 */
export function disableStartupItem(item: StartupItem, opts: StartupControlOptions = {}) {
  return toggle(item.id, false, item.revision, opts);
}
/** 仅对系统状态与本工具记录均匹配的条目执行撤销。 */
export function enableStartupItem(id: string, opts: StartupControlOptions = {}, revision?: string) {
  return toggle(id, true, revision, opts);
}

/** 通过已确认的预览请求操作；目标路径从服务器的实时清单解析。 */
export function applyStartupPreview(id: string, enabled: boolean, revision: string, opts: StartupControlOptions) {
  return toggle(id, enabled, revision, opts);
}
