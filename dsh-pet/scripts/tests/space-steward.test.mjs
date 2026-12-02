/** 启动实际 standalone 构建与隔离 Chromium 页面；不读取账户配置或触碰真实系统菜单。 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, utimes, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { launchTestBrowser } from './test-browser.mjs';

const pkg = fileURLToPath(new URL('../../', import.meta.url));
async function until(read, timeout = 12000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const data = await read();
      if (data) return data;
    } catch (error) {
      last = error;
    }
    await delay(80);
  }
  throw new Error('等待隔离应用状态超时', { cause: last });
}

// 真实隔离、恢复用 Win32 原语，其他平台仍由单元和接口测试覆盖。
test(
  'Windows 空间管家：真实窗口链路、零重扫、离线问答、预演隔离与恢复',
  { skip: process.platform !== 'win32', timeout: 85000 },
  async (t) => {
    const parent = await realpath(os.tmpdir());
    const home = await mkdtemp(path.join(parent, 'dsh-steward-e2e-'));
    const dir = path.join(home, 'dsh-pet'),
      folder = path.join(home, 'sample'),
      temp = path.join(home, 'cache');
    const profile = path.join(home, 'profile'),
      local = path.join(profile, 'AppData', 'Local'),
      roaming = path.join(profile, 'AppData', 'Roaming');
    for (const item of [dir, folder, temp, local, roaming]) await mkdir(item, { recursive: true });
    const created = path.join(temp, 'tmpA1B2.tmp'),
      notes = path.join(temp, 'notes.tmp');
    for (const [file, value] of [
      [created, 'fixture-cache'],
      [notes, 'private draft'],
      [path.join(folder, 'lesson-recording.mp4'), 'sample media only'],
    ])
      await writeFile(file, value);
    const old = new Date(Date.now() - 10 * 86400000);
    await utimes(created, old, old);
    await utimes(notes, old, old);
    await writeFile(
      path.join(dir, 'main-config.jsonc'),
      JSON.stringify({
        pets: [{ id: 'main', name: '测试桌宠', display: 'web', whisperEnabled: false, balanceEnabled: false }],
        notificationsEnabled: false,
      }),
    );
    await writeFile(
      path.join(dir, 'manager-config.json'),
      JSON.stringify({ monitor: { enabled: false }, everything: { enabled: false, mode: 'native' } }),
    );
    const child = spawn(process.execPath, [path.join(pkg, 'lib', 'standalone.js'), '--port', '48173'], {
      cwd: pkg,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        DSH_HOME: home,
        TEMP: temp,
        TMP: temp,
        LOCALAPPDATA: local,
        APPDATA: roaming,
        USERPROFILE: profile,
        HOME: profile,
        DEEPSEEK_API_KEY: '',
        OPENAI_API_KEY: '',
      },
    });
    const ended = once(child, 'exit');
    let session, browser;
    try {
      session = await until(async () => {
        if (child.exitCode !== null) throw new Error('独立服务未启动');
        return JSON.parse(await readFile(path.join(dir, 'standalone-runtime.json'), 'utf8'));
      });
      assert.equal(session.pid, child.pid);
      const base = 'http://127.0.0.1:' + session.port,
        api = base + '/dsh-pet-7340';
      const token = { 'x-dsh-pet-token': session.token };
      assert.equal((await fetch(api + '/manager/space')).status, 403);
      browser = await launchTestBrowser();
      const page = await browser.newPage({ viewport: { width: 1180, height: 820 }, locale: 'zh-CN' });
      page.setDefaultTimeout(10000);
      const errors = [],
        calls = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (req) => {
        const u = new URL(req.url());
        if (u.origin === base && u.pathname.includes('/manager/'))
          calls.push(req.method() + ' ' + u.pathname.split('/manager/')[1]);
      });
      await page.route('**/*', (r) => (new URL(r.request().url()).origin === base ? r.continue() : r.abort()));
      const url = new URL(session.settingsUrl);
      url.searchParams.set('tab', 'manager');
      await page.goto(url.href);
      await page.locator('#mgr-space-baseline').waitFor();
      await page.getByText('尚未授权任何目录。打开此页不会自动扫描。').waitFor();
      assert.ok(!calls.some((x) => /startup|context-menu|processes|cleaner\/scan/.test(x)));
      const get = async (suffix) => {
        const res = await page.request.get(api + suffix);
        assert.equal(res.status(), 200);
        return res.json();
      };
      const count = (await get('/manager/space')).snapshot.scanCount;
      for (let i = 0; i < 10; i++) {
        const done = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/manager/space'));
        await page.locator('#mgr-space-reload').click();
        await done;
      }
      assert.equal((await get('/manager/space')).snapshot.scanCount, count);
      await page.locator('#mgr-space-root').fill(folder);
      await page.locator('#mgr-space-baseline').click();
      let root = await until(async () =>
        (await get('/manager/space')).snapshot.roots.find((r) => r.rootDir === folder && r.baseline),
      );
      assert.equal(root.baseline.fileCount, 1);
      await page.locator('#mgr-space-target').fill('10');
      await page.locator('#mgr-space-set-target').click();
      await until(async () => (await get('/manager/space')).snapshot.targetGb === 10);
      const chat = await page.request.post(api + '/chat?pet=main&surface=any', {
        data: { text: '解释选中项 ' + root.rootId + ' ' + root.baseline.baselineId + ' #1' },
      });
      const answer = await chat.json();
      assert.equal(answer.ok, true);
      assert.equal(answer.ephemeral, true);
      assert.ok(answer.text.length > 8);
      assert.ok(!answer.text.includes(folder));
      await page.locator('#mgr-slimming-guide > summary').click();
      await page.getByRole('button', { name: '打开存储设置' }).waitFor();
      await page.locator('#mgr-subtab-space').scrollIntoViewIfNeeded();
      if (process.env.DSH_PET_UI_ARTIFACTS) {
        const out = path.resolve(process.env.DSH_PET_UI_ARTIFACTS);
        await mkdir(out, { recursive: true });
        await page.screenshot({
          path: path.join(out, 'space-wide.png'),
          maskColor: '#e9f1fc',
          mask: [page.locator('#mgr-subpanel-space h4')],
        });
      }
      await page.setViewportSize({ width: 520, height: 780 });
      await page.locator('#mgr-subtab-space').scrollIntoViewIfNeeded();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      if (process.env.DSH_PET_UI_ARTIFACTS)
        await page.screenshot({
          path: path.resolve(process.env.DSH_PET_UI_ARTIFACTS, 'space-narrow.png'),
          maskColor: '#e9f1fc',
          mask: [page.locator('#mgr-subpanel-space h4')],
        });
      await page.setViewportSize({ width: 1180, height: 820 });
      await page.locator('#mgr-space-large-files-' + root.rootId).click();
      assert.equal(await page.locator('#mgr-file-dir').inputValue(), folder);
      assert.ok(!calls.includes('POST files/large'));
      const collection = page.waitForResponse(
        (r) => new URL(r.url()).pathname.endsWith('/files/large') && r.request().method() === 'POST',
      );
      await page.locator('#mgr-large-files-btn').click();
      const large = await (await collection).json();
      assert.equal(large.backend, 'native');
      assert.ok(Array.isArray(large.items));
      await page.locator('#mgr-org-root').fill(folder);
      const dis = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/organizer/disclosure'));
      await page.locator('#mgr-org-plan-btn').click();
      const shown = await (await dis).json();
      assert.equal(shown.ok, true);
      await page.locator('#mgr-org-disclosure-preview').waitFor();
      assert.ok(!(await page.locator('#mgr-org-disclosure-preview').innerText()).includes(home));
      await page.locator('#mgr-org-disclosure-cancel').click();
      assert.ok(!calls.includes('POST organizer/ai-plan'));
      await page.locator('#mgr-subtab-space').click();
      const archive = path.join(home, 'archive');
      await mkdir(archive);
      await page.locator('#mgr-space-root').fill(archive);
      await page.locator('#mgr-space-baseline').click();
      const dest = await until(async () =>
        (await get('/manager/space')).snapshot.roots.find((r) => r.rootDir === archive && r.baseline),
      );
      const srcArea = page
        .locator('section')
        .filter({ has: page.locator('#mgr-space-refresh-' + root.rootId) })
        .last();
      await srcArea.getByText(/本目录内较大的文件/).click();
      await srcArea.getByText(/#1 · lesson-recording/).click();
      await page.locator('#mgr-space-archive-open-' + root.rootId + '-1').click();
      await page.locator('#mgr-space-archive-destination').selectOption(dest.rootId);
      await page.locator('#mgr-space-archive-preview').click();
      await page.locator('#mgr-space-archive-execute').click();
      await until(() => existsSync(path.join(archive, 'lesson-recording.mp4')));
      assert.equal(
        await readFile(path.join(archive, 'lesson-recording.mp4'), 'utf8'),
        await readFile(path.join(folder, 'lesson-recording.mp4'), 'utf8'),
      );
      await page.locator('#mgr-subtab-cleaner').click();
      await page.locator('#mgr-cleaner-scan').click();
      const row = page.getByRole('row').filter({ hasText: 'tmpA1B2.tmp' }).getByRole('checkbox');
      await row.waitFor();
      assert.equal(await row.isChecked(), false);
      await row.check();
      await page.locator('#mgr-cleaner-execute').click();
      await page.locator('#mgr-cleaner-confirm').waitFor();
      assert.equal(await readFile(created, 'utf8'), 'fixture-cache');
      await page.locator('#mgr-cleaner-confirm').click();
      let dialog = page.getByRole('alertdialog');
      await dialog.getByRole('button', { name: '取消' }).click();
      assert.equal(await readFile(created, 'utf8'), 'fixture-cache');
      await page.locator('#mgr-cleaner-confirm').click();
      await page.getByRole('alertdialog').getByRole('button').last().click();
      await until(() => !existsSync(created), 20000);
      assert.equal(await readFile(notes, 'utf8'), 'private draft');
      await page.locator('#mgr-cleaner-receipts').click();
      await page.getByRole('button', { name: /^恢复 .*tmpA1B2/ }).click();
      await page.getByRole('alertdialog').getByRole('button').last().click();
      await until(() => existsSync(created));
      assert.equal(await readFile(created, 'utf8'), 'fixture-cache');
      assert.deepEqual(errors, []);
      t.diagnostic(
        '实际 Chromium ' +
          browser.version() +
          '；10 次重复打开无遍历；已核验大文件限域搜索、取消 AI 外发与归档副本；Windows 合成文件经 UI 预演、取消、隔离及恢复；其他文件未改。',
      );
    } finally {
      if (browser) await browser.close();
      if (session && child.exitCode === null) {
        try {
          await fetch('http://127.0.0.1:' + session.port + '/shutdown', {
            method: 'POST',
            headers: { 'x-dsh-pet-token': session.token },
            signal: AbortSignal.timeout(2000),
          });
        } catch {
          /* 收尾兜底 */
        }
      }
      if (child.exitCode === null) {
        const exited = await Promise.race([ended.then(() => true), delay(2500, false, { ref: false })]);
        if (!exited) {
          child.kill();
          await ended;
        }
      }
      const checked = await realpath(home);
      assert.equal(path.dirname(checked), parent);
      assert.ok(path.basename(checked).startsWith('dsh-steward-e2e-'));
      await rm(checked, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  },
);
