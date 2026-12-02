/**
 * 本地轻量文档与快捷方式摘要提取器的单元测试：覆盖敏感文件保护、文本、.docx（纯 zlib）、.url 与 .lnk。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  extractDocxTextFromBuffer,
  inspectDocument,
  inspectDocuments,
  isSensitiveDocumentPath,
  parseUrlShortcutContent,
} from './doc-inspector.ts';

const tempRoots: string[] = [];

async function createTempRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-doc-inspector-'));
  tempRoots.push(dir);
  return dir;
}

/** 构造最小合规 ZIP 缓冲区（支持 stored=0 与 deflate=8），用于零依赖测试 .docx 读取。 */
function buildMinimalZip(
  entries: readonly { readonly name: string; readonly data: Buffer; readonly deflate?: boolean }[],
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const payload = entry.deflate ? deflateRawSync(entry.data) : entry.data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('isSensitiveDocumentPath 与敏感文件跳过', () => {
  test('自动跳过 .env、密钥证书及含 secret/password/token/credential 的文件名', async () => {
    const root = await createTempRoot();
    const sensitiveFiles = [
      '.env',
      '.env.production',
      'tls.pem',
      'private.key',
      'cert.pfx',
      'my-secret-config.txt',
      'db_password.csv',
      'github-token.json',
      'gcp-credential-export.md',
    ];

    for (const fileName of sensitiveFiles) {
      assert.equal(isSensitiveDocumentPath(fileName), true, `${fileName} 应命中敏感规则`);
      const fullPath = path.join(root, fileName);
      await fs.writeFile(fullPath, 'SUPER_SECRET_VALUE_123456', 'utf8');
      const inspected = await inspectDocument(fullPath);
      assert.equal(inspected.kind, 'sensitive');
      assert.equal(inspected.skippedSensitive, true);
      assert.equal(inspected.snippet, '', `敏感文件 ${fileName} 绝不能泄露内容摘要`);
    }

    assert.equal(isSensitiveDocumentPath('quarterly-report.docx'), false);
  });
});

describe('inspectDocument —— 文本、.docx、.url 与 .lnk 读取', () => {
  test('提取 .txt / .md / .json / .csv 前 N 字符摘要并剥离 UTF-8 BOM', async () => {
    const root = await createTempRoot();
    const txtPath = path.join(root, 'notes.txt');
    const mdPath = path.join(root, 'plan.md');
    const jsonPath = path.join(root, 'meta.json');
    const csvPath = path.join(root, 'sales.csv');

    await fs.writeFile(txtPath, '\uFEFF第一行内容   第二段   第三段超长文本内容', 'utf8');
    await fs.writeFile(mdPath, '# 项目周报\n\n已完成阶段一目标。', 'utf8');
    await fs.writeFile(jsonPath, '{"project":"dsh-pet","status":"ok"}', 'utf8');
    await fs.writeFile(csvPath, 'month,revenue\n2026-10,12000\n', 'utf8');

    const txtDoc = await inspectDocument(txtPath, { maxChars: 12 });
    assert.equal(txtDoc.kind, 'text');
    assert.equal(txtDoc.snippet, '第一行内容 第二段 第三');

    const mdDoc = await inspectDocument(mdPath);
    assert.equal(mdDoc.kind, 'markdown');
    assert.ok(mdDoc.snippet.includes('# 项目周报'));

    const jsonDoc = await inspectDocument(jsonPath);
    assert.equal(jsonDoc.kind, 'json');
    assert.ok(jsonDoc.snippet.includes('dsh-pet'));

    const csvDoc = await inspectDocument(csvPath);
    assert.equal(csvDoc.kind, 'csv');
    assert.ok(csvDoc.snippet.includes('month,revenue'));
  });

  test('纯 node:zlib 零依赖解析 .docx 正文（同时覆盖 Deflate 压缩与 Stored 未压缩）', async () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
      '<w:body>',
      '<w:p><w:r><w:t>2026 年度财务 &amp; 研发总结</w:t></w:r></w:p>',
      '<w:p><w:r><w:t>核心指标 &#x4E2D;&#x6587; &lt;达成&gt;</w:t></w:r></w:p>',
      '</w:body></w:document>',
    ].join('');

    const deflatedZip = buildMinimalZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>', 'utf8'), deflate: true },
      { name: 'word/document.xml', data: Buffer.from(xml, 'utf8'), deflate: true },
    ]);
    const storedZip = buildMinimalZip([{ name: 'word/document.xml', data: Buffer.from(xml, 'utf8'), deflate: false }]);

    assert.equal(extractDocxTextFromBuffer(deflatedZip, 100), '2026 年度财务 & 研发总结\n核心指标 中文 <达成>');
    assert.equal(extractDocxTextFromBuffer(storedZip, 12), '2026 年度财务 &');

    const root = await createTempRoot();
    const docxPath = path.join(root, 'report.docx');
    await fs.writeFile(docxPath, deflatedZip);
    const inspected = await inspectDocument(docxPath, { maxChars: 60 });
    assert.equal(inspected.kind, 'docx');
    assert.equal(inspected.skippedSensitive, false);
    assert.ok(inspected.snippet.includes('2026 年度财务 & 研发总结'));

    // 损坏的 docx 优雅降级不抛异常
    const brokenPath = path.join(root, 'broken.docx');
    await fs.writeFile(brokenPath, 'not-a-zip-archive', 'utf8');
    const brokenDoc = await inspectDocument(brokenPath);
    assert.equal(brokenDoc.kind, 'docx');
    assert.equal(brokenDoc.snippet, '');
    assert.ok(brokenDoc.note?.includes('解析 docx 失败'));

    // 畸形越界数字 XML 实体不会触发 RangeError，其余正文正常提取
    const malformedEntityXml =
      '<w:document><w:body><w:p><w:r><w:t>前缀&#99999999;&#x110000;后缀</w:t></w:r></w:p></w:body></w:document>';
    const malformedZip = buildMinimalZip([
      { name: 'word/document.xml', data: Buffer.from(malformedEntityXml, 'utf8'), deflate: true },
    ]);
    assert.equal(extractDocxTextFromBuffer(malformedZip, 100), '前缀后缀');
  });

  test('解析 .url 目标网址并标记 .lnk 为软件快捷方式', async () => {
    const root = await createTempRoot();
    const urlPath = path.join(root, 'GitHub.url');
    const lnkPath = path.join(root, 'Visual Studio Code.lnk');

    await fs.writeFile(urlPath, '[InternetShortcut]\r\nURL=https://github.com/Chino0w0/dsh-pet-manager\r\n', 'utf8');
    await fs.writeFile(lnkPath, Buffer.from([0x4c, 0x00, 0x00, 0x00]));

    const urlDoc = await inspectDocument(urlPath);
    assert.equal(urlDoc.kind, 'web-shortcut');
    assert.equal(urlDoc.targetUrl, 'https://github.com/Chino0w0/dsh-pet-manager');
    assert.ok(urlDoc.snippet.includes('https://github.com/Chino0w0/dsh-pet-manager'));

    // 非 http/https 协议的 .url 应被过滤
    assert.equal(parseUrlShortcutContent('[InternetShortcut]\nURL=javascript:alert(1)\n'), undefined);

    const lnkDoc = await inspectDocument(lnkPath);
    assert.equal(lnkDoc.kind, 'app-shortcut');
    assert.ok(lnkDoc.snippet.includes('Visual Studio Code'));

    const batch = await inspectDocuments([urlPath, lnkPath], { maxFiles: 1 });
    assert.equal(batch.length, 1);
    assert.equal(batch[0].kind, 'web-shortcut');
  });
});

test('摘录只读同一快照：替换文件、客户端伪造与硬链接全部跳过', async () => {
  const root = await createTempRoot();
  const file = path.join(root, 'note.txt');
  await fs.writeFile(file, 'before');
  const { EverythingClient } = await import('./everything.ts');
  const summary = await new EverythingClient({ mode: 'native' }).summarizeDirectory(root);
  const entry = summary.representativeFiles[0];
  assert.equal((await inspectDocument(entry)).snippet, 'before');
  assert.equal((await inspectDocument({ ...entry })).snippet, '');
  await fs.rename(file, path.join(root, 'original'));
  await fs.writeFile(file, 'secret-after-replacement');
  const changed = await inspectDocument(entry);
  assert.equal(changed.snippet, '');
  assert.ok(changed.note);
  await fs.link(file, path.join(root, 'alias.txt'));
  assert.equal((await inspectDocument(file)).snippet, '');
});

test('Windows 离线属性：仅修改合成文件的属性，不读取正文', { skip: process.platform !== 'win32' }, async () => {
  const root = await createTempRoot();
  const file = path.join(root, 'offline.txt');
  await fs.writeFile(file, 'not-for-disclosure');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const attrib = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'attrib.exe');
  const run = promisify(execFile);
  await run(attrib, ['+O', file], { windowsHide: true, timeout: 5000 });
  try {
    const doc = await inspectDocument(file);
    assert.equal(doc.snippet, '');
    assert.match(doc.note ?? '', /已跳过/);
  } finally {
    await run(attrib, ['-O', file], { windowsHide: true, timeout: 5000 });
  }
});
