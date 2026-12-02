/** 固定扫描、一次性预演、文件级护栏与状态变化的隔离测试。 */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { createCleanupSession } from './executor.ts';
import { buildCleanupHotspots } from './hotspots.ts';
import type { FileIdentity } from '../discovery/metadata.ts';
import type { JunkItem, JunkScanReport } from './types.ts';

function fixture() {
  const root = path.join(os.tmpdir(), 'dsh-cleaner-isolated-model');
  let clock = Date.now();
  const identities = new Map<string, FileIdentity>(),
    calls: string[] = [];
  const file = (name: string, ino: string, changes: Partial<JunkItem> = {}): JunkItem => {
    const filepath = path.join(root, name),
      modifiedAt = new Date(clock - 10 * 86_400_000).toISOString();
    const identity = {
      dev: '1',
      ino,
      sizeBytes: 12,
      nlink: 1,
      mtimeNs: String(BigInt(Date.parse(modifiedAt)) * 1000000n),
      ctimeNs: '5',
      windowsAttributes: 32,
    };
    identities.set(filepath, identity);
    return {
      path: filepath,
      scanRoot: root,
      source: 'windows-temp',
      category: 'temp',
      modifiedAt,
      sizeBytes: 12,
      identity,
      ...changes,
    };
  };
  const session = createCleanupSession({
    action: 'recycle',
    now: () => clock,
    maxItems: () => 10,
    isProtectedPath: (p) => p.includes('protected'),
    inspect: async (p) => {
      const id = identities.get(p);
      if (!id) throw new Error();
      return id;
    },
    recycle: async (p) => {
      calls.push(p);
      return { ok: true };
    },
  });
  function scan(items: JunkItem[], duplicateGroups: JunkScanReport['duplicateGroups'] = []) {
    const report = {
      scannedAt: new Date(clock).toISOString(),
      durationMs: 1,
      items,
      categories: [],
      duplicateGroups,
      totalBytes: items.length * 12,
      warnings: [],
    };
    const hotspots = buildCleanupHotspots(report);
    const scanId = session.beginScan();
    session.publish(scanId, report, hotspots);
    return { scanId, bucketIds: hotspots.overview.buckets.map((b) => b.bucketId) };
  }
  return {
    file,
    session,
    scan,
    identities,
    calls,
    expire: () => {
      clock += 300_001;
    },
  };
}

describe('一次性清理预演', () => {
  test('整桶仍执行单项禁令；敏感、个人、开发、转储、近期和未知项均不入选', async () => {
    const f = fixture();
    const safe = f.file('tmpA.tmp', '1'),
      denied = f.file('tmpB.tmp', '2');
    const sel = f.scan([
      safe,
      denied,
      f.file('protected.tmp', '3'),
      f.file('wallet.tmp', '4'),
      f.file('report.docx.tmp', '5'),
      f.file('tmpD.tmp', '6', { category: 'dev-cache' }),
      f.file('tmpE.tmp', '7', { category: 'logs' }),
      f.file('tmpF.tmp', '8', { modifiedAt: new Date().toISOString() }),
      f.file('tmp11.tmp', '9', { source: 'unknown' }),
      f.file('tmp12.tmp', '11', { identity: undefined }),
    ]);
    f.session.restrict({
      summary: '',
      estimatedReclaimBytes: 0,
      droppedHallucinatedCount: 0,
      protectedOverrideCount: 0,
      warnings: [],
      items: [{ path: denied.path, risk: 'do-not-delete', recommended: false, reason: '保留' }],
    });
    const plan = await f.session.preview({ ...sel, paths: [denied.path, 'unscanned'] });
    assert.deepEqual(plan.candidates, [{ path: safe.path, sizeBytes: 12 }]);
    assert.equal(plan.candidateBytes, 12);
    assert.deepEqual(f.calls, []);
    const confirmed = { scanId: sel.scanId, planId: plan.planId, confirmed: true as const };
    const result = await f.session.execute(confirmed);
    assert.deepEqual(f.calls, [safe.path]);
    assert.equal(result.recycledBytes, 12);
    assert.equal(result.quarantinedBytes, 0);
    await assert.rejects(f.session.execute(confirmed));
  });
  test('按卷估算仅取有效未消费预演；同卷同身份去重，不重读文件', async () => {
    const f = fixture(),
      one = f.file('tmpA.tmp', '11'),
      alias = f.file('tmpB.tmp', '11'),
      other = f.file('tmpC.tmp', '11');
    const second = { ...other, identity: { ...other.identity!, dev: '2' } };
    f.identities.set(second.path, second.identity);
    const scan = f.scan([one, alias, second]);
    assert.equal(f.session.potentialByDevice().size, 0);
    let plan = await f.session.preview(scan);
    f.identities.clear();
    assert.deepEqual([...f.session.potentialByDevice()].sort(), [
      ['1', 12],
      ['2', 12],
    ]);
    await f.session.execute({ ...plan, confirmed: true });
    assert.equal(f.session.potentialByDevice().size, 0);
    f.identities.set(one.path, one.identity!);
    plan = await f.session.preview(scan);
    assert.ok(plan.candidates.length);
    f.expire();
    assert.equal(f.session.potentialByDevice().size, 0);
    await f.session.preview(scan);
    f.session.beginScan();
    assert.equal(f.session.potentialByDevice().size, 0);
  });
  test('重扫、过期或并行重复确认不会重放；确认后身份或范围变化跳过', async () => {
    const f = fixture(),
      one = f.file('tmpA.tmp', '11'),
      two = f.file('tmpB.tmp', '12');
    const sel = f.scan([one, two]);
    let plan = await f.session.preview(sel);
    f.expire();
    await assert.rejects(f.session.execute({ ...plan, confirmed: true }));
    plan = await f.session.preview(sel);
    const next = f.scan([one, two]);
    await assert.rejects(f.session.execute({ ...plan, confirmed: true }));
    await assert.rejects(f.session.preview(sel));
    for (const patch of [
      { ino: '88' },
      { sizeBytes: 13 },
      { mtimeNs: '22' },
      { ctimeNs: '81' },
      { nlink: 2 },
      { windowsAttributes: 0x1000 },
    ]) {
      f.identities.set(one.path, one.identity!);
      plan = await f.session.preview(next);
      f.identities.set(one.path, { ...one.identity!, ...patch });
      const run = f.session.execute({ ...plan, confirmed: true });
      await assert.rejects(f.session.execute({ ...plan, confirmed: true }));
      const res = await run;
      assert.equal(res.skippedCount, 1);
    }
    assert.ok(f.calls.every((p) => p === two.path));
  });
  test('重复组保留固定原件；原件消失不再处理副本', async () => {
    const f = fixture(),
      keeper = f.file('tmpA.tmp', '1'),
      copy = f.file('tmpB.tmp', '2');
    const sel = f.scan([keeper, copy], [{ hash: 'group', sizeBytes: 12, wastedBytes: 12, files: [keeper, copy] }]);
    const preview = await f.session.preview(sel);
    assert.deepEqual(
      preview.candidates.map((i) => i.path),
      [copy.path],
    );
    f.identities.delete(keeper.path);
    const res = await f.session.execute({ ...preview, confirmed: true });
    assert.equal(res.skippedCount, 1);
    assert.equal(f.calls.length, 0);
  });
});
