/** 用独占临时目录和注入的卷/监听适配器验证授权、零扫描和增量失效。 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath, stat, truncate, utimes, symlink, rename } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { createSpaceService, type SpaceOptions } from './index.ts';
import { SPACE_LIMITS } from './ledger.ts';
import { scanSpaceRoot } from './traverse.ts';

async function fixture(t: TestContext) {
  const temp = await realpath(tmpdir());
  const dir = await mkdtemp(join(temp, 'space-fixture-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(dir)), temp);
    assert.match(basename(dir), /^space-fixture-/);
    await rm(dir, { recursive: true, force: true });
  });
  const left = join(dir, 'left'),
    right = join(dir, 'right');
  await mkdir(join(left, 'nested'), { recursive: true });
  await mkdir(right);
  await writeFile(join(left, 'nested', 'payload.bin'), '123');
  await writeFile(join(right, 'one.txt'), 'abcd');
  const watches = new Map<string, () => void>();
  const scans: string[] = [];
  let clock = 1_000_000;
  let probes = 0;
  const options: SpaceOptions = {
    ledgerPath: join(dir, 'store', 'space.json'),
    now: () => clock,
    volume: async (path, now) => {
      probes++;
      return { path, totalBytes: 9000, freeBytes: 3000, checkedAtMs: now() };
    },
    subscribe: (path, change) => {
      watches.set(path, change);
      return () => {
        watches.delete(path);
      };
    },
    scan: (path, ctx) => {
      scans.push(path);
      return scanSpaceRoot(path, ctx);
    },
  };
  const space = createSpaceService(options);
  t.after(() => space.dispose());
  return {
    left,
    right,
    dir,
    space,
    options,
    scans,
    watches,
    advance: () => {
      clock += SPACE_LIMITS.ttlMs;
    },
    probes: () => probes,
  };
}

test('连续十次打开首页：无根和有基线各十次，零次隐式扫描', async (t) => {
  const f = await fixture(t);
  for (let n = 0; n < 10; n++) assert.equal((await f.space.snapshot()).scanCount, 0);
  assert.equal(f.probes(), 1);
  assert.deepEqual(f.scans, []);
  const first = await f.space.baseline(f.left, true);
  const root = first.roots[0]!;
  assert.equal(root.baseline?.totalBytes, 3);
  assert.equal(root.baseline?.largeFiles[0]?.relativePath, join('nested', 'payload.bin'));
  for (let n = 0; n < 10; n++) {
    const next = await f.space.snapshot();
    assert.equal(next.roots[0]?.freshness, 'fresh');
    assert.equal(next.scanCount, 1);
  }
  await f.space.refresh(root.rootId);
  assert.deepEqual(f.scans, [f.left]);
});
test('子文件内容变化且目录 mtime 未变：只补对应授权根，量化净变化', async (t) => {
  const f = await fixture(t);
  const first = (await f.space.baseline(f.left, true)).roots[0]!;
  const second = (await f.space.baseline(f.right, true)).roots.find((root) => root.rootDir === f.right)!;
  const before = await stat(f.left);
  await truncate(join(f.left, 'nested', 'payload.bin'), 104);
  await utimes(f.left, before.atime, before.mtime);
  f.watches.get(join(f.left, 'nested'))!();
  const viewed = await f.space.snapshot();
  assert.equal(viewed.roots.find((root) => root.rootId === first.rootId)?.freshness, 'dirty');
  assert.equal(viewed.roots.find((root) => root.rootId === second.rootId)?.freshness, 'fresh');
  const updated = await f.space.refresh(first.rootId);
  const changed = updated.roots.find((root) => root.rootId === first.rootId)!;
  assert.equal(changed.deltaBytes, 101);
  assert.match(changed.explanation, /nested/);
  assert.notEqual(changed.baseline?.baselineId, first.baseline?.baselineId);
  assert.deepEqual(f.scans, [f.left, f.right, f.left]);
});
test('到期与重启：缓存可读，离线记录不建立监听，也不自动补扫', async (t) => {
  const f = await fixture(t);
  const root = (await f.space.baseline(f.left, true)).roots[0]!;
  f.advance();
  assert.equal((await f.space.snapshot()).roots[0]?.freshness, 'expired');
  const goal = await f.space.target(1.25);
  assert.equal(goal.safeBytes, 0);
  assert.equal(goal.shortfallBytes, 1_250_000_000);
  await f.space.refresh(root.rootId);
  f.space.dispose();
  const reopened = createSpaceService(f.options);
  t.after(() => reopened.dispose());
  const snap = await reopened.snapshot();
  assert.equal(snap.roots[0]?.freshness, 'offline');
  assert.equal(snap.scanCount, 0);
  assert.equal(snap.targetGb, 1.25);
  assert.equal(f.watches.size, 0);
  await reopened.ignore(root.rootId, true);
  await assert.rejects(reopened.refresh(root.rootId), /恢复关注/);
  const third = createSpaceService(f.options);
  t.after(() => third.dispose());
  assert.equal((await third.snapshot()).roots[0]?.freshness, 'ignored');
  assert.equal((await third.ignore(root.rootId, false)).roots[0]?.freshness, 'offline');
});
test('取消刷新保留历史测量，忽略目录会解除监听', async (t) => {
  const f = await fixture(t);
  const root = (await f.space.baseline(f.left, true)).roots[0]!;
  f.space.dispose();
  let started!: () => void;
  const entered = new Promise<void>((done) => {
    started = done;
  });
  const live = createSpaceService({
    ...f.options,
    scan: async (_path, ctx) => {
      started();
      return new Promise((_done, reject) =>
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }),
      );
    },
  });
  t.after(() => live.dispose());
  const work = live.refresh(root.rootId);
  const stopped = assert.rejects(work, /扫描已取消/);
  await entered;
  assert.equal((await live.snapshot()).roots[0]?.freshness, 'scanning');
  await live.cancel(root.rootId);
  await stopped;
  assert.deepEqual((await live.snapshot()).roots[0]?.baseline, root.baseline);
});
test('条目预算截断：部分结果不得伪造增量；表大小与时间来源可见', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.left, 'two.txt'), 'x');
  const limited = createSpaceService({
    ...f.options,
    scan: (path, ctx) => scanSpaceRoot(path, { ...ctx, limits: { entries: 1 } }),
  });
  t.after(() => limited.dispose());
  const root = (await limited.baseline(f.left, true)).roots[0]!;
  assert.equal(root.freshness, 'partial');
  assert.equal(root.baseline?.visitedEntries, 1);
  assert.equal(root.baseline?.truncated, true);
  assert.ok(root.baseline?.reasons.includes('entry-limit'));
  assert.ok(root.baseline!.checkedAtMs >= root.baseline!.startedAtMs);
  assert.equal((await limited.refresh(root.rootId)).roots[0]?.deltaBytes, null);
});
test('只授权具体本机目录：拒绝网络、链接、嵌套根及未授权基线', async (t) => {
  const f = await fixture(t);
  for (const path of ['//host/share', String.fromCharCode(92).repeat(2) + 'server/share', 'relative'])
    await assert.rejects(f.space.baseline(path, true), /本机目录/);
  await assert.rejects(f.space.baseline(f.left, false), /授权/);
  await assert.rejects(f.space.baseline(f.dir, true), /账本/);
  await symlink(f.right, join(f.left, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const root = (await f.space.baseline(f.left, true)).roots[0]!;
  assert.equal(root.baseline?.fileCount, 1);
  assert.ok(root.baseline!.skippedEntries > 0);
  await assert.rejects(f.space.baseline(join(f.left, 'link'), true), /链接/);
  await assert.rejects(f.space.baseline(join(f.left, 'nested'), true), /重叠/);
});

test('原生目录监听：改写已有的深层文件会将该根标脏，不依赖目录 mtime 或后台扫描', async (t) => {
  const f = await fixture(t);
  const native = createSpaceService({ ...f.options, subscribe: undefined });
  t.after(() => native.dispose());
  const initial = (await native.baseline(f.left, true)).roots[0]!;
  assert.equal(initial.freshness, 'fresh');
  await writeFile(join(f.left, 'nested', 'payload.bin'), 'longer-content');
  const until = Date.now() + 3000;
  let snap = await native.snapshot();
  while (snap.roots[0]?.freshness !== 'dirty' && Date.now() < until) {
    await new Promise((done) => setTimeout(done, 10));
    snap = await native.snapshot();
  }
  assert.equal(snap.roots[0]?.freshness, 'dirty');
  assert.equal(snap.scanCount, 1);
  assert.equal((await native.refresh(initial.rootId)).roots[0]?.baseline?.totalBytes, 14);
});
test('监听不可用时提供缓存但不承诺新鲜，主动核对才重新遍历', async (t) => {
  const f = await fixture(t);
  const native = createSpaceService({
    ...f.options,
    subscribe: () => {
      throw new Error('watch unavailable');
    },
  });
  t.after(() => native.dispose());
  const root = (await native.baseline(f.left, true)).roots[0]!;
  assert.equal(root.freshness, 'unwatched');
  await native.snapshot();
  assert.equal(f.scans.length, 1);
  assert.equal((await native.refresh(root.rootId)).scanCount, 2);
});

test('按文件证据汇总完整观察范围，视频或可执行文件不武断称为录屏或安装包', async (t) => {
  const f = await fixture(t);
  const examples = [
    ['Captures/demo.mkv', 'recording'],
    ['other/movie.mp4', 'video'],
    ['kit.msi', 'installer'],
    ['llm.gguf', 'model'],
    ['guest.vhdx', 'virtual-disk'],
    ['.gradle/caches/part.dat', 'dev-cache'],
    ['store.sqlite3', 'database'],
    ['utility.exe', 'unknown'],
  ] as const;
  for (const [name] of examples) {
    const path = join(f.left, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'hi');
  }
  const snap = await f.space.baseline(f.left, true);
  const root = snap.roots[0]!;
  for (const [, kind] of examples) assert.ok(root.purposes.some((p) => p.kind === kind && p.evidence.length));
  assert.equal(root.purposes.find((p) => p.kind === 'unknown')?.fileCount, 2);
  assert.equal(
    root.purposes.reduce((s, p) => s + p.bytes, 0),
    root.baseline!.totalBytes,
  );
  assert.equal(snap.potentialBytes, null);
  assert.equal(snap.verifiedFreedBytes, 0);
  const reopened = createSpaceService(f.options);
  t.after(() => reopened.dispose());
  assert.deepEqual((await reopened.snapshot()).roots[0]?.purposes, root.purposes);
});
test('最近增长只比较同卷可比的基线，按净增字节降序，并排除已忽略范围', async (t) => {
  const f = await fixture(t);
  const left = (await f.space.baseline(f.left, true)).roots[0]!;
  const right = (await f.space.baseline(f.right, true)).roots.find((r) => r.rootDir === f.right)!;
  f.advance();
  await writeFile(join(f.left, 'added'), '123456');
  await writeFile(join(f.right, 'added'), '123');
  await f.space.refresh(left.rootId);
  const snap = await f.space.refresh(right.rootId);
  assert.deepEqual(
    snap.recentGrowth.map((r) => [r.rootId, r.deltaBytes]),
    [
      [left.rootId, 6],
      [right.rootId, 3],
    ],
  );
  assert.ok(snap.recentGrowth.every((row) => row.toMs > row.fromMs));
  await f.space.ignore(left.rootId, true);
  assert.deepEqual(
    (await f.space.snapshot()).recentGrowth.map((r) => r.rootId),
    [right.rootId],
  );
});
test(
  '实际两卷：容量、条件候选、目标与增长均不跨卷拼接，十次切卷不触发扫描',
  { skip: !process.env.DSH_TEST_ARCHIVE_SCRATCH },
  async (t) => {
    const f = await fixture(t);
    const parent = await realpath(process.env.DSH_TEST_ARCHIVE_SCRATCH!);
    const other = await mkdtemp(join(parent, 'space-vol-fixture-'));
    t.after(async () => {
      assert.equal(dirname(await realpath(other)), parent);
      assert.ok(basename(other).startsWith('space-vol-fixture-'));
      await rm(other, { recursive: true, force: true });
    });
    await writeFile(join(other, 'only.txt'), '12345');
    const homeDev = (await stat(f.left, { bigint: true })).dev.toString(),
      otherDev = (await stat(other, { bigint: true })).dev.toString();
    assert.notEqual(homeDev, otherDev);
    const candidates = new Map([
      [homeDev, 18],
      [otherDev, 44],
    ]);
    const service = createSpaceService({
      ...f.options,
      potentialByDevice: () => candidates,
      volume: async (path, now) => ({
        path,
        totalBytes: path === other ? 6000 : 7000,
        freeBytes: path === other ? 100 : 20,
        checkedAtMs: now(),
      }),
    });
    t.after(() => service.dispose());
    const home = (await service.baseline(f.left, true)).selectedVolumeId;
    const full = await service.baseline(other, true);
    assert.equal(full.volumes.length, 2);
    const away = full.roots.find((r) => r.rootDir === other)!.volumeId!;
    assert.notEqual(home, away);
    assert.equal(full.volume?.freeBytes, 20);
    assert.equal(full.potentialBytes, 18);
    const remote = await service.snapshot(away);
    assert.equal(remote.volume?.freeBytes, 100);
    assert.equal(remote.potentialBytes, 44);
    assert.equal(remote.verifiedFreedBytes, 0);
    assert.deepEqual(remote.volumes.find((v) => v.volumeId === away)!.rootIds, [
      remote.roots.find((r) => r.rootDir === other)!.rootId,
    ]);
    await service.target(1);
    const goal = await service.target(2, away);
    assert.equal(goal.targetGb, 2);
    assert.equal(goal.shortfallBytes, 2e9);
    assert.equal((await service.snapshot(home)).targetGb, 1);
    candidates.clear();
    assert.equal((await service.snapshot(away)).potentialBytes, null);
    for (let i = 0; i < 10; i++) assert.equal((await service.snapshot(i % 2 ? away : home)).scanCount, 2);
    await assert.rejects(service.snapshot('vol-nonexistent'), /未知卷/);
  },
);

test('同名授权路径替换为新目录时不误报增长，必须由新基线重新开始比较', async (t) => {
  const f = await fixture(t);
  const prior = (await f.space.baseline(f.left, true)).roots[0]!;
  await rename(f.left, join(f.dir, 'left-before'));
  await mkdir(f.left);
  await writeFile(join(f.left, 'different'), 'a much larger file');
  f.advance();
  const snap = await f.space.refresh(prior.rootId);
  assert.notEqual(snap.roots[0]?.baseline?.directoryId, prior.baseline?.directoryId);
  assert.equal(snap.roots[0]?.deltaBytes, null);
  assert.deepEqual(snap.recentGrowth, []);
});
