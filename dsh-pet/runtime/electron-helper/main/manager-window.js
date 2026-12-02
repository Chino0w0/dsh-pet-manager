'use strict';
/**
 * 原生无边框「电脑管家」桌面窗口管理器（按需懒创建 + 关闭即彻底销毁释放内存）。
 *
 * 平时仅养桌宠时不创建任何 BrowserWindow（0 MB 额外内存）；用户右键桌宠点「电脑管家」或点托盘项时
 * 在同进程内按需创建，点关闭按钮后直接销毁渲染进程归还内存，最大化降低常驻开销。
 * 窗口只允许加载当前本机回环服务地址，任何外部链接交由系统默认浏览器打开，防止跳出本机沙箱。
 * @module dsh-pet/runtime/electron-helper/main/manager-window
 */
const path = require('node:path');

const DEFAULT_WIDTH = 980;
const DEFAULT_HEIGHT = 660;
const MIN_WIDTH = 740;
const MIN_HEIGHT = 520;
const ALLOWED_TABS = new Set(['manager', 'chat', 'config']);

/**
 * 解析并拼装原生管理窗口要加载的本机已鉴权地址。
 *
 * 只有当环境变量 `siteUrl` 与 `fallbackUrl` 同源且为本机回环 HTTP 时才采纳带令牌地址，
 * 并在 `#token=...` 片段之前写入 `?tab=<tab>`，保证原生窗默认直达「电脑管家」面板。
 *
 * @param rawUrl - 调用方传入的本机 origin 或完整 URL。
 * @param siteUrl - 宿主注入的已鉴权设置页 URL（通常来自 `DSH_PET_SITE_URL`）。
 * @param initialTab - 初始激活的顶层标签（默认 `'manager'`）。
 * @returns 合法的本机 URL 字符串；地址不合法时返回 `null`。
 */
function resolveManagerWindowUrl(rawUrl, siteUrl, initialTab) {
  const tab = ALLOWED_TABS.has(initialTab) ? initialTab : 'manager';
  let base;
  try {
    base = new URL(String(rawUrl || ''));
  } catch {
    return null;
  }
  if (base.protocol !== 'http:' || (base.hostname !== '127.0.0.1' && base.hostname !== 'localhost')) {
    return null;
  }

  let target = new URL('/standalone-ai/', base.origin);
  if (typeof siteUrl === 'string' && /^https?:[/][/]/.test(siteUrl)) {
    try {
      const authed = new URL(siteUrl);
      if (authed.origin === base.origin) {
        target = authed;
      }
    } catch {
      /* 形态不合法则保持基础路径 */
    }
  }
  target.searchParams.set('tab', tab);
  return target.toString();
}

/**
 * 构造原生「电脑管家」窗口管理器。
 *
 * @param deps.BrowserWindow - Electron BrowserWindow 构造器。
 * @param deps.ipcMain - Electron ipcMain。
 * @param deps.screen - Electron screen（计算主屏工作区居中尺寸）。
 * @param deps.shell - Electron shell（外链安全转交默认浏览器）。
 * @param deps.helperDir - `runtime/electron-helper` 目录绝对路径。
 * @param deps.getSiteUrl - 读取已鉴权设置页地址的函数（默认读 `process.env.DSH_PET_SITE_URL`）。
 * @param deps.defaultOrigin - 托盘直接呼起时使用的本机服务 origin。
 */
function createManagerWindow({ BrowserWindow, ipcMain, screen, shell, helperDir, getSiteUrl, defaultOrigin }) {
  let win = null;
  let pinned = false;
  let ipcRegistered = false;
  let allowedOrigin = null;

  const isOwnedSender = (event) => {
    if (!win || win.isDestroyed()) return false;
    return BrowserWindow.fromWebContents(event.sender) === win;
  };

  const emitState = () => {
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.send('manager-win:state', {
        maximized: win.isMaximized(),
        pinned,
      });
    } catch {
      /* 窗口关闭竞态忽略 */
    }
  };

  const ensureIpc = () => {
    if (ipcRegistered) return;
    ipcRegistered = true;
    ipcMain.on('manager-win:minimize', (event) => {
      if (!isOwnedSender(event)) return;
      win.minimize();
    });
    ipcMain.on('manager-win:toggle-maximize', (event) => {
      if (!isOwnedSender(event)) return;
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
      emitState();
    });
    ipcMain.on('manager-win:toggle-pin', (event) => {
      if (!isOwnedSender(event)) return;
      pinned = !pinned;
      win.setAlwaysOnTop(pinned, 'floating');
      emitState();
    });
    ipcMain.on('manager-win:close', (event) => {
      if (!isOwnedSender(event)) return;
      // 直接关闭并销毁窗口，释放 Chromium 渲染进程内存回 0 MB
      win.close();
    });
  };

  const computeWindowBounds = () => {
    const display = screen.getPrimaryDisplay();
    const area = (display && display.workArea) || { x: 0, y: 0, width: 1280, height: 800 };
    const width = Math.min(DEFAULT_WIDTH, Math.max(MIN_WIDTH, area.width - 48));
    const height = Math.min(DEFAULT_HEIGHT, Math.max(MIN_HEIGHT, area.height - 48));
    const x = Math.round(area.x + (area.width - width) / 2);
    const y = Math.round(area.y + (area.height - height) / 2);
    return { x, y, width, height };
  };

  /**
   * 打开或聚焦原生「电脑管家」桌面窗口。
   *
   * @param rawUrl - 触发源提供的本机地址（缺省使用 `defaultOrigin`）。
   * @param initialTab - 打开后定位的顶层标签，默认 `'manager'`。
   * @returns 成功创建或聚焦时返回 `true`。
   */
  function open(rawUrl, initialTab = 'manager') {
    const tab = ALLOWED_TABS.has(initialTab) ? initialTab : 'manager';
    const siteUrl = typeof getSiteUrl === 'function' ? getSiteUrl() : process.env.DSH_PET_SITE_URL || '';
    const targetUrl = resolveManagerWindowUrl(rawUrl || defaultOrigin, siteUrl, tab);
    if (!targetUrl) return false;

    ensureIpc();

    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      try {
        win.webContents.send('manager-win:navigate', tab);
      } catch {
        /* 渲染页尚未就绪时忽略 */
      }
      return true;
    }

    pinned = false;
    allowedOrigin = new URL(targetUrl).origin;
    const bounds = computeWindowBounds();
    const iconPath = path.join(helperDir, '..', '..', 'assets', 'logo.png');

    win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      frame: false,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: '#f2f6fc',
      title: 'DSH 桌宠管家',
      icon: iconPath,
      webPreferences: {
        preload: path.join(helperDir, 'manager-preload.js'),
        // 使用独立纯内存会话分区（不带 persist:，退出不落盘），既与 defaultSession 的 file:// 拦截器隔离
        // （避免 desktop-auth 误删原生窗口发出的 X-DSH-Pet-Token），又能预先写入会话级 HttpOnly Cookie。
        partition: 'manager-window',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const currentWin = win;
    currentWin.setMenuBarVisibility(false);

    // 阻止窗口被跳离本机回环地址；任何外部 http(s) 链接转交系统默认浏览器
    currentWin.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:[/][/]/.test(url)) {
        shell.openExternal(url).catch(() => {});
      }
      return { action: 'deny' };
    });
    currentWin.webContents.on('will-navigate', (event, url) => {
      try {
        if (new URL(url).origin === allowedOrigin) return;
      } catch {
        /* 非法 URL 一律拦截 */
      }
      event.preventDefault();
      if (/^https?:[/][/]/.test(url)) {
        shell.openExternal(url).catch(() => {});
      }
    });

    currentWin.once('ready-to-show', () => {
      if (currentWin.isDestroyed()) return;
      currentWin.show();
      currentWin.focus();
      emitState();
    });
    currentWin.on('maximize', emitState);
    currentWin.on('unmaximize', emitState);
    currentWin.on('closed', () => {
      if (win === currentWin) {
        win = null;
        pinned = false;
      }
    });

    const parsedTarget = new URL(targetUrl);
    const token = new URLSearchParams(parsedTarget.hash.slice(1)).get('token') || '';
    const seedCookie =
      token &&
      currentWin.webContents.session &&
      currentWin.webContents.session.cookies &&
      typeof currentWin.webContents.session.cookies.set === 'function'
        ? currentWin.webContents.session.cookies
            .set({
              url: allowedOrigin,
              name: 'dsh_pet_token',
              value: token,
              path: '/',
              httpOnly: true,
              sameSite: 'strict',
            })
            .catch(() => {})
        : Promise.resolve();

    void seedCookie.then(() => {
      if (currentWin.isDestroyed()) return;
      return currentWin.loadURL(targetUrl).catch((error) => {
        console.error('[dsh-pet-desktop-helper] manager window loadURL failed:', error);
      });
    });
    return true;
  }

  /** 应用退出时清理打开中的管理窗口。 */
  function destroy() {
    if (!win || win.isDestroyed()) {
      win = null;
      return;
    }
    const target = win;
    win = null;
    pinned = false;
    try {
      target.destroy();
    } catch {
      /* 已销毁忽略 */
    }
  }

  return {
    open,
    destroy,
    isOpen: () => Boolean(win && !win.isDestroyed()),
  };
}

module.exports = { createManagerWindow, resolveManagerWindowUrl };
