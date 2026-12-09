/** 仅使用内存注册表与每例独立的临时日志，不运行 PowerShell。 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import {
  CONTEXT_MENU_SCAN_LOCATIONS as locations,
  applyMenuPreview,
  disableContextMenuItem,
  enableContextMenuItem,
  listContextMenuItems,
  readDisabledContextMenuBackups,
} from './context-menu.ts';
import type { CommandExecutor } from './types.ts';
import type { MenuRow } from './context-menu-registry.ts';

function verb(hive = 'HKCU', scene = 'file', handlerKind = 'shell', patch: Partial<MenuRow> = {}): MenuRow {
  return {
    root: locations.findIndex((root) => root.hive === hive && root.scene === scene && root.handlerKind === handlerKind),
    keyName: 'VSCode',
    command: '"C:\\Apps\\Code.exe" "%1"',
    label: '通过 Code 打开',
    icon: '',
    clsid: '',
    simple: true,
    marker: null,
    ...patch,
  };
}
async function fixture(t: TestContext, rows: MenuRow[]) {
  const dir = await mkdtemp(join(tmpdir(), 'pet-menu-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const backupFilePath = join(dir, 'changes.json');
  const state = { deny: false, invalid: false, failScan: false, writes: 0, beforeWrite: () => {} };
  const executor: CommandExecutor = async (_command, _args, opts) => {
    const env = opts?.env ?? {};
    if (env.DSH_MENU_LOCATIONS)
      return { exitCode: state.failScan ? 1 : 0, stderr: '', stdout: state.invalid ? 'null' : JSON.stringify(rows) };
    assert.ok(env.DSH_MENU_EXPECTED);
    const expected = JSON.parse(env.DSH_MENU_EXPECTED) as MenuRow;
    assert.ok((await readFile(backupFilePath, 'utf8')).includes(expected.keyName), '写前必须已有原值记录');
    state.beforeWrite();
    const row = rows.find((row) => row.root === expected.root && row.keyName === expected.keyName);
    if (state.deny) return { exitCode: 1, stderr: 'Access is denied', stdout: '' };
    if (!row || row.marker !== expected.marker || row.command !== expected.command || !row.simple)
      return { exitCode: 12, stderr: '', stdout: '' };
    row.marker = env.DSH_MENU_MODE === 'disable' ? env.DSH_MENU_MARKER! : null;
    state.writes++;
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  return { opts: { executor, platform: 'win32' as const, backupFilePath }, state };
}

test('同一菜单按原记录还原；失效的预览不能重复提交', async (t) => {
  const rows = [verb()];
  const { opts, state } = await fixture(t, rows);
  const [on] = await listContextMenuItems(opts);
  assert.equal(on.owner, 'Visual Studio Code');
  assert.ok(on.revision);
  assert.equal((await disableContextMenuItem(on, opts)).ok, true);
  assert.match(rows[0].marker!, /^dsh-pet:/);
  const [record] = await readDisabledContextMenuBackups(opts);
  assert.ok('original' in record && record.original === null);
  assert.equal((await disableContextMenuItem(on, opts)).code, 'state-conflict');
  const [off] = await listContextMenuItems(opts);
  assert.ok(off.revision);
  assert.notEqual(off.revision, on.revision);
  assert.equal((await enableContextMenuItem(off, opts)).ok, true);
  assert.equal(rows[0].marker, null);
  assert.deepEqual(await readDisabledContextMenuBackups(opts), []);
  assert.equal(state.writes, 2);
});

test('只读来源：动态扩展、委派命令、机器、合并歧义、核心、未识别第三方和非管家禁用', async (t) => {
  const rows = [
    verb('HKCU', 'file', 'shellex'),
    verb('HKCR', 'folder', 'shellex'),
    verb('HKCU', 'background', 'shellex'),
    verb('HKCU', 'folder', 'shell', { simple: false }),
    verb('HKLM', 'file', 'shell'),
    verb(),
    verb('HKCR', 'background', 'shell', { keyName: 'Other' }),
    verb('HKCU', 'file', 'shell', { keyName: 'open' }),
    verb('HKCU', 'file', 'shell', { keyName: 'Unknown' }),
    verb('HKCU', 'background', 'shell', { marker: '' }),
    verb('HKCU', 'folder', 'shell', { keyName: 'git_gui', command: '"C:\\Windows\\system32\\cmd.exe"' }),
  ];
  const { opts, state } = await fixture(t, rows);
  const items = await listContextMenuItems(opts);
  assert.equal(items.length, rows.length);
  for (const item of items) {
    assert.ok(item.readOnlyReason);
    assert.equal(item.revision, undefined);
    assert.equal((await applyMenuPreview(item.id, !item.enabled, 'a'.repeat(64), opts)).ok, false);
  }
  assert.equal(state.writes, 0);
  assert.deepEqual(new Set(items.map((item) => item.scene)), new Set(['file', 'folder', 'background']));
});

test('外部标记、目标变化或目标消失时保留记录且不恢复', async (t) => {
  const rows = [verb()];
  const { opts, state } = await fixture(t, rows);
  const [on] = await listContextMenuItems(opts);
  await disableContextMenuItem(on, opts);
  const [off] = await listContextMenuItems(opts);
  rows[0].marker = 'outside';
  assert.equal((await enableContextMenuItem(off, opts)).ok, false);
  const [changed] = await listContextMenuItems(opts);
  assert.ok(changed.readOnlyReason);
  rows.pop();
  const [missing] = await listContextMenuItems(opts);
  assert.match(missing.readOnlyReason!, /不存在/);
  assert.equal((await readDisabledContextMenuBackups(opts)).length, 1);
  assert.equal(state.writes, 1);
});

test('写入权限失败或最终比对冲突保留未决日志，拒绝重试覆盖', async (t) => {
  for (const deny of [true, false]) {
    const rows = [verb()];
    const { opts, state } = await fixture(t, rows);
    const [on] = await listContextMenuItems(opts);
    state.deny = deny;
    if (!deny)
      state.beforeWrite = () => {
        rows[0].command = 'other.exe';
      };
    const failed = await disableContextMenuItem(on, opts);
    assert.equal(failed.code, deny ? 'access-denied' : 'state-conflict');
    assert.equal(state.writes, 0);
    const [record] = await readDisabledContextMenuBackups(opts);
    assert.ok('phase' in record && record.phase === 'pending');
    assert.ok((await listContextMenuItems(opts))[0].readOnlyReason);
  }
});

test('有效空数组、读取失败、格式损坏与不受支持的平台不是同一结果', async (t) => {
  const { opts, state } = await fixture(t, []);
  assert.deepEqual(await listContextMenuItems(opts), []);
  state.failScan = true;
  await assert.rejects(listContextMenuItems(opts), /不完整/);
  state.failScan = false;
  state.invalid = true;
  await assert.rejects(listContextMenuItems(opts), /不完整/);
  await assert.rejects(listContextMenuItems({ ...opts, platform: 'linux' }), /Windows/);
  state.invalid = false;
  await writeFile(opts.backupFilePath, '{bad');
  await assert.rejects(listContextMenuItems(opts));
});
