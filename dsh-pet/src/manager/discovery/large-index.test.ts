/** 通过真实管理器与 POST 路由验证排序能力；索引、目录和配置全部隔离。 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createManagerService } from '../index.ts';
import { handleManagerRoutes } from '../../host/routes/manager.ts';
import type { PetRouteDeps } from '../../host/routes/types.ts';
import type { listLargeCandidates } from './large-index.ts';

type Wire = Awaited<ReturnType<typeof listLargeCandidates>> & { ok: boolean };
type Mode =
  | 'cli'
  | 'native'
  | 'unsorted'
  | 'scope'
  | 'unavailable'
  | 'http'
  | 'stale'
  | 'ignore-order'
  | 'over-window'
  | 'no-diversity';
async function harness(t: TestContext, mode: Mode) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-large-route-'));
  const root = path.join(await fs.realpath(temp), 'authorized');
  await fs.mkdir(root);
  const entries = [
    { name: 'aaa.txt', size: 10 },
    { name: 'bbb.txt', size: 80 },
    { name: 'ccc.txt', size: 300 },
  ];
  for (const entry of entries) await fs.writeFile(path.join(root, entry.name), Buffer.alloc(entry.size));
  const calls: { asc: boolean; limit: number }[] = [];
  const window = (asc: boolean, limit: number) => {
    calls.push({ asc, limit });
    if (mode === 'over-window')
      return Array.from({ length: limit + 1 }, () => ({
        path: path.join(root, entries[0].name),
        size: entries[0].size,
      }));
    if (mode === 'no-diversity') return [{ path: path.join(root, entries[0].name), size: entries[0].size }];
    const rows = entries
      .slice()
      .sort((a, b) => (mode === 'unsorted' || (asc && mode !== 'ignore-order') ? a.size - b.size : b.size - a.size))
      .slice(0, limit);
    return rows.map((r) => ({
      path: mode === 'scope' ? path.join(path.dirname(root), 'outside', r.name) : path.join(root, r.name),
      size: r.size + (mode === 'stale' ? 1 : 0),
    }));
  };
  const manager = createManagerService({
    dataDir: temp,
    autoStartMonitor: false,
    findEverythingCli: async () => {
      assert.notEqual(mode, 'native');
      return 'injected-es.exe';
    },
    everythingCliExecutor: async (_exe, args) => {
      if (mode === 'unavailable') return { exitCode: 8, stdout: '', stderr: 'offline' };
      assert.equal(args[args.indexOf('-path') + 1], root);
      assert.ok(args.includes('/a-d'));
      const asc = args.includes('-sort-size-ascending');
      assert.ok(asc || args.includes('-sort-size-descending'));
      const rows = window(asc, Number(args[args.indexOf('-n') + 1]));
      return {
        exitCode: 0,
        stderr: '',
        stdout: ['Filename,Size,Date Modified', ...rows.map((r) => '"' + r.path + '",' + r.size + ',')].join('\n'),
      };
    },
    fetch: async (url, init) => {
      assert.equal(mode, 'http');
      const query = new URL(String(url));
      assert.equal(query.hostname, '127.0.0.1');
      assert.equal(init?.redirect, 'error');
      assert.equal(query.searchParams.get('sort'), 'size');
      assert.ok(query.searchParams.get('search')?.includes(root));
      const rows = window(query.searchParams.get('ascending') === '1', Number(query.searchParams.get('count')));
      return Response.json({
        totalResults: 1000000,
        results: rows.map((row) => ({
          type: 'file',
          path: path.dirname(row.path),
          name: path.basename(row.path),
          size: row.size,
        })),
      });
    },
  });
  manager.updateConfig({ everything: { mode: mode === 'http' ? 'http' : mode === 'native' ? 'native' : 'auto' } });
  t.after(async () => {
    manager.dispose();
    await fs.rm(temp, { recursive: true, force: true });
  });
  const request = async (body: unknown, method = 'POST') => {
    const rest = 'manager/files/large';
    const res = await handleManagerRoutes({ manager } as PetRouteDeps, {
      rest,
      url: new URL('http://localhost/' + rest),
      method,
      body: JSON.stringify(body),
    });
    assert.equal(res?.kind, 'json');
    if (res?.kind !== 'json') throw Error('expected JSON');
    return { status: res.status, body: res.obj as Wire };
  };
  return { root, calls, request, manager };
}
for (const mode of ['cli', 'http'] as const)
  test('显式根通过 ' + mode + ' 双向窗口验证；按真实大小降序只给相对路径', async (t) => {
    const h = await harness(t, mode);
    const res = await h.request({ rootDir: h.root, minBytes: 20, limit: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.backend, mode);
    assert.equal(res.body.partial, true);
    assert.equal(res.body.coverage.readBytes, 0);
    assert.deepEqual(
      res.body.items.map((i) => [i.relativePath, i.sizeBytes]),
      [['ccc.txt', 300]],
    );
    assert.deepEqual(h.calls, [
      { asc: false, limit: 8 },
      { asc: true, limit: 2 },
    ]);
    assert.ok(!JSON.stringify(res.body).includes(h.root));
    assert.match(res.body.explanation, /删除授权/);
    assert.equal(h.manager.getLastJunkReport(), null);
    assert.equal((await h.manager.space.snapshot()).scanCount, 0);
  });
for (const mode of [
  'native',
  'unavailable',
  'scope',
  'unsorted',
  'stale',
  'ignore-order',
  'over-window',
  'no-diversity',
] as const)
  test('同根真实 native 回退：' + mode, async (t) => {
    const h = await harness(t, mode);
    const result = await h.request({ rootDir: h.root, minBytes: 0, limit: 3 });
    assert.equal(result.body.backend, 'native');
    assert.deepEqual(
      result.body.items.map((e) => e.sizeBytes),
      [300, 80, 10],
    );
    assert.equal(result.body.coverage.visited, 3);
    assert.equal(result.body.partial, false);
  });
test('缺根、未知键、不安全请求与非 POST 在探测前拒绝', async (t) => {
  const h = await harness(t, 'cli');
  for (const body of [
    {},
    { rootDir: ' ' },
    { rootDir: '.' },
    { rootDir: h.root, limit: 101 },
    { rootDir: h.root, remove: true },
  ])
    assert.equal((await h.request(body)).status, 400);
  assert.equal((await h.request({}, 'GET')).status, 405);
  assert.deepEqual(h.calls, []);
});
test('清理 large-files 分类也发有界的降序查询，但不为候选建立执行权', async (t) => {
  const h = await harness(t, 'cli');
  const report = await h.manager.scanCleaner({ categories: ['large-files'], rootDir: h.root, minBytes: 1, limit: 2 });
  assert.deepEqual(h.calls, [
    { asc: false, limit: 256 },
    { asc: true, limit: 2 },
  ]);
  assert.deepEqual(
    report.items.map((item) => item.sizeBytes),
    [300, 80],
  );
  assert.ok(report.items.every((item) => !item.scanRoot));
});
