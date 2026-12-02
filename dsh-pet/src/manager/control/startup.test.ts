/** 登录启动测试只注入内存 Run 值与临时启动文件夹。 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { disableStartupItem, enableStartupItem, listStartupItems, readDisabledStartupBackups } from './startup.ts';
import type { CommandExecutor } from './types.ts';

const run = { name: 'EnvHelper', command: '%LOCALAPPDATA%\\Helper.exe --silent ', valueType: 'ExpandString' };
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pet-start-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userStartupDir = join(root, 'user'),
    commonStartupDir = join(root, 'common'),
    backupFilePath = join(root, 'changes.json');
  await Promise.all([mkdir(userStartupDir), mkdir(commonStartupDir)]);
  const hkcu = new Map<string, typeof run>(),
    hklm = new Map<string, typeof run>();
  const state = { deny: false, broken: false, beforeWrite: () => {} };
  const executor: CommandExecutor = async (_cmd, _args, opts) => {
    const env = opts?.env ?? {};
    if (env.DSH_MOVE_FROM && env.DSH_MOVE_TO) {
      await assert.rejects(readFile(env.DSH_MOVE_TO), { code: 'ENOENT' });
      await rename(env.DSH_MOVE_FROM, env.DSH_MOVE_TO);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (!env.DSH_RUN_MODE)
      return {
        exitCode: 0,
        stdout: state.broken ? 'bad' : JSON.stringify([...(env.DSH_REG_HIVE === 'HKCU' ? hkcu : hklm).values()]),
        stderr: '',
      };
    const value = JSON.parse(env.DSH_RUN_EXPECTED!) as typeof run;
    assert.ok((await readFile(backupFilePath, 'utf8')).includes(value.name));
    state.beforeWrite();
    if (state.deny) return { exitCode: 1, stdout: '', stderr: 'Access is denied' };
    if (env.DSH_RUN_MODE === 'restore') {
      if (hkcu.has(value.name)) return { exitCode: 12, stdout: '', stderr: '' };
      hkcu.set(value.name, value);
    } else {
      const origin = hkcu.get(value.name);
      if (origin?.command !== value.command || origin?.valueType !== value.valueType)
        return { exitCode: 12, stdout: '', stderr: '' };
      hkcu.delete(value.name);
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  return {
    opts: { executor, userStartupDir, commonStartupDir, backupFilePath, platform: 'win32' as const },
    hkcu,
    hklm,
    state,
  };
}

test('Run 原值和展开类型不丢失；成功撤销后清除日志', async (t) => {
  const { opts, hkcu } = await fixture(t);
  hkcu.set(run.name, run);
  const [item] = await listStartupItems(opts);
  assert.equal((await disableStartupItem(item, opts)).ok, true);
  assert.equal(hkcu.size, 0);
  const [off] = await listStartupItems(opts);
  assert.ok(off.revision);
  assert.equal((await enableStartupItem(off.id, opts, off.revision)).ok, true);
  assert.deepEqual(hkcu.get(run.name), run);
  assert.deepEqual(await readDisabledStartupBackups(opts), []);
});

test('恢复遇同名值，即使内容相同也不覆盖，再次禁用不能替换备份', async (t) => {
  const { opts, hkcu } = await fixture(t);
  hkcu.set(run.name, run);
  const [item] = await listStartupItems(opts);
  await disableStartupItem(item, opts);
  const [off] = await listStartupItems(opts);
  hkcu.set(run.name, { ...run, command: 'external.exe' });
  assert.equal((await enableStartupItem(off.id, opts, off.revision)).code, 'state-conflict');
  assert.equal(hkcu.get(run.name)?.command, 'external.exe');
  const [external] = await listStartupItems(opts);
  assert.ok(external.readOnlyReason);
  assert.equal((await disableStartupItem(external, opts)).ok, false);
  assert.equal((await readDisabledStartupBackups(opts))[0].command, run.command);
});

test('写前最后一次复核拦截外部改变；拒绝访问保留未决原值', async (t) => {
  for (const deny of [false, true]) {
    const { opts, hkcu, state } = await fixture(t);
    hkcu.set(run.name, run);
    const [item] = await listStartupItems(opts);
    state.deny = deny;
    if (!deny)
      state.beforeWrite = () => {
        hkcu.set(run.name, { ...run, command: 'changed' });
      };
    const res = await disableStartupItem(item, opts);
    assert.equal(res.code, deny ? 'access-denied' : 'state-conflict');
    assert.equal((await readDisabledStartupBackups(opts))[0].phase, 'pending');
    assert.ok((await listStartupItems(opts))[0].readOnlyReason);
  }
});

test('普通快捷方式可撤销；残留 .disabled 或内容变更均不能恢复', async (t) => {
  const { opts } = await fixture(t);
  const source = join(opts.userStartupDir, 'App.lnk');
  await writeFile(source, 'original');
  let [item] = await listStartupItems(opts);
  assert.equal((await disableStartupItem(item, opts)).ok, true);
  let [off] = await listStartupItems(opts);
  assert.equal((await enableStartupItem(off.id, opts, off.revision)).ok, true);
  assert.equal(await readFile(source, 'utf8'), 'original');
  [item] = await listStartupItems(opts);
  await disableStartupItem(item, opts);
  [off] = await listStartupItems(opts);
  await writeFile(source + '.disabled', 'changed');
  assert.equal((await enableStartupItem(off.id, opts, off.revision)).ok, false);
  assert.equal(await readFile(source + '.disabled', 'utf8'), 'changed');
  await writeFile(join(opts.userStartupDir, 'Orphan.lnk.disabled'), 'orphan');
  const orphan = (await listStartupItems(opts)).find((entry) => entry.name === 'Orphan.lnk')!;
  assert.match(orphan.readOnlyReason!, /无恢复记录/);
  assert.equal((await enableStartupItem(orphan.id, opts, '0'.repeat(64))).ok, false);
});

test('快捷方式目标存在或后来被重建均只读，两侧内容和日志均保留', async (t) => {
  const { opts } = await fixture(t);
  const source = join(opts.userStartupDir, 'App.lnk');
  await writeFile(source, 'old');
  const [on] = await listStartupItems(opts);
  await writeFile(source + '.disabled', 'outside');
  assert.equal((await disableStartupItem(on, opts)).ok, false);
  assert.equal(await readFile(source + '.disabled', 'utf8'), 'outside');
  await rm(source + '.disabled');
  const [ready] = await listStartupItems(opts);
  await disableStartupItem(ready, opts);
  const [off] = await listStartupItems(opts);
  await writeFile(source, 'new');
  assert.equal((await enableStartupItem(off.id, opts, off.revision)).ok, false);
  assert.equal(await readFile(source, 'utf8'), 'new');
  assert.equal((await readDisabledStartupBackups(opts)).length, 1);
});

test('机器项、系统项、未知类型、非快捷方式仅供查看', async (t) => {
  const { opts, hkcu, hklm } = await fixture(t);
  hklm.set(run.name, run);
  hkcu.set('sys', { ...run, name: 'SecurityHealth' });
  hkcu.set('bin', { ...run, name: 'Binary', valueType: 'Binary' });
  await writeFile(join(opts.commonStartupDir, 'Shared.lnk'), 'x');
  await writeFile(join(opts.userStartupDir, 'unknown.cmd'), 'x');
  const items = await listStartupItems(opts);
  assert.equal(items.length, 5);
  for (const item of items) {
    assert.ok(item.readOnlyReason);
    assert.equal(item.revision, undefined);
  }
});

test('正确空目录和读取不完整分别处理，损坏的日志不被覆盖', async (t) => {
  const { opts, state } = await fixture(t);
  assert.deepEqual(await listStartupItems(opts), []);
  state.broken = true;
  await assert.rejects(listStartupItems(opts), /不完整/);
  state.broken = false;
  await assert.rejects(listStartupItems({ ...opts, userStartupDir: join(opts.userStartupDir, 'missing') }), /不完整/);
  await writeFile(opts.backupFilePath, 'not-json');
  await assert.rejects(listStartupItems(opts));
  assert.equal(await readFile(opts.backupFilePath, 'utf8'), 'not-json');
});

// 桌面适配器的文件操作只允许落在本例新建的临时目录，永远不执行注册表脚本。
test(
  'Windows 文件适配器在同一文件句柄核对指纹后改名，目标已存在时不覆盖',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { moveShortcut, fingerprintShortcut } = await import('./startup-folder.ts');
    const { MOVE_VERIFIED_SHORTCUT_SCRIPT } = await import('./startup-shortcut-move.ts');
    const { defaultCommandExecutor } = await import('./command-runner.ts');
    const { opts } = await fixture(t);
    const source = join(opts.userStartupDir, 'Fixture.lnk'),
      target = source + '.disabled';
    const native: CommandExecutor = async (cmd, args, options) => {
      assert.equal(args[args.length - 1], MOVE_VERIFIED_SHORTCUT_SCRIPT);
      for (const key of ['DSH_MOVE_TO', 'DSH_MOVE_FROM'])
        assert.ok([source, target].includes(options?.env?.[key] ?? ''));
      return defaultCommandExecutor(cmd, args, options);
    };
    await writeFile(source, 'synthetic shortcut');
    const hash = (await fingerprintShortcut(source))!;
    assert.equal(await moveShortcut(source, target, 'invalid', native), 12);
    assert.equal(await moveShortcut(source, target, hash, native), 0);
    await writeFile(source, 'new');
    assert.notEqual(await moveShortcut(target, source, hash, native), 0);
    assert.equal(await readFile(source, 'utf8'), 'new');
    assert.equal(await readFile(target, 'utf8'), 'synthetic shortcut');
    await rm(source);
    assert.equal(await moveShortcut(target, source, hash, native), 0);
  },
);
