/** 通过实际路由参数解析断言 GET 无扫描权限，POST 拒绝含糊授权与扩大范围。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ManagerSpace, SpaceSnapshot } from '../../manager/space/index.ts';
import { handleSpaceRoutes } from './manager-space.ts';

function harness() {
  const snapshot: SpaceSnapshot = {
    roots: [],
    volume: null,
    volumes: [],
    selectedVolumeId: 'ledger-volume',
    potentialBytes: null,
    verifiedFreedBytes: 0,
    recentGrowth: [],
    targetGb: 0,
    safeBytes: 0,
    shortfallBytes: 0,
    scanCount: 0,
    explanation: '',
  };
  const calls: unknown[][] = [];
  const record =
    (key: string) =>
    (...args: unknown[]) => {
      calls.push([key, ...args]);
      return Promise.resolve(snapshot);
    };
  const space: ManagerSpace = {
    archive: {
      preview: async () => {
        throw new Error('unreachable');
      },
      execute: async () => {
        throw new Error('unreachable');
      },
      cancel() {},
      dispose() {},
    },
    snapshot: record('snapshot'),
    baseline: record('baseline'),
    refresh: record('refresh'),
    cancel: record('cancel'),
    ignore: record('ignore'),
    target: record('target'),
    dispose() {},
  };
  async function route(rest: string, method = 'GET', body?: string) {
    const result = await handleSpaceRoutes(space, {
      url: new URL('http://localhost/' + rest),
      rest: rest.split('?')[0]!,
      method,
      body,
    });
    if (result && result.kind !== 'json') throw new Error('expected JSON');
    return result;
  }
  return { calls, route };
}
test('十次调用 GET，含伪造扫描参数也只读快照', async () => {
  const h = harness();
  for (let count = 0; count < 10; count++) {
    const res = await h.route('manager/space?refresh=1&rootDir=not-authorized');
    assert.equal(res?.status, 200);
  }
  assert.deepEqual(
    h.calls,
    Array.from({ length: 10 }, () => ['snapshot']),
  );
});
test('基线授权严格校验：拒绝假值、额外字段、无效 JSON 和超限', async () => {
  const h = harness();
  for (const body of [
    { rootDir: 'X:/sample' },
    { rootDir: 'X:/sample', authorized: false },
    { rootDir: 'X:/sample', authorized: true, extra: true },
  ]) {
    const res = await h.route('manager/space/baseline', 'POST', JSON.stringify(body));
    assert.ok(res?.kind === 'json');
    assert.equal((res.obj as { ok: boolean }).ok, false);
  }
  assert.equal((await h.route('manager/space/baseline', 'POST', '{'))?.status, 400);
  assert.equal((await h.route('manager/space/baseline', 'POST', 'x'.repeat(18000)))?.status, 413);
  assert.equal((await h.route('manager/space/baseline'))?.status, 405);
  assert.deepEqual(h.calls, []);
  await h.route('manager/space/baseline', 'POST', JSON.stringify({ rootDir: 'X:/sample', authorized: true }));
  assert.deepEqual(h.calls, [['baseline', 'X:/sample', true, undefined]]);
});
test('变更接口只接已授权根的标识，不接受路径替换', async () => {
  const h = harness();
  const rootId = 'b16b292c-f8f0-40b8-bfdd-c4976957558f';
  for (const action of ['refresh', 'cancel', 'ignore'])
    await h.route('manager/space/' + action, 'POST', JSON.stringify({ rootDir: 'elsewhere' }));
  await h.route('manager/space/target', 'POST', JSON.stringify({ targetGb: -1 }));
  assert.deepEqual(h.calls, []);
  for (const action of ['refresh', 'cancel', 'ignore', 'target']) {
    await h.route(
      'manager/space/' + action,
      'POST',
      JSON.stringify(
        action === 'target' ? { targetGb: 1.5 } : action === 'ignore' ? { rootId, ignored: true } : { rootId },
      ),
    );
  }
  assert.deepEqual(h.calls, [
    ['refresh', rootId, undefined],
    ['cancel', rootId],
    ['ignore', rootId, true],
    ['target', 1.5],
  ]);
  assert.equal(await h.route('manager/space/missing'), undefined);
});
test('归档执行仅接收确认过的一次性令牌；伪造路径或缺失确认均不能交给服务', async () => {
  const h = harness();
  for (const args of [
    { previewId: 'fake', confirmed: true },
    { previewId: 'b16b292c-f8f0-40b8-bfdd-c4976957558f' },
    { previewId: 'b16b292c-f8f0-40b8-bfdd-c4976957558f', confirmed: true, destination: 'outside' },
  ]) {
    const res = await h.route('manager/space/archive/execute', 'POST', JSON.stringify(args));
    assert.equal((res?.obj as { ok: boolean }).ok, false);
  }
  assert.deepEqual(h.calls, []);
});
