/**
 * Everything 文件检索适配器的单元测试：覆盖 HTTP、CLI（参数数组 + CSV 解析）与纯 Node.js 降级回退。
 * 所有测试使用注入的 fetch/CLI 替身或独立 tmpdir，不依赖本机 Everything 服务。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import {
  detectEverythingCliPath,
  EverythingClient,
  parseCsvRow,
  parseEverythingCsvOutput,
  parseEverythingTimestamp,
} from './everything.ts';

const tempRoots: string[] = [];

async function createTempRoot(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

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

describe('Everything 时间戳与 CSV 解析辅助函数', () => {
  test('正确将 Windows FILETIME 转换为 ISO 8601 时间', () => {
    // 2024-01-01T00:00:00.000Z 对应的 Windows FILETIME
    const iso = parseEverythingTimestamp('133485408000000000');
    assert.equal(iso, '2024-01-01T00:00:00.000Z');
    assert.equal(parseEverythingTimestamp(''), '');
  });

  test('正确解析带逗号与双引号转义的 CSV 行与 es.exe 输出', () => {
    assert.deepEqual(parseCsvRow('"C:\\Docs\\Q1, ""Final"".docx",4096,2026-11-20T10:00:00Z'), [
      'C:\\Docs\\Q1, "Final".docx',
      '4096',
      '2026-11-20T10:00:00Z',
    ]);

    const csvWithHeader = [
      'Filename,Size,Date Modified',
      '"C:\\Work\\report, 2026.pdf",2048,2026-11-20T12:00:00.000Z',
      '"C:\\Work\\notes.md",512,133485408000000000',
    ].join('\r\n');
    const entries = parseEverythingCsvOutput(csvWithHeader);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].name, 'report, 2026.pdf');
    assert.equal(entries[0].sizeBytes, 2048);
    assert.equal(entries[0].extension, '.pdf');
    assert.equal(entries[1].modifiedAt, '2024-01-01T00:00:00.000Z');

    // 无表头且 Size 在首列时也能自动识别列序
    const headless = '1024,2026-11-20T00:00:00.000Z,"C:\\Work\\budget.xlsx"';
    const parsedHeadless = parseEverythingCsvOutput(headless);
    assert.equal(parsedHeadless.length, 1);
    assert.equal(parsedHeadless[0].name, 'budget.xlsx');
    assert.equal(parsedHeadless[0].sizeBytes, 1024);
  });
});

describe('EverythingClient —— 本机索引边界', () => {
  test('显式 HTTP：只允许回环、拒绝重定向，结果只返回本机已核实的根内文件', async () => {
    const root = await fs.realpath(await createTempRoot('dsh-ev-http-'));
    await writeTestFile(path.join(root, 'summary.docx'), 'fixture');
    const urls: URL[] = [];
    const client = new EverythingClient({
      mode: 'http',
      httpUrl: 'http://localhost:18080',
      fetchImpl: async (input, init) => {
        assert.equal(init?.redirect, 'error');
        const url = new URL(String(input));
        urls.push(url);
        assert.equal(url.hostname, '127.0.0.1');
        return Response.json({
          totalResults: 300,
          results: [
            { name: 'summary.docx', path: root, size: '99999' },
            { name: 'summary.docx', path: root + '-outside' },
            { name: 'does-not-exist.docx', path: root },
          ],
        });
      },
    });
    assert.equal((await client.probeStatus()).available, false);
    assert.equal(urls.length, 0);
    assert.equal((await client.probeStatus(root)).available, true);
    const result = await client.search('summary', { rootDir: root });
    assert.deepEqual(
      result.items.map((e) => [e.name, e.sizeBytes]),
      [['summary.docx', 7]],
    );
    assert.equal(result.totalResults, 1);
    assert.equal(result.coverage.truncated, true);
    assert.ok(urls.every((u) => u.searchParams.get('search')?.includes(root)));
  });
  test('拒绝非回环、凭据、查询、片段与别名 URL', () => {
    for (const url of [
      'http://user@127.0.0.1',
      'http://127.0.0.1.example',
      'http://127.1',
      'file:///tmp',
      'http://localhost/?x=1',
      'http://localhost/#x',
      'http://example.test',
      'http://127.0.0.1/path',
    ])
      assert.throws(() => new EverythingClient({ httpUrl: url }), TypeError);
  });
  test('auto：实际根内 CLI 查询确认可用性，索引只交付候选，不触发 HTTP', async () => {
    const root = await fs.realpath(await createTempRoot('dsh-ev-auto-'));
    const file = path.join(root, 'app.lnk');
    await writeTestFile(file, 'stub');
    let ok = false;
    let calls = 0;
    const client = new EverythingClient({
      mode: 'auto',
      findCliPath: async () => '/fixture/es.exe',
      execCli: async (_exe, args) => {
        calls++;
        assert.ok(args.includes(root) && args.includes('-path'));
        return {
          exitCode: ok ? 0 : 1,
          stdout:
            'Filename,Size,Date Modified\n"' + file + '",400,\n"' + path.join(root + '-out', 'app.lnk') + '",900,',
          stderr: '',
        };
      },
      fetchImpl: async () => {
        assert.fail('auto 不可访问 HTTP');
      },
    });
    assert.equal((await client.probeStatus(root)).available, false);
    ok = true;
    assert.equal((await client.probeStatus(root)).available, true);
    const res = await client.search('*.lnk', { rootDir: root, filesOnly: true });
    assert.equal(calls, 3);
    assert.equal(res.backend, 'cli');
    assert.deepEqual(
      res.items.map((e) => e.sizeBytes),
      [4],
    );
  });
  test('根缺失、相对路径、保护目录在索引发现前拒绝', async () => {
    const client = new EverythingClient({
      mode: 'auto',
      isProtectedPath: () => true,
      findCliPath: async () => assert.fail('不应探测'),
    });
    for (const rootDir of ['', '.', path.resolve('blocked')]) await assert.rejects(client.search('', { rootDir }));
  });
  test('detectEverythingCliPath 支持从自定义路径或 PATH 定位 es.exe', async () => {
    const root = await createTempRoot('dsh-es-cli-');
    const exeName = process.platform === 'win32' ? 'es.exe' : 'es';
    const fakeEs = path.join(root, exeName);
    await writeTestFile(fakeEs, 'binary-stub');

    const viaCustom = await detectEverythingCliPath(fakeEs, {});
    assert.equal(viaCustom, path.resolve(fakeEs));

    const viaPath = await detectEverythingCliPath(undefined, { PATH: root });
    assert.equal(viaPath, path.resolve(fakeEs));
  });

  test('拒绝含 -export-csv / /a-d / 控制字符的开关型查询词，绝不传入 execCli 并安全回退到 native', async () => {
    const root = await createTempRoot('dsh-es-inject-');
    await writeTestFile(path.join(root, 'safe.txt'), 'ok');

    let execCalls = 0;
    const client = new EverythingClient({
      mode: 'cli',
      findCliPath: async () => 'C:\\Program Files\\Everything\\es.exe',
      execCli: async () => {
        execCalls += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    for (const maliciousQuery of ['-export-csv C:\\evil.csv', 'report /a-d', 'foo\n-save-settings', 'bar\0baz']) {
      const result = await client.search(maliciousQuery, { rootDir: root });
      assert.equal(execCalls, 0, `恶意查询 "${maliciousQuery}" 绝不得触发 execCli`);
      assert.equal(result.backend, 'native', '拦截后应安全回退到 native 遍历');
      assert.ok(result.fallbackReason?.includes('已拒绝执行'), '应记录拒绝原因');
    }
  });
});

describe('EverythingClient —— auto 无缝回退至 native、findLargest 与 summarizeDirectory', () => {
  test('HTTP 与 CLI 均不可用时自动无缝回退到纯 Node.js 遍历并生成准确目录画像', async () => {
    const root = await createTempRoot('dsh-everything-native-');
    await writeTestFile(path.join(root, 'Q3报告.docx'), Buffer.alloc(1200, 1));
    await writeTestFile(path.join(root, 'todo.md'), '# hello\nworld');
    await writeTestFile(path.join(root, 'README'), 'no-ext');
    await writeTestFile(path.join(root, 'media', 'clip.mp4'), Buffer.alloc(8000, 2));
    await writeTestFile(path.join(root, 'docs', 'spec.md'), Buffer.alloc(500, 3));
    await writeTestFile(path.join(root, 'docs', 'budget.csv'), Buffer.alloc(900, 4));

    const client = new EverythingClient({
      mode: 'auto',
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
      findCliPath: async () => null,
    });

    const status = await client.probeStatus();
    assert.equal(status.available, false);
    assert.equal(status.backend, 'native');

    const mdSearch = await client.search('ext:md', { rootDir: root });
    assert.equal(mdSearch.backend, 'native');
    assert.ok(mdSearch.fallbackReason?.includes('有界本机遍历'), '应记录自动回退原因');
    assert.equal(mdSearch.items.length, 2);
    assert.ok(mdSearch.items.every((item) => item.extension === '.md'));

    const largest = await client.findLargest(root, 2);
    assert.equal(largest.backend, 'native');
    assert.equal(largest.items.length, 2);
    assert.equal(largest.items[0].name, 'clip.mp4');
    assert.equal(largest.items[0].sizeBytes, 8000);
    assert.equal(largest.items[1].name, 'Q3报告.docx');

    const summary = await client.summarizeDirectory(root);
    assert.equal(summary.backend, 'native');
    assert.equal(summary.totalFiles, 6);
    assert.equal(summary.totalDirectories, 2);
    assert.equal(summary.topSubdirectories[0].name, 'media', 'media 子目录体积最大应排首位');
    assert.equal(summary.topSubdirectories[0].totalBytes, 8000);
    assert.ok(summary.extensionDistribution.some((bucket) => bucket.extension === '.md' && bucket.count === 2));
    assert.ok(summary.extensionDistribution.some((bucket) => bucket.extension === '(none)' && bucket.count === 1));
    assert.ok(summary.representativeFiles.some((file) => file.name === 'Q3报告.docx'));
  });
});

test('画像明确报告深度/截止预算，目录项不按命中数计费', async () => {
  const root = await createTempRoot('dsh-profile-budget-');
  await writeTestFile(path.join(root, 'dir', 'nested.txt'), 'x');
  const client = new EverythingClient({ mode: 'native' });
  const summary = await client.summarizeDirectory(root, { maxDepth: 0 });
  assert.equal(summary.truncated, true);
  assert.ok(summary.coverage.reasons.includes('depth-limit'));
  const hit = await client.search('does-not-exist', { rootDir: root, maxVisited: 1 });
  assert.equal(hit.coverage.visited, 1);
  assert.ok(hit.coverage.reasons.includes('visited-budget'));
  assert.equal(hit.items.length, 0);
});
