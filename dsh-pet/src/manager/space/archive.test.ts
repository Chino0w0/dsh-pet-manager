/** 用合成内容、隔离目录验证归档的固定选择、排他发布、复制校验与失败时源保留。 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
  rename,
  stat,
  link,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createSpaceService } from './index.ts';
import { createArchiveService, type ArchiveOptions } from './archive.ts';
import { verifiedCopy } from './archive-copy.ts';
async function scratch(t: TestContext, base: string) {
  const parent = await realpath(base);
  const path = await mkdtemp(join(parent, 'archive-fixture-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(path)), parent);
    assert.ok(basename(path).startsWith('archive-fixture-'));
    await rm(path, { recursive: true, force: true });
  });
  return path;
}
async function setup(t: TestContext, destBase?: string) {
  const dir = await scratch(t, tmpdir());
  const from = join(dir, 'from');
  await mkdir(from);
  const to = destBase ? await scratch(t, destBase) : join(dir, 'to');
  if (!destBase) await mkdir(to);
  const name = '合成样本.bin';
  const origin = join(from, name),
    destination = join(to, name);
  const content = randomBytes(620_351);
  await writeFile(origin, content);
  let clock = Date.now();
  const space = createSpaceService({
    ledgerPath: join(dir, 'store', 'ledger'),
    now: () => clock,
    subscribe: () => () => {},
  });
  t.after(() => space.dispose());
  const src = (await space.baseline(from, true)).roots[0]!;
  const snap = await space.baseline(to, true);
  const dest = snap.roots.find((root) => root.rootDir === to)!;
  const selection = {
    rootId: src.rootId,
    baselineId: src.baseline!.baselineId,
    row: 1,
    destinationRootId: dest.rootId,
  };
  const opts: ArchiveOptions = {
    root: (id) => {
      const root = snap.roots.find((r) => r.rootId === id);
      assert.ok(root);
      return root;
    },
    protect: () => false,
    now: () => clock,
  };
  return {
    space,
    dir,
    from,
    to,
    origin,
    destination,
    content,
    selection,
    opts,
    expire: () => {
      clock += 180000;
    },
  };
}
async function verifySuccess(t: TestContext, other?: string) {
  const f = await setup(t, other);
  const different = (await stat(f.from)).dev !== (await stat(f.to)).dev;
  if (other) assert.ok(different, '第二夹具目录必须在不同卷上');
  const plan = await f.space.archive.preview(f.selection);
  assert.equal(plan.crossVolume, different);
  assert.equal(plan.bytes, f.content.length);
  assert.ok(plan.freeBytes >= plan.bytes + plan.reserveBytes);
  assert.deepEqual(await readdir(f.to), []);
  const receipt = await f.space.archive.execute(plan.previewId, true);
  assert.equal(receipt.sha256, createHash('sha256').update(f.content).digest('hex'));
  assert.deepEqual(await readFile(f.origin), f.content);
  assert.deepEqual(await readFile(f.destination), f.content);
  assert.equal(receipt.sourceRetained, true);
  assert.equal(receipt.releasedBytes, 0);
  assert.deepEqual(await readdir(f.to), [basename(f.destination)]);
  await assert.rejects(f.space.archive.execute(plan.previewId, true), /过期或已使用/);
}
test('排他复制、两端校验、保留源文件，不冒充空间收益', (t) => verifySuccess(t));
test('真实跨卷归档（需显式设置第二个隔离夹具位置）', { skip: !process.env.DSH_TEST_ARCHIVE_SCRATCH }, (t) =>
  verifySuccess(t, process.env.DSH_TEST_ARCHIVE_SCRATCH),
);
test('校验授权根、基线和行号，源被替换时不能照旧复制', async (t) => {
  const f = await setup(t);
  await assert.rejects(f.space.archive.preview({ ...f.selection, row: 2 }), /榜单行/);
  await assert.rejects(f.space.archive.preview({ ...f.selection, baselineId: 'earlier' }), /基线/);
  await assert.rejects(f.space.archive.preview({ ...f.selection, destinationRootId: f.selection.rootId }), /另一个/);
  const plan = await f.space.archive.preview(f.selection);
  await rename(f.origin, f.origin + '.saved');
  await writeFile(f.origin, Buffer.alloc(f.content.length));
  await assert.rejects(f.space.archive.execute(plan.previewId, true), /原文件身份/);
  assert.deepEqual(await readdir(f.to), []);
});
test('目录被替换、同名目标后来出现，均不写入或覆盖', async (t) => {
  const f = await setup(t);
  const plan = await f.space.archive.preview(f.selection);
  await writeFile(f.destination, 'keep');
  await assert.rejects(f.space.archive.execute(plan.previewId, true), /已存在/);
  assert.equal(await readFile(f.destination, 'utf8'), 'keep');
  await rename(f.to, f.to + '.original');
  await mkdir(f.to);
  await assert.rejects(f.space.archive.preview(f.selection), /目录身份/);
  assert.deepEqual(await readFile(f.origin), f.content);
});
test('执行时再查预算、确认、有效期，过期或空间不足均不产生文件', async (t) => {
  const f = await setup(t);
  let free = Number.MAX_SAFE_INTEGER;
  const archive = createArchiveService({ ...f.opts, free: async () => free });
  t.after(() => archive.dispose());
  const plan = await archive.preview(f.selection);
  await assert.rejects(archive.execute(plan.previewId, false), /明确确认/);
  free = 1024;
  await assert.rejects(archive.execute(plan.previewId, true), /空间不足/);
  await assert.rejects(archive.preview(f.selection), /空间不足/);
  free = Number.MAX_SAFE_INTEGER;
  const again = await archive.preview(f.selection);
  f.expire();
  await assert.rejects(archive.execute(again.previewId, true), /过期/);
  assert.deepEqual(await readdir(f.to), []);
});
test('校验后、排他发布前取消：删除本次临时副本，保留源', async (t) => {
  const f = await setup(t);
  let reached!: () => void, release!: () => void;
  const checking = new Promise<void>((done) => {
      reached = done;
    }),
    resume = new Promise<void>((done) => {
      release = done;
    });
  const archive = createArchiveService({
    ...f.opts,
    copy: (opts) => {
      let checks = 0;
      return verifiedCopy({
        ...opts,
        recheck: async () => {
          await opts.recheck();
          if (++checks === 2) {
            reached();
            await resume;
          }
        },
      });
    },
  });
  t.after(() => archive.dispose());
  const plan = await archive.preview(f.selection);
  const running = archive.execute(plan.previewId, true);
  const cancelled = assert.rejects(running, /取消/);
  await checking;
  archive.cancel(plan.previewId);
  release();
  await cancelled;
  assert.deepEqual(await readdir(f.to), []);
  assert.deepEqual(await readFile(f.origin), f.content);
});
test('链接和被忽略的目标不能借用已知行号归档', async (t) => {
  const f = await setup(t);
  await f.space.ignore(f.selection.destinationRootId, true);
  await assert.rejects(f.space.archive.preview(f.selection), /目标目录/);
  await f.space.ignore(f.selection.destinationRootId, false);
  await link(f.origin, f.origin + '.hardlink');
  await assert.rejects(f.space.archive.preview(f.selection), /原文件身份/);
  await rename(f.from, f.from + '.old');
  await symlink(f.from + '.old', f.from, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.space.archive.preview(f.selection), /链接/);
  assert.deepEqual(await readdir(f.to), []);
});

test('超预算的已知榜单行不启动内容读取，不用创建巨大测试文件', async (t) => {
  const f = await setup(t);
  const archive = createArchiveService({
    ...f.opts,
    root: (id) => {
      const root = structuredClone(f.opts.root(id));
      if (id === f.selection.rootId) root.baseline!.largeFiles[0]!.sizeBytes = 9 * 1024 ** 3;
      return root;
    },
  });
  t.after(() => archive.dispose());
  await assert.rejects(archive.preview(f.selection), /8 GiB/);
  assert.deepEqual(await readdir(f.to), []);
});
test('回读后与发布前的目标竞争不会覆盖后来的文件', async (t) => {
  const f = await setup(t);
  const archive = createArchiveService({
    ...f.opts,
    copy: (opts) => {
      let count = 0;
      return verifiedCopy({
        ...opts,
        recheck: async () => {
          await opts.recheck();
          if (++count === 2) await writeFile(opts.target, 'late owner', { flag: 'wx' });
        },
      });
    },
  });
  t.after(() => archive.dispose());
  const plan = await archive.preview(f.selection);
  await assert.rejects(archive.execute(plan.previewId, true), /未发布/);
  assert.equal(await readFile(f.destination, 'utf8'), 'late owner');
  assert.deepEqual(await readFile(f.origin), f.content);
  assert.equal((await readdir(f.to)).length, 1);
});
