/**
 * 原生「电脑管家」桌面窗口 preload 桥：仅暴露最小化/最大化/置顶/关闭与标签跳转四个安全原语。
 *
 * 严格遵循 contextIsolation + sandbox：不暴露任何 Node/fs/child_process 能力，
 * 所有业务读写仍走本机回环 HTTP 鉴权接口（与 CSP default-src 'none' 完全一致）。
 * @module dsh-pet/runtime/electron-helper/manager-preload
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('managerWindow', {
  isDesktopWindow: true,
  minimize() {
    ipcRenderer.send('manager-win:minimize');
  },
  toggleMaximize() {
    ipcRenderer.send('manager-win:toggle-maximize');
  },
  togglePin() {
    ipcRenderer.send('manager-win:toggle-pin');
  },
  close() {
    ipcRenderer.send('manager-win:close');
  },
  onStateChange(cb) {
    if (typeof cb !== 'function') return;
    ipcRenderer.on('manager-win:state', (_event, payload) => {
      cb(payload);
    });
  },
  onNavigateTab(cb) {
    if (typeof cb !== 'function') return;
    ipcRenderer.on('manager-win:navigate', (_event, tab) => {
      cb(tab);
    });
  },
});
