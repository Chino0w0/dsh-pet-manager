/**
 * 磁盘垃圾只读扫描器的单元测试：覆盖浏览器纯缓存白名单、开发者缓存、大文件与三段式重复文件检测。
 * 所有测试均在独立临时目录中运行，绝不触碰宿主机真实用户目录。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { resolveDefaultJunkTargets, scanDuplicateFiles, scanJunk, scanLargeFiles } from './scanner.ts';

const tempRoots: string[] = [];

/** 创建隔离临时目录并在测试结束后清理。 */
async function createTempRoot(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/** 写入测试文件并自动创建父目录。 */
async function writeTestFile(filePath: string, content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('resolveDefaultJunkTargets 与 scanJunk —— 浏览器与开发缓存边界', () => {
  test('只扫描浏览器纯缓存子目录，绝不触碰书签、密码与 Cookie', async () => {
    const root = await createTempRoot('dsh-cleaner-env-');
    const tempDir = path.join(root, 'Temp');
    const localAppData = path.join(root, 'AppData', 'Local');
    const appData = path.join(root, 'AppData', 'Roaming');

    // 临时目录文件
    await writeTestFile(path.join(tempDir, 'stale.tmp'), 'temporary-bytes');

    // Edge：放置安全缓存与敏感个人数据同级对比
    const edgeProfile = path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Default');
    await writeTestFile(path.join(edgeProfile, 'Cache', 'f_0001'), 'edge-cache-data');
    await writeTestFile(path.join(edgeProfile, 'Code Cache', 'js', 'entry.bin'), 'edge-code-cache');
    await writeTestFile(path.join(edgeProfile, 'GPUCache', 'data_0'), 'edge-gpu-cache');
    await writeTestFile(path.join(edgeProfile, 'Bookmarks'), '{"secret":"bookmark"}');
    await writeTestFile(path.join(edgeProfile, 'Login Data'), 'saved-passwords');
    await writeTestFile(path.join(edgeProfile, 'Network', 'Cookies'), 'session-cookies');

    // Chrome：Profile 1 缓存 + 敏感文件
    const chromeProfile = path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Profile 1');
    await writeTestFile(path.join(chromeProfile, 'Cache', 'c_0001'), 'chrome-cache-data');
    await writeTestFile(path.join(chromeProfile, 'Bookmarks'), 'chrome-bookmarks');

    // Firefox：cache2 缓存 + 敏感 sqlite
    const firefoxProfile = path.join(localAppData, 'Mozilla', 'Firefox', 'Profiles', 'abc.default-release');
    await writeTestFile(path.join(firefoxProfile, 'cache2', 'entries', 'item1'), 'ff-cache');
    await writeTestFile(path.join(firefoxProfile, 'places.sqlite'), 'ff-bookmarks');
    await writeTestFile(path.join(firefoxProfile, 'logins.json'), 'ff-passwords');
    await writeTestFile(path.join(firefoxProfile, 'cookies.sqlite'), 'ff-cookies');

    // 开发者缓存与崩溃日志
    await writeTestFile(path.join(localAppData, 'npm-cache', '_cacache', 'index.json'), 'npm');
    await writeTestFile(path.join(localAppData, 'pnpm', 'store', 'v3', 'pkg.bin'), 'pnpm');
    await writeTestFile(path.join(localAppData, 'pip', 'Cache', 'wheel.whl'), 'pip');
    await writeTestFile(path.join(localAppData, 'uv', 'cache', 'archive.bin'), 'uv');
    await writeTestFile(path.join(localAppData, 'CrashDumps', 'app.dmp'), 'crash-dump');

    const fakeEnv: NodeJS.ProcessEnv = {
      TEMP: tempDir,
      TMP: tempDir,
      LOCALAPPDATA: localAppData,
      APPDATA: appData,
    };

    const targets = await resolveDefaultJunkTargets({ env: fakeEnv, homeDir: root });
    assert.ok(
      targets.some((target) => target.category === 'temp'),
      '应发现临时目录',
    );
    assert.ok(
      targets.some((target) => target.category === 'browser-cache'),
      '应发现浏览器缓存目录',
    );
    assert.ok(
      targets.some((target) => target.category === 'dev-cache'),
      '应发现开发缓存目录',
    );
    assert.ok(
      targets.some((target) => target.category === 'logs'),
      '应发现崩溃日志目录',
    );

    const report = await scanJunk({ env: fakeEnv, homeDir: root });
    const scannedPaths = report.items.map((item) => item.path);
    const temp = report.items.find((item) => item.path.endsWith('stale.tmp'));
    assert.ok(temp?.scanRoot);
    assert.equal(temp.scanRoot, await fs.realpath(tempDir));
    assert.equal(path.relative(temp.scanRoot, temp.path), 'stale.tmp');
    assert.ok(temp.identity?.ino);

    assert.ok(
      scannedPaths.some((p) => p.endsWith('stale.tmp')),
      '应包含临时文件',
    );
    assert.ok(
      scannedPaths.some((p) => p.endsWith('f_0001')),
      '应包含 Edge Cache',
    );
    assert.ok(
      scannedPaths.some((p) => p.endsWith('entry.bin')),
      '应包含 Edge Code Cache',
    );
    assert.ok(
      scannedPaths.some((p) => p.endsWith('data_0')),
      '应包含 Edge GPUCache',
    );
    assert.ok(
      scannedPaths.some((p) => p.endsWith('c_0001')),
      '应包含 Chrome Cache',
    );
    assert.ok(
      scannedPaths.some((p) => p.endsWith('item1')),
      '应包含 Firefox cache2',
    );
    assert.ok(
      scannedPaths.some((p) => p.endsWith('wheel.whl')),
      '应包含 pip 缓存',
    );
    assert.ok(
      scannedPaths.some((p) => p.endsWith('archive.bin')),
      '应包含 uv 缓存',
    );
    assert.ok(
      scannedPaths.some((p) => p.endsWith('app.dmp')),
      '应包含 CrashDumps',
    );

    for (const forbidden of ['Bookmarks', 'Login Data', 'Cookies', 'places.sqlite', 'logins.json', 'cookies.sqlite']) {
      assert.equal(
        scannedPaths.some((p) => p.endsWith(forbidden)),
        false,
        `绝不应扫描敏感浏览器文件 ${forbidden}`,
      );
    }

    // 确认只读特性：原文件仍在磁盘上
    const stillExists = await fs.readFile(path.join(tempDir, 'stale.tmp'), 'utf8');
    assert.equal(stillExists, 'temporary-bytes');
  });
});

describe('scanLargeFiles —— 大文件扫描', () => {
  test('按体积阈值过滤、降序排列并遵守 limit 与 maxDepth 限制', async () => {
    const root = await createTempRoot('dsh-cleaner-large-');
    await writeTestFile(path.join(root, 'small.bin'), Buffer.alloc(100, 1));
    await writeTestFile(path.join(root, 'medium.bin'), Buffer.alloc(1200, 2));
    await writeTestFile(path.join(root, 'sub', 'huge.bin'), Buffer.alloc(4000, 3));
    await writeTestFile(path.join(root, 'sub', 'mid2.bin'), Buffer.alloc(2500, 4));
    await writeTestFile(path.join(root, 'a', 'b', 'c', 'too-deep.bin'), Buffer.alloc(9000, 5));

    const { items: results } = await scanLargeFiles(root, { minBytes: 1000, limit: 2, maxDepth: 2 });

    assert.equal(results.length, 2, '应受 limit=2 限制');
    assert.ok(results[0].path.endsWith('huge.bin'), '第一名应是深度允许内最大的 huge.bin');
    assert.equal(results[0].sizeBytes, 4000);
    assert.ok(results[1].path.endsWith('mid2.bin'), '第二名应是 mid2.bin');
    assert.equal(results[1].sizeBytes, 2500);
    assert.equal(
      results.some((item) => item.path.endsWith('too-deep.bin')),
      false,
      '超出 maxDepth 的文件不应被扫描',
    );
  });

  test('跳过命中 isProtectedPath 的目录与文件', async () => {
    const root = await createTempRoot('dsh-cleaner-large-guard-');
    const protectedDir = path.join(root, 'protected');
    await writeTestFile(path.join(protectedDir, 'secret.iso'), Buffer.alloc(5000, 1));
    await writeTestFile(path.join(root, 'normal.iso'), Buffer.alloc(3000, 2));

    const { items: results } = await scanLargeFiles(root, {
      minBytes: 1000,
      isProtectedPath: (target) => target.toLowerCase().startsWith(protectedDir.toLowerCase()),
    });

    assert.equal(results.length, 1);
    assert.ok(results[0].path.endsWith('normal.iso'));
  });
});

describe('scanDuplicateFiles —— 三段式重复文件检测', () => {
  test('依次经过大小分组、首尾 4KB 局部哈希与全量 SHA-256 精确筛除', async () => {
    const root = await createTempRoot('dsh-cleaner-dup-');
    const head = Buffer.alloc(4096, 0x41);
    const tail = Buffer.alloc(4096, 0x5a);
    const middleA = Buffer.alloc(4096, 0x11);
    const middleB = Buffer.alloc(4096, 0x22);

    // 1. 唯一大小文件（第一阶段筛除）
    await writeTestFile(path.join(root, 'unique-size.bin'), Buffer.alloc(777, 0x09));
    // 2. 空文件（minBytes=1 默认跳过）
    await writeTestFile(path.join(root, 'empty-a.txt'), Buffer.alloc(0));
    await writeTestFile(path.join(root, 'empty-b.txt'), Buffer.alloc(0));
    // 3. 与大文件同体积（12288 字节）但首尾不同的文件（第二阶段局部哈希筛除）
    await writeTestFile(path.join(root, 'same-size-diff-ends.bin'), Buffer.alloc(12288, 0x77));
    // 4. 首尾 4KB 完全相同，但中间 4KB 不同的文件（第三阶段全量 SHA-256 筛除）
    await writeTestFile(path.join(root, 'same-ends-diff-mid.bin'), Buffer.concat([head, middleB, tail]));
    // 5. 两份真正完全一致的 12288 字节重复文件
    const dupContent = Buffer.concat([head, middleA, tail]);
    const copy1 = path.join(root, 'copy-1.bin');
    const copy2 = path.join(root, 'nested', 'copy-2.bin');
    await writeTestFile(copy1, dupContent);
    await writeTestFile(copy2, dupContent);

    const result = await scanDuplicateFiles(root, { minBytes: 1, maxFiles: 100 });

    assert.equal(result.scannedFiles, 5, '2 个空文件被跳过，其余 5 个非空文件参与第一阶段');
    assert.equal(result.stage1Candidates, 4, '唯一大小文件在第一阶段被剔除，剩余 4 个 12288B 文件');
    assert.equal(result.stage2Candidates, 3, '首尾不同的文件在第二阶段被局部哈希剔除，剩余 3 个进入全量 SHA-256');
    assert.equal(result.groups.length, 1, '第三阶段全量 SHA-256 应精准保留真正重复的 1 组');
    assert.equal(result.groups[0].files.length, 2);
    assert.equal(result.groups[0].wastedBytes, 12288);
    assert.equal(result.totalWastedBytes, 12288);
    assert.equal(result.items.length, 2);
    assert.ok(result.items.every((item) => item.duplicateGroupId === result.groups[0].hash));
  });
});

describe('scanJunk —— 自定义目标与大文件/重复文件联合报告', () => {
  test('支持 customTargets 并聚合 categories 与 duplicateGroups', async () => {
    const root = await createTempRoot('dsh-cleaner-combined-');
    const customTemp = path.join(root, 'my-temp');
    const workspace = path.join(root, 'workspace');
    await writeTestFile(path.join(customTemp, 'cache.tmp'), Buffer.alloc(500, 1));
    await writeTestFile(path.join(workspace, 'big.dat'), Buffer.alloc(2048, 2));
    await writeTestFile(path.join(workspace, 'dup-a.txt'), 'identical-content-123');
    await writeTestFile(path.join(workspace, 'dup-b.txt'), 'identical-content-123');

    const report = await scanJunk({
      categories: ['temp', 'large-files', 'duplicates'],
      customTargets: [{ category: 'temp', source: 'custom-temp', dirPath: customTemp }],
      largeFilesRootDir: workspace,
      largeFileOptions: { minBytes: 2000, limit: 10 },
      duplicatesRootDir: workspace,
      duplicateOptions: { minBytes: 10, maxFiles: 100 },
    });

    assert.equal(report.duplicateGroups.length, 1);
    assert.ok(report.categories.some((cat) => cat.category === 'temp' && cat.itemCount === 1));
    assert.ok(report.categories.some((cat) => cat.category === 'large-files' && cat.itemCount === 1));
    assert.ok(report.categories.some((cat) => cat.category === 'duplicates' && cat.itemCount === 2));
    assert.equal(report.totalBytes, 500 + 2048 + 21 + 21);
  });
});

describe('发现预算与文件身份', () => {
  test('未命中阈值也消耗 visited；目录读取数独立封顶', async () => {
    const root = await createTempRoot('dsh-budget-');
    for (let i = 0; i < 14; i++) await writeTestFile(path.join(root, 'd' + i, 'small.txt'), 'x');
    const sample = await scanLargeFiles(root, { limit: 1, minBytes: 80, maxVisited: 3 });
    assert.equal(sample.items.length, 0);
    assert.equal(sample.coverage.visited, 3);
    assert.ok(sample.coverage.reasons.includes('visited-budget'));
    const metadata = await scanLargeFiles(root, { maxMetadataReads: 2 });
    assert.equal(metadata.coverage.metadataReads, 2);
    assert.ok(metadata.coverage.reasons.includes('metadata-budget'));
  });
  test('硬链接不重复计空间且不进入哈希，预算不足不确认重复文件', async () => {
    const root = await createTempRoot('dsh-hardlinks-');
    await writeTestFile(path.join(root, 'a'), 'data');
    await fs.link(path.join(root, 'a'), path.join(root, 'a-link'));
    await writeTestFile(path.join(root, 'b'), 'same');
    await writeTestFile(path.join(root, 'c'), 'same');
    const large = await scanLargeFiles(root, { minBytes: 1 });
    assert.equal(large.items.length, 3);
    assert.ok(large.items.every((item) => item.identity?.ino));
    const limited = await scanDuplicateFiles(root, { maxReadBytes: 8 });
    assert.equal(limited.groups.length, 0);
    assert.equal(limited.coverage.readBytes, 8);
    assert.ok(limited.coverage.reasons.includes('read-budget'));
    const full = await scanDuplicateFiles(root);
    assert.equal(full.groups.length, 1);
    assert.equal(full.totalWastedBytes, 4);
    assert.equal(full.coverage.readBytes, 16);
  });
  test('已取消不读取；跳过目录链接与外部文件', async () => {
    const root = await createTempRoot('dsh-junction-');
    const outside = await createTempRoot('dsh-outside-');
    await writeTestFile(path.join(outside, 'hidden'), 'secret');
    const link = path.join(root, 'junction');
    await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(scanLargeFiles(root, { signal: AbortSignal.abort() }));
    const large = await scanLargeFiles(root, { minBytes: 1 });
    assert.equal(large.items.length, 0);
    assert.ok(large.coverage.reasons.includes('unsafe-or-inaccessible'));
    await assert.rejects(scanLargeFiles(link));
  });
  test('同根的大文件与重复扫描只发现一次，同一文件跨分类不重复累计', async () => {
    const root = await createTempRoot('dsh-scan-shared-');
    await writeTestFile(path.join(root, 'a'), '123');
    await writeTestFile(path.join(root, 'b'), '123');
    let calls = 0;
    const { discover } = await import('../discovery/walk.ts');
    const report = await scanJunk({
      categories: ['large-files', 'duplicates'],
      largeFilesRootDir: root,
      duplicatesRootDir: root,
      largeFileOptions: { minBytes: 1 },
      discoverMetadata: (dir, opt) => {
        calls++;
        return discover(dir, opt);
      },
    });
    assert.equal(calls, 1);
    assert.equal(report.totalBytes, 6);
    assert.equal(report.duplicateGroups[0].wastedBytes, 3);
  });
});
