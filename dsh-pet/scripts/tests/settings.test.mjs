// Real React + Chromium; API fixtures never touch the user's DSH configuration.
// First run: pnpm exec playwright install chromium
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { launchTestBrowser } from './test-browser.mjs';
import { rolldown } from 'rolldown';

const pet = {
  id: 'pet-1',
  name: 'Blue',
  size: 240,
  balanceEnabled: true,
  whisperEnabled: false,
  workStatusEnabled: true,
  fixedEnabled: false,
  display: 'web',
  position: { corner: 'top-right', marginX: 20, marginY: 20 },
};
const defaults = {
  main: {
    pets: [pet],
    notificationsEnabled: true,
    whisperImageEnabled: false,
    chatImageEnabled: false,
    confineToScreen: false,
    physics: {
      gravity: 2400,
      restitution: 0.6,
      groundFriction: 4,
      throwPower: 1,
      ceilingBounce: false,
      petCollision: false,
      hapticEnabled: true,
      tiltGravity: true,
      shakeThrow: true,
      dragSpring: true,
    },
    whisperModel: { provider: '', model: '' },
    chatModel: { provider: '', model: '' },
    chatMemoryRounds: 5,
    chatImageLimit: 10,
  },
};
const customized = {
  main: {
    ...defaults.main,
    notificationsEnabled: false,
    whisperImageEnabled: true,
    chatImageEnabled: true,
    confineToScreen: true,
    chatMemoryRounds: 19,
    chatImageLimit: 2,
    whisperModel: { provider: 'test', model: 'model' },
    chatModel: { provider: 'test', model: 'model' },
    physics: {
      ...defaults.main.physics,
      gravity: 1200,
      throwPower: 2,
      ceilingBounce: true,
      petCollision: true,
      hapticEnabled: false,
      tiltGravity: false,
      shakeThrow: false,
      dragSpring: false,
    },
  },
};
let browser, server, url;
before(async () => {
  const bundle = await rolldown({
    input: fileURLToPath(new URL('./settings.fixture.js', import.meta.url)),
    platform: 'browser',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  });
  const { output } = await bundle.generate({ format: 'iife' });
  await bundle.close();
  server = createServer((req, res) => {
    if (req.url === '/fixture.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end(output[0].code);
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(
      `<html><head><style>:root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-label-primary:#202020;--dsw-alias-label-secondary:#444;--dsw-alias-label-tertiary:#666;--dsw-alias-border-l2:#bbb;--dsw-alias-state-business-primary:#245eea;--dsw-alias-button-info-fill:#245eea;--dsw-alias-state-error-primary:#c22}body{margin:16px;font-family:sans-serif}</style></head><body><div id="root"></div><script>window.initialConfig=${JSON.stringify(defaults)};</script><script src="/fixture.js"></script></body></html>`,
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  browser = await launchTestBrowser();
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function open(t, { get = customized, put, post, viewport = { width: 900, height: 900 }, lang = 'en' } = {}) {
  const context = await browser.newContext({ viewport });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const writes = [],
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  // 页面只能访问本用例的回环服务；所有插件端口由合成响应提供。
  await page.route('**/*', async (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin !== url) {
      errors.push('Unexpected external request');
      return route.abort('blockedbyclient');
    }
    if (!target.pathname.startsWith('/dsh-pet-7340/')) return route.continue();
    const endpoint = target.pathname.slice('/dsh-pet-7340'.length);
    if (endpoint === '/config') {
      if (request.method() === 'PUT') {
        writes.push(request.postDataJSON());
        if (put) return put(route);
        return route.fulfill({ json: customized });
      }
      if (request.method() === 'POST') return post ? post(route) : route.fulfill({ json: defaults });
      if (typeof get === 'function') return get(route);
      return route.fulfill({ json: get });
    }
    if (endpoint === '/config/meta') {
      return route.fulfill({
        json: {
          user: '/test/main-config.jsonc',
          default: '/test/assets/config.jsonc',
          animations: '/test/main-animation',
        },
      });
    }
    if (endpoint === '/models')
      return route.fulfill({
        json: { providers: [{ id: 'test', name: 'Test', models: [{ id: 'model', name: 'Model' }] }] },
      });
    if (['/voice/voices', '/voice/hear-providers', '/memory/providers'].includes(endpoint))
      return route.fulfill({ json: { providers: [] } });
    if (endpoint === '/logo')
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRf8AAAAASUVORK5CYII=',
          'base64',
        ),
      });
    errors.push('Missing HTTP fixture: ' + request.method() + ' ' + endpoint);
    return route.fulfill({ status: 404, body: 'unknown fixture endpoint' });
  });
  await page.goto(`${url}/?lang=${lang}`);
  await page.locator('.dsh-pet-cfg').waitFor();
  return { page, writes };
}

/** 两处可见的保存入口都受同一加载闸门，任一可用都算越过边界。 */
async function assertSaveBlocked(page) {
  const states = await page
    .getByRole('button', { name: 'Save', exact: true })
    .evaluateAll((buttons) => buttons.map((button) => button.disabled));
  assert.deepEqual(states, [true, true]);
}
/** GET 的实例按条目分层；提交的实例另外带有编辑时的素材根。 */
function submittedMain(main) {
  return { ...main, pets: main.pets.map((p) => ({ ...p, assetRoot: 'main' })) };
}
async function save(page) {
  await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'PUT'),
    page.getByRole('button', { name: 'Save', exact: true }).first().click(),
  ]);
}

test('config save errors: write failures keep edits visible and allow a retry', async (t) => {
  let attempts = 0;
  const { page, writes } = await open(t, {
    put: (route) =>
      ++attempts === 1
        ? route.fulfill({ status: 500, json: { error: 'failed to save config' } })
        : route.fulfill({ json: customized }),
  });
  const size = page.locator('input[type="number"]').first();
  await page.getByRole('button', { name: 'Save', exact: true }).first().waitFor({ state: 'visible' });
  await size.fill('320');
  await save(page);
  await page
    .getByText(
      'Failed to save config. Check the server connection, configuration directory write permissions and server log.',
      { exact: true },
    )
    .first()
    .waitFor();
  assert.equal(await page.getByText('Failed to load config', { exact: true }).count(), 0);
  assert.equal(await size.inputValue(), '320');
  await save(page);
  await page.getByText('Saved — the pets updated instantly.', { exact: true }).first().waitFor();
  assert.equal(writes[1].pets[0].size, 320);
});

test('config save errors: validation failures explain the rejected configuration', async (t) => {
  const { page } = await open(t, {
    put: (route) => route.fulfill({ json: { ok: false, reason: 'bad-request', message: 'invalid pet config' } }),
  });
  await save(page);
  await page
    .getByText('Failed to save config: invalid configuration. Check the values and try again.', { exact: true })
    .first()
    .waitFor();
});

test('config save errors: network failures display a save error and release the button', async (t) => {
  const { page } = await open(t, { put: (route) => route.abort('failed') });
  await page.getByRole('button', { name: 'Save', exact: true }).first().click();
  await page
    .getByText(
      'Failed to save config. Check the server connection, configuration directory write permissions and server log.',
      { exact: true },
    )
    .first()
    .waitFor();
  assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).first().isEnabled(), true);
});

test('config save errors: sync failures use the sync message', async (t) => {
  const { page } = await open(t, { post: (route) => route.fulfill({ status: 500, json: { error: 'write failed' } }) });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: 'Sync', exact: true }).last().click();
  await page
    .getByText('Failed to sync config. Check the server connection and configuration directory write permissions.', {
      exact: true,
    })
    .first()
    .waitFor();
});

test('sync business failure: a 200 failure entity is not a merged configuration', async (t) => {
  const { page, writes } = await open(t, {
    post: (route) => route.fulfill({ json: { ok: false, reason: 'generate-error', message: 'failed to sync config' } }),
  });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: 'Sync', exact: true }).last().click();
  await page
    .getByText('Failed to sync config. Check the server connection and configuration directory write permissions.', {
      exact: true,
    })
    .first()
    .waitFor();
  await save(page);
  assert.equal(writes[0].chatMemoryRounds, 19);
});

test('pending config prevents editing and saving placeholder defaults', async (t) => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const { page, writes } = await open(t, {
    get: async (route) => {
      await pending;
      await route.fulfill({ json: customized });
    },
  });
  try {
    await assertSaveBlocked(page);
    assert.equal(await page.locator('input[type=text]').first().isDisabled(), true);
    assert.deepEqual(writes, []);
  } finally {
    release();
  }
});

for (const failure of ['http', 'network', 'malformed', 'null']) {
  test(`failed config (${failure}) is visible, blocks Save and can be retried`, async (t) => {
    let fail = true;
    const { page, writes } = await open(t, {
      get: (route) =>
        !fail
          ? route.fulfill({ json: customized })
          : failure === 'network'
            ? route.abort()
            : route.fulfill(
                failure === 'http' ? { status: 503, body: 'unavailable' } : { json: failure === 'null' ? null : {} },
              ),
    });
    await page.getByRole('alert').waitFor();
    await assertSaveBlocked(page);
    assert.deepEqual(writes, []);
    fail = false;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await save(page);
    assert.equal(writes.length, 1);
    for (const [key, value] of Object.entries(submittedMain(customized.main)))
      assert.deepEqual(writes[0][key], value, key);
  });
}

test('Sync updates all controls so a subsequent Save preserves the restored defaults', async (t) => {
  const { page, writes } = await open(t);
  await save(page);
  assert.equal(writes[0].chatMemoryRounds, 19);
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: 'Sync', exact: true }).last().click();
  await save(page);
  assert.equal(writes.length, 2);
  for (const [key, value] of Object.entries(submittedMain(defaults.main))) assert.deepEqual(writes[1][key], value, key);
});

test('fresh config refreshes the pet list instead of saving an old bridge snapshot', async (t) => {
  const fresh = { main: { ...customized.main, pets: [{ ...pet, name: 'Updated elsewhere', size: 360 }] } };
  const { page, writes } = await open(t, { get: fresh });
  await save(page);
  assert.deepEqual(writes[0].pets, submittedMain(fresh.main).pets);
});

for (const lang of ['en', 'zh']) {
  for (const width of [360, 520, 900]) {
    test(`settings keep controls and toggle labels readable (${lang}, ${width}px)`, async (t) => {
      const { page } = await open(t, { viewport: { width, height: 800 }, lang });
      const toggleLabels = page.locator('.dsh-pet-cfg__toggle>label>span:visible');
      assert.ok((await toggleLabels.count()) > 0, 'toggle labels must be measured');
      const clipped = await toggleLabels.evaluateAll((labels) =>
        labels.filter((label) => label.scrollWidth > label.clientWidth).map((label) => label.textContent),
      );
      assert.deepEqual(clipped, []);
      if (process.env.DSH_PET_UI_ARTIFACTS) {
        mkdirSync(process.env.DSH_PET_UI_ARTIFACTS, { recursive: true });
        await page.screenshot({
          path: join(process.env.DSH_PET_UI_ARTIFACTS, 'settings-' + lang + '-' + width + '.png'),
          fullPage: true,
        });
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    });
  }
}

test('model picker remains anchored while the responsive settings panel is scrolled', async (t) => {
  const { page, writes } = await open(t, { viewport: { width: 900, height: 700 } });
  const trigger = page.locator('.dsh-pet-mp__trigger').first();
  // 新的设置卡片改变了选择器的文档位置；在目标可见时验证真实滚动，而非滚回页首丢掉锚点。
  await trigger.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await trigger.click();
  const panel = page.getByRole('menu');
  await panel.waitFor();
  const anchorScroll = await page.evaluate(() => window.scrollY);
  for (const scrollY of [anchorScroll, anchorScroll + 120]) {
    await page.evaluate((y) => window.scrollTo(0, y), scrollY);
    await page.waitForFunction((wantedScroll) => {
      if (Math.abs(window.scrollY - wantedScroll) > 1) return false;
      const trigger = document.querySelector('.dsh-pet-mp__trigger').getBoundingClientRect();
      const panel = document.querySelector('.dsh-pet-mp__panel').getBoundingClientRect();
      const gap = Math.min(Math.abs(panel.top - trigger.bottom - 4), Math.abs(trigger.top - panel.bottom - 4));
      return (
        trigger.top >= 0 &&
        trigger.bottom <= innerHeight &&
        gap < 2 &&
        Math.abs(panel.left - trigger.left) < 2 &&
        panel.top >= 0 &&
        panel.bottom <= innerHeight
      );
    }, scrollY);
  }
  await page.getByRole('menuitemradio', { name: 'Follow current conversation' }).click();
  await save(page);
  assert.deepEqual(writes[0].whisperModel, { provider: '', model: '' });
});
