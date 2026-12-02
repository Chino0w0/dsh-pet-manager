/**
 * 热点目录聚类与按需只读下钻检索引擎的单元测试：
 * 覆盖缓存锚点归并、零散 Temp 子目录折叠、5000 条扫描结果紧凑压缩、年龄段过滤与下钻分页。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildCleanupHotspots,
  filterBucketItemsByAge,
  inspectCleanupBucket,
  listCleanupDuplicates,
} from './hotspots.ts';
import type { JunkItem, JunkScanReport } from './types.ts';

const NOW_ISO = '2026-11-23T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function hoursAgo(hours: number): string {
  return new Date(NOW_MS - hours * 3_600_000).toISOString();
}

function makeItem(partial: Partial<JunkItem> & { path: string; category: JunkItem['category'] }): JunkItem {
  return {
    sizeBytes: 1024,
    modifiedAt: hoursAgo(48),
    source: 'test',
    ...partial,
  };
}

describe('buildCleanupHotspots —— 热点目录聚类与紧凑压缩', () => {
  test('将浏览器/开发缓存的 hash 子目录归并为单一逻辑目录桶，并折叠零散 Temp 小目录', () => {
    const items: JunkItem[] = [
      // Edge 浏览器多层 hash 缓存目录 → 应折叠进同一个 Cache 桶
      makeItem({
        path: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Cache\\Cache_Data\\f_0001',
        category: 'browser-cache',
        sizeBytes: 5_000_000,
        source: 'edge-cache',
      }),
      makeItem({
        path: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Cache\\Cache_Data\\f_0002',
        category: 'browser-cache',
        sizeBytes: 3_000_000,
        source: 'edge-cache',
      }),
      // npm-cache/_cacache 深层 hash → 归并到 npm-cache
      makeItem({
        path: 'C:\\Users\\Alice\\AppData\\Local\\npm-cache\\_cacache\\content-v2\\sha512\\ab\\cd\\blob1',
        category: 'dev-cache',
        sizeBytes: 12_000_000,
        source: 'npm-cache',
        modifiedAt: hoursAgo(24 * 45),
      }),
      // Temp 下的 1 个大子目录（>= 1 MiB）应保留为独立子桶，10 个零散小目录应折叠回 Temp 主桶
      makeItem({
        path: 'C:\\Users\\Alice\\AppData\\Local\\Temp\\BigInstaller\\setup.msi',
        category: 'temp',
        sizeBytes: 4_000_000,
        source: 'windows-temp',
        modifiedAt: hoursAgo(72),
      }),
      // 1 个 24 小时内的活跃 Temp 文件
      makeItem({
        path: 'C:\\Users\\Alice\\AppData\\Local\\Temp\\active.lock',
        category: 'temp',
        sizeBytes: 512,
        source: 'windows-temp',
        modifiedAt: hoursAgo(2),
      }),
    ];

    for (let i = 0; i < 10; i += 1) {
      items.push(
        makeItem({
          path: `C:\\Users\\Alice\\AppData\\Local\\Temp\\tiny-dir-${i}\\frag.tmp`,
          category: 'temp',
          sizeBytes: 100,
          source: 'windows-temp',
          modifiedAt: hoursAgo(96),
        }),
      );
    }

    const report: JunkScanReport = {
      scannedAt: NOW_ISO,
      durationMs: 25,
      items,
      categories: [
        { category: 'dev-cache', itemCount: 1, totalBytes: 12_000_000 },
        { category: 'browser-cache', itemCount: 2, totalBytes: 8_000_000 },
        { category: 'temp', itemCount: 12, totalBytes: 4_001_512 },
      ],
      duplicateGroups: [],
      totalBytes: items.reduce((sum, it) => sum + it.sizeBytes, 0),
      warnings: [],
    };

    const index = buildCleanupHotspots(report, { nowMs: NOW_MS });

    // 按总体积降序：b1=npm-cache (12MB), b2=Edge Cache (8MB), b3=BigInstaller (4MB), b4=Temp 折叠主桶
    assert.equal(index.overview.bucketCount, 4);
    assert.equal(index.overview.buckets[0].bucketId, 'b1');
    assert.equal(index.overview.buckets[0].category, 'dev-cache');
    assert.equal(index.overview.buckets[0].ageBreakdown.older30dCount, 1);

    assert.equal(index.overview.buckets[1].bucketId, 'b2');
    assert.equal(index.overview.buckets[1].itemCount, 2);
    assert.equal(index.overview.buckets[1].totalBytes, 8_000_000);

    const bigInstaller = index.overview.buckets.find((b) => b.dirPath.endsWith('BigInstaller'));
    assert.ok(bigInstaller, '体积超过 1 MiB 的 Temp 子目录应保留独立桶');
    assert.ok(bigInstaller.focusHints.some((h) => h.includes('安装包')));

    const tempMain = index.overview.buckets.find((b) => b.dirPath.endsWith('\\Temp'));
    assert.ok(tempMain, '零散小 Temp 子目录应折叠回 Temp 主桶');
    assert.equal(tempMain.itemCount, 11);
    assert.equal(tempMain.ageBreakdown.within24hCount, 1);
    assert.ok(tempMain.focusHints.some((h) => h.includes('older-than-24h')));
  });

  test('5000 条零散扫描结果聚类后的 overview JSON 保持在极小体积内（< 25 KB）', () => {
    const items: JunkItem[] = [];
    for (let i = 0; i < 5000; i += 1) {
      items.push(
        makeItem({
          path: `C:\\Users\\Admin\\AppData\\Local\\Temp\\file-${i}.tmp`,
          category: 'temp',
          sizeBytes: 1024 + (i % 500),
          source: 'windows-temp',
          modifiedAt: i < 50 ? hoursAgo(1) : hoursAgo(72),
        }),
      );
    }
    const report: JunkScanReport = {
      scannedAt: NOW_ISO,
      durationMs: 120,
      items,
      categories: [{ category: 'temp', itemCount: 5000, totalBytes: items.reduce((s, x) => s + x.sizeBytes, 0) }],
      duplicateGroups: [],
      totalBytes: items.reduce((s, x) => s + x.sizeBytes, 0),
      warnings: [],
    };

    const index = buildCleanupHotspots(report, { nowMs: NOW_MS });
    const serializedBytes = Buffer.byteLength(JSON.stringify(index.overview), 'utf8');
    assert.equal(index.overview.totalItems, 5000);
    assert.equal(index.overview.bucketCount, 1);
    assert.equal(index.bucketItems.get('b1')?.length, 5000, '服务端索引仍完整保留全部 5000 条路径');
    assert.ok(serializedBytes < 25_000, `总览 JSON 应极度紧凑，实际 ${serializedBytes} 字节`);
  });
});

describe('filterBucketItemsByAge / inspectCleanupBucket / listCleanupDuplicates', () => {
  test('按年龄过滤策略准确排除活跃临时文件，并支持桶内按扩展名和分页下钻', () => {
    const items: JunkItem[] = [
      makeItem({ path: 'C:\\Temp\\recent.tmp', category: 'temp', sizeBytes: 100, modifiedAt: hoursAgo(2) }),
      makeItem({ path: 'C:\\Temp\\day3.tmp', category: 'temp', sizeBytes: 5000, modifiedAt: hoursAgo(72) }),
      makeItem({ path: 'C:\\Temp\\day12.exe', category: 'temp', sizeBytes: 20_000, modifiedAt: hoursAgo(24 * 12) }),
      makeItem({ path: 'C:\\Temp\\day40.log', category: 'temp', sizeBytes: 10_000, modifiedAt: hoursAgo(24 * 40) }),
    ];

    assert.equal(filterBucketItemsByAge(items, 'all', NOW_MS).length, 4);
    assert.equal(filterBucketItemsByAge(items, 'older-than-24h', NOW_MS).length, 3);
    assert.equal(filterBucketItemsByAge(items, 'older-than-7d', NOW_MS).length, 2);
    assert.equal(filterBucketItemsByAge(items, 'older-than-30d', NOW_MS).length, 1);

    const report: JunkScanReport = {
      scannedAt: NOW_ISO,
      durationMs: 5,
      items,
      categories: [{ category: 'temp', itemCount: 4, totalBytes: 35_100 }],
      duplicateGroups: [
        {
          hash: 'h1',
          sizeBytes: 10_000,
          wastedBytes: 10_000,
          files: [
            makeItem({ path: 'D:\\Docs\\a.zip', category: 'duplicates', sizeBytes: 10_000, modifiedAt: hoursAgo(200) }),
            makeItem({
              path: 'D:\\Downloads\\a (1).zip',
              category: 'duplicates',
              sizeBytes: 10_000,
              modifiedAt: hoursAgo(20),
            }),
          ],
        },
      ],
      totalBytes: 35_100,
      warnings: [],
    };

    const index = buildCleanupHotspots(report, { nowMs: NOW_MS });
    const inspectedExe = inspectCleanupBucket(index, { bucketId: 'b1', ext: 'exe', sortBy: 'size', limit: 10 });
    assert.equal(inspectedExe.totalMatched, 1);
    assert.equal(inspectedExe.items[0].name, 'day12.exe');

    const inspectedPage = inspectCleanupBucket(index, { bucketId: 'b1', sortBy: 'size', limit: 2, offset: 1 });
    assert.equal(inspectedPage.totalMatched, 4);
    assert.equal(inspectedPage.returnedCount, 2);
    assert.equal(inspectedPage.items[0].name, 'day40.log');

    const dups = listCleanupDuplicates(report, { limit: 5, minWastedBytes: 5000 });
    assert.equal(dups.totalGroups, 1);
    assert.equal(dups.groups[0].files.length, 2);
  });
});
