/**
 * 原生无边框「电脑管家」窗口管理器单元测试（runtime/electron-helper/main/manager-window.js）。
 *
 * 覆盖：本机回环鉴权地址拼接、按需懒创建与关窗彻底销毁（0 MB 待机）、复点聚焦去重、
 * 无边框沙箱参数、IPC 发送者校验与外链安全拦截。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';

const require = createRequire(import.meta.url);
const { createManagerWindow, resolveManagerWindowUrl } =
  require('../../runtime/electron-helper/main/manager-window.js') as {
    resolveManagerWindowUrl: (rawUrl: string, siteUrl: string, initialTab?: string) => string | null;
    createManagerWindow: (deps: Record<string, unknown>) => {
      open: (rawUrl?: string, initialTab?: string) => boolean;
      destroy: () => void;
      isOpen: () => boolean;
    };
  };

interface FakeBrowserWindow {
  options: Record<string, unknown>;
  loadedUrl: string;
  shown: boolean;
  focused: boolean;
  minimized: boolean;
  maximized: boolean;
  pinned: boolean;
  destroyed: boolean;
  sent: Array<{ channel: string; payload: unknown }>;
  cookiesSet: Array<Record<string, unknown>>;
  listeners: Record<string, Array<(...args: unknown[]) => void>>;
  webListeners: Record<string, Array<(...args: unknown[]) => void>>;
  windowOpenHandler?: (details: { url: string }) => { action: string };
  webContents: {
    session: {
      cookies: {
        set: (cookie: Record<string, unknown>) => Promise<void>;
      };
    };
    send: (channel: string, payload: unknown) => void;
    setWindowOpenHandler: (fn: (details: { url: string }) => { action: string }) => void;
    on: (event: string, fn: (...args: unknown[]) => void) => void;
  };
  emit: (event: string, ...args: unknown[]) => void;
  emitWeb: (event: string, ...args: unknown[]) => void;
  setMenuBarVisibility: (visible: boolean) => void;
  once: (event: string, fn: (...args: unknown[]) => void) => void;
  on: (event: string, fn: (...args: unknown[]) => void) => void;
  loadURL: (url: string) => Promise<void>;
  show: () => void;
  focus: () => void;
  restore: () => void;
  minimize: () => void;
  maximize: () => void;
  unmaximize: () => void;
  isMinimized: () => boolean;
  isMaximized: () => boolean;
  isDestroyed: () => boolean;
  setAlwaysOnTop: (flag: boolean) => void;
  close: () => void;
  destroy: () => void;
}

function createHarness() {
  const created: FakeBrowserWindow[] = [];
  const ipcListeners = new Map<string, Array<(event: { sender: unknown }, ...args: unknown[]) => void>>();
  const openedExternal: string[] = [];

  class MockBrowserWindow {
    static fromWebContents(sender: unknown): FakeBrowserWindow | null {
      return created.find((w) => w.webContents === sender) ?? null;
    }

    constructor(options: Record<string, unknown>) {
      const self: FakeBrowserWindow = {
        options,
        loadedUrl: '',
        shown: false,
        focused: false,
        minimized: false,
        maximized: false,
        pinned: false,
        destroyed: false,
        sent: [],
        cookiesSet: [],
        listeners: {},
        webListeners: {},
        webContents: {
          session: {
            cookies: {
              async set(cookie) {
                self.cookiesSet.push(cookie);
              },
            },
          },
          send(channel, payload) {
            self.sent.push({ channel, payload });
          },
          setWindowOpenHandler(fn) {
            self.windowOpenHandler = fn;
          },
          on(event, fn) {
            if (!self.webListeners[event]) self.webListeners[event] = [];
            self.webListeners[event].push(fn);
          },
        },
        emit(event, ...args) {
          for (const fn of self.listeners[event] ?? []) fn(...args);
        },
        emitWeb(event, ...args) {
          for (const fn of self.webListeners[event] ?? []) fn(...args);
        },
        setMenuBarVisibility() {},
        once(event, fn) {
          if (!self.listeners[event]) self.listeners[event] = [];
          self.listeners[event].push(fn);
        },
        on(event, fn) {
          if (!self.listeners[event]) self.listeners[event] = [];
          self.listeners[event].push(fn);
        },
        async loadURL(url) {
          self.loadedUrl = url;
        },
        show() {
          self.shown = true;
        },
        focus() {
          self.focused = true;
        },
        restore() {
          self.minimized = false;
        },
        minimize() {
          self.minimized = true;
        },
        maximize() {
          self.maximized = true;
          self.emit('maximize');
        },
        unmaximize() {
          self.maximized = false;
          self.emit('unmaximize');
        },
        isMinimized: () => self.minimized,
        isMaximized: () => self.maximized,
        isDestroyed: () => self.destroyed,
        setAlwaysOnTop(flag) {
          self.pinned = Boolean(flag);
        },
        close() {
          self.destroyed = true;
          self.emit('closed');
        },
        destroy() {
          self.destroyed = true;
          self.emit('closed');
        },
      };
      created.push(self);
      return self as unknown as MockBrowserWindow;
    }
  }

  const ipcMain = {
    on(channel: string, fn: (event: { sender: unknown }, ...args: unknown[]) => void) {
      if (!ipcListeners.has(channel)) ipcListeners.set(channel, []);
      ipcListeners.get(channel)!.push(fn);
    },
  };

  const emitIpc = (channel: string, sender: unknown) => {
    for (const fn of ipcListeners.get(channel) ?? []) fn({ sender });
  };

  const managerWindow = createManagerWindow({
    BrowserWindow: MockBrowserWindow,
    ipcMain,
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    },
    shell: {
      openExternal: async (url: string) => {
        openedExternal.push(url);
      },
    },
    helperDir: 'E:\\Project\\dsh-pet\\dsh-pet\\runtime\\electron-helper',
    getSiteUrl: () => 'http://127.0.0.1:3080/standalone-ai/#token=secret-token',
    defaultOrigin: 'http://127.0.0.1:3080',
  });

  return { managerWindow, created, emitIpc, openedExternal };
}

describe('resolveManagerWindowUrl', () => {
  test('在 #token= 之前注入 ?tab=manager，仅同源回环采纳鉴权地址', () => {
    const url = resolveManagerWindowUrl(
      'http://127.0.0.1:3080',
      'http://127.0.0.1:3080/standalone-ai/#token=abc123',
      'manager',
    );
    assert.equal(url, 'http://127.0.0.1:3080/standalone-ai/?tab=manager#token=abc123');
  });

  test('跨源或非回环地址一律拒绝或不携带令牌', () => {
    assert.equal(resolveManagerWindowUrl('https://evil.example', 'http://127.0.0.1:3080/standalone-ai/#token=x'), null);
    assert.equal(resolveManagerWindowUrl('file:///C:/Windows/win.ini', ''), null);
    const stripped = resolveManagerWindowUrl(
      'http://127.0.0.1:3080',
      'http://127.0.0.1:9999/standalone-ai/#token=other',
      'unknown',
    );
    assert.equal(stripped, 'http://127.0.0.1:3080/standalone-ai/?tab=manager');
  });
});

describe('createManagerWindow 生命周期、低内存销毁与安全隔离', () => {
  test('启动期不建窗，点开后建独立会话无边框沙箱窗并预置凭据 Cookie，再点聚焦去重，关闭即销毁释放', async () => {
    const { managerWindow, created, emitIpc } = createHarness();
    assert.equal(managerWindow.isOpen(), false);
    assert.equal(created.length, 0);

    assert.equal(managerWindow.open('http://127.0.0.1:3080', 'manager'), true);
    assert.equal(managerWindow.isOpen(), true);
    assert.equal(created.length, 1);

    const win = created[0];
    assert.equal(win.options.frame, false);
    assert.equal((win.options.webPreferences as Record<string, unknown>).partition, 'manager-window');
    assert.equal((win.options.webPreferences as Record<string, unknown>).contextIsolation, true);
    assert.equal((win.options.webPreferences as Record<string, unknown>).nodeIntegration, false);
    assert.equal((win.options.webPreferences as Record<string, unknown>).sandbox, true);

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(win.cookiesSet.length, 1, '加载页面前必须向独立内存分区预置 HttpOnly 凭据 Cookie');
    assert.deepEqual(win.cookiesSet[0], {
      url: 'http://127.0.0.1:3080',
      name: 'dsh_pet_token',
      value: 'secret-token',
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
    });
    assert.equal(win.loadedUrl, 'http://127.0.0.1:3080/standalone-ai/?tab=manager#token=secret-token');

    win.emit('ready-to-show');
    assert.equal(win.shown, true);
    assert.equal(win.focused, true);

    // 重复点击不建第二个窗口，只恢复聚焦并通知切换标签
    win.minimize();
    assert.equal(win.minimized, true);
    assert.equal(managerWindow.open('http://127.0.0.1:3080', 'config'), true);
    assert.equal(created.length, 1);
    assert.equal(win.minimized, false);
    assert.ok(win.sent.some((m) => m.channel === 'manager-win:navigate' && m.payload === 'config'));

    // 外部非本窗 sender 无法操控窗口
    emitIpc('manager-win:toggle-pin', {});
    assert.equal(win.pinned, false);

    // 本窗置顶与最大化生效
    emitIpc('manager-win:toggle-pin', win.webContents);
    assert.equal(win.pinned, true);
    emitIpc('manager-win:toggle-maximize', win.webContents);
    assert.equal(win.maximized, true);

    // 关闭按钮彻底销毁，释放渲染进程引用
    emitIpc('manager-win:close', win.webContents);
    assert.equal(win.destroyed, true);
    assert.equal(managerWindow.isOpen(), false);

    // 再次打开按需重建新窗
    assert.equal(managerWindow.open('http://127.0.0.1:3080', 'manager'), true);
    assert.equal(created.length, 2);
  });

  test('外链跳转与新窗打开均被拦截并转交系统浏览器', () => {
    const { managerWindow, created, openedExternal } = createHarness();
    managerWindow.open('http://127.0.0.1:3080', 'manager');
    const win = created[0];

    const verdict = win.windowOpenHandler?.({ url: 'https://github.com/Chino0w0/dsh-pet-manager' });
    assert.deepEqual(verdict, { action: 'deny' });
    assert.deepEqual(openedExternal, ['https://github.com/Chino0w0/dsh-pet-manager']);

    let prevented = false;
    win.emitWeb('will-navigate', { preventDefault: () => (prevented = true) }, 'https://example.com/phish');
    assert.equal(prevented, true);
    assert.equal(openedExternal.includes('https://example.com/phish'), true);
  });
});
