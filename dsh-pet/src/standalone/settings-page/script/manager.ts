/**
 * 「电脑管家」面板脚本总装配：共享状态、数据懒加载、子页签切换与格式化工具。
 *
 * 仅在用户切换到 `tab-manager` 时首次拉取管家数据，首次打开 `tab-chat` 不产生任何额外请求。
 * 全部动态文本经 `make(..., { text })` / `textContent` 写入 DOM，严禁拼接 HTML 字符串或使用内联样式。
 * @module dsh-pet/src/standalone/settings-page/script/manager
 */
import { managerCleanerScript } from './manager-cleaner.ts';
import { managerSpaceScript } from './manager-space.ts';
import { managerMonitorScript } from './manager-monitor.ts';
import { managerOrganizerScript } from './manager-organizer.ts';
import { managerProcessesScript } from './manager-processes.ts';
import { managerStartupScript } from './manager-startup.ts';

/** 生成完整的「电脑管家」控制台脚本片段（拼进整页 IIFE）。 */
export function managerScript(): string {
  return [
    `
const MGR_SUBTABS = [
  { id: 'space', label: '空间账本', hint: '先看卷容量。只有你授权的目录才会建立基线，不读取文件内容。' },
  {
    id: 'monitor',
    label: '体检与监控',
    hint: '查看实际读数和采样时间。未观察到的项目不会当作正常。',
  },
  {
    id: 'cleaner',
    label: 'AI 垃圾清理',
    hint: '先选范围，在本机核对清单，再决定是否隔离。隔离可恢复，本身不释放空间。',
  },
  {
    id: 'organizer',
    label: '文件检索与整理',
    hint: '支持 Everything 极速检索或本地遍历；AI 整理先出 Dry-Run 预览，执行后支持按批次一键撤销回滚。',
  },
  {
    id: 'startup',
    label: '启动项与右键',
    hint: '先看归属和影响范围，只改确认的条目。软件后来改过的内容不会被撤销操作覆盖。',
  },
  {
    id: 'processes',
    label: '进程与快捷工具',
    hint: '排查高占用或卡死进程（系统核心进程自动保护），并集成锁屏、定时关机、清剪贴板与护眼久坐提醒。',
  },
];

const mgrState = {
  initialized: false,
  tab: 'space',
  config: null,
  health: null,
  healthStatus: { text: '', kind: '' },
  monitor: null,
  monitorStatus: { text: '', kind: '' },
  monitorSaveStatus: { text: '', kind: '' },
  aiStatus: { text: '', kind: '' },
  everythingStatus: null,
  evStatus: { text: '', kind: '' },
  cleanerCategories: ['temp', 'browser-cache', 'dev-cache', 'logs'],
  cleanerRootDir: '',
  cleanerInstruction: '',
  cleanerReport: null,
  cleanerHotspots: null,
  cleanerPlan: null,
  cleanerSelected: {},
  cleanerSelectedBuckets: {},
  cleanerAgentSteps: [],
  cleanerAgentJobId: '',
  cleanerInspectBucketId: '',
  cleanerInspectResult: null,
  cleanerStatus: { text: '', kind: '' },
  searchQuery: '',
  searchDir: '',
  searchMode: '',
  searchItems: [],
  searchStatus: { text: '', kind: '' },
  orgRootDir: '',
  orgInstruction: '',
  orgInspectDocs: false,
  orgPlan: null,
  orgStatus: { text: '', kind: '' },
  undoBatches: [],
  undoStatus: { text: '', kind: '' },
  startupItems: [],
  startupStatus: { text: '', kind: '' },
  ctxItems: [],
  ctxCategory: 'all',
  ctxStatus: { text: '', kind: '' },
  processes: [],
  procSortBy: 'memory',
  procSearch: '',
  procStatus: { text: '', kind: '' },
  shutdownDelaySeconds: 1800,
  quickStatus: { text: '', kind: '' },
  focus: null,
  loadedTabs: {},
  loading: {
    health: false,
    monitor: false,
    cleanerScan: false,
    cleanerAi: false,
    cleanerExec: false,
    fileSearch: false,
    orgPlan: false,
    orgExec: false,
    startup: false,
    contextMenu: false,
    processes: false,
  },
};

function mgrFormatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = num;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val = val / 1024;
    idx += 1;
  }
  return (idx === 0 ? String(Math.round(val)) : val.toFixed(val >= 100 ? 0 : 1)) + ' ' + units[idx];
}

function mgrFormatSpeed(bytesPerSec) {
  return mgrFormatBytes(bytesPerSec) + '/s';
}

function mgrFormatTime(tsMs) {
  if (!tsMs) return '-';
  try {
    return new Date(tsMs).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return String(tsMs);
  }
}

function mgrBadge(text, tone) {
  return make('span', { class: 'mgrBadge', 'data-tone': tone || 'muted', text: text });
}

async function mgrLoadConfig() {
  try {
    const res = await callApi('GET', '/manager/config');
    if (res && res.config) mgrState.config = res.config;
  } catch {
    /* 保留空配置，由各子卡片提示 */
  }
}

async function mgrRefreshHealth(force) {
  if (mgrState.loading.health && !force) return;
  mgrState.loading.health = true;
  mgrState.healthStatus = { text: '正在执行全面体检…', kind: '' };
  renderManagerPanel();
  try {
    const res = await callApi('GET', '/manager/health' + (force ? '?refresh=1' : ''));
    if (res && res.report) mgrState.health = res.report;
    mgrState.healthStatus = { text: '', kind: '' };
  } catch (error) {
    mgrState.healthStatus = { text: (error && error.message) || String(error), kind: 'error' };
  } finally {
    mgrState.loading.health = false;
    renderManagerPanel();
  }
}

async function mgrRefreshMonitor(refresh) {
  mgrState.loading.monitor = true;
  renderManagerPanel();
  try {
    const suffix = refresh ? '?refresh=1' : '';
    const res = await callApi('GET', '/manager/monitor' + suffix);
    if (res && res.latest) mgrState.monitor = res.latest;
    mgrState.monitorStatus = { text: '', kind: '' };
  } catch (error) {
    mgrState.monitorStatus = { text: (error && error.message) || String(error), kind: 'error' };
  } finally {
    mgrState.loading.monitor = false;
    renderManagerPanel();
  }
}

async function mgrRefreshEverythingStatus() {
  try {
    const res = await callApi('GET', '/manager/files/everything-status');
    if (res && res.status) mgrState.everythingStatus = res.status;
  } catch {
    /* 保持上次状态 */
  }
  renderManagerPanel();
}

async function mgrRefreshUndoLogs() {
  try {
    const res = await callApi('GET', '/manager/organizer/undo-logs');
    mgrState.undoBatches = (res && Array.isArray(res.batches) && res.batches) || [];
  } catch {
    /* 保持上次状态 */
  }
  renderManagerPanel();
}

async function mgrRefreshStartup() {
  mgrState.loading.startup = true;
  renderManagerPanel();
  try {
    const res = await callApi('GET', '/manager/startup');
    mgrState.startupItems = (res && Array.isArray(res.items) && res.items) || [];
  } catch (error) {
    mgrState.startupStatus = { text: (error && error.message) || String(error), kind: 'error' };
  } finally {
    mgrState.loading.startup = false;
    renderManagerPanel();
  }
}

async function mgrRefreshContextMenu() {
  mgrState.loading.contextMenu = true;
  renderManagerPanel();
  try {
    const res = await callApi('GET', '/manager/context-menu');
    mgrState.ctxItems = (res && Array.isArray(res.items) && res.items) || [];
  } catch (error) {
    mgrState.ctxStatus = { text: (error && error.message) || String(error), kind: 'error' };
  } finally {
    mgrState.loading.contextMenu = false;
    renderManagerPanel();
  }
}

async function mgrRefreshProcesses() {
  mgrState.loading.processes = true;
  renderManagerPanel();
  try {
    const params = new URLSearchParams({ sortBy: mgrState.procSortBy, limit: '80' });
    if (mgrState.procSearch.trim()) params.set('search', mgrState.procSearch.trim());
    const res = await callApi('GET', '/manager/processes?' + params.toString());
    mgrState.processes = (res && Array.isArray(res.items) && res.items) || [];
  } catch (error) {
    mgrState.procStatus = { text: (error && error.message) || String(error), kind: 'error' };
  } finally {
    mgrState.loading.processes = false;
    renderManagerPanel();
  }
}

async function mgrRefreshFocus() {
  try {
    const res = await callApi('GET', '/manager/focus');
    if (res && res.config) mgrState.focus = res.config;
  } catch {
    /* 保持默认配置 */
  }
  renderManagerPanel();
}

function selectManagerTab(tabId) {
  mgrState.tab = tabId;
  renderManagerPanel();
  if (tabId === 'space') { void mgrLoadSpace(); return; }
  if (!mgrState.config && tabId !== 'monitor') void mgrLoadConfig().then(renderManagerPanel);
  if (mgrState.loadedTabs[tabId]) return;
  mgrState.loadedTabs[tabId] = true;
  if (tabId === 'monitor') {
    void mgrLoadConfig().then(() => Promise.all([mgrRefreshHealth(false), mgrRefreshMonitor(false)]));
  } else if (tabId === 'organizer') {
    void mgrRefreshEverythingStatus();
    void mgrRefreshUndoLogs();
  } else if (tabId === 'startup') {
    void mgrRefreshStartup();
    void mgrRefreshContextMenu();
  } else if (tabId === 'processes') {
    void mgrRefreshProcesses();
    void mgrRefreshFocus();
  }
}

function renderManagerPanel() {
  const host = byId('manager-root');
  if (!host) return;
  if (typeof host.replaceChildren === 'function') host.replaceChildren();
  else {
    host.textContent = '';
    if (Array.isArray(host.children)) host.children.length = 0;
  }

  const subNav = make('div', { class: 'mgrSubNav', role: 'tablist', 'aria-label': '电脑管家功能分区' });
  let activeMeta = MGR_SUBTABS[0];
  for (const tab of MGR_SUBTABS) {
    const isActive = mgrState.tab === tab.id;
    if (isActive) activeMeta = tab;
    const btn = make('button', {
      type: 'button',
      class: 'mgrSubTab',
      id: 'mgr-subtab-' + tab.id,
      role: 'tab',
      'aria-selected': isActive ? 'true' : 'false',
      text: tab.label,
      onClick: () => selectManagerTab(tab.id),
    });
    subNav.append(btn);
  }
  const guide = make('div', { class: 'mgrGuideStrip', id: 'mgr-guide-strip', text: activeMeta.hint });
  const body = make('div', { id: 'mgr-subpanel-' + mgrState.tab });
  host.append(subNav, guide, body);

  if (mgrState.tab === 'space') renderManagerSpaceTab(body);
  else if (mgrState.tab === 'monitor') renderManagerMonitorTab(body);
  else if (mgrState.tab === 'cleaner') renderManagerCleanerTab(body);
  else if (mgrState.tab === 'organizer') renderManagerOrganizerTab(body);
  else if (mgrState.tab === 'startup') renderManagerStartupTab(body);
  else renderManagerProcessesTab(body);
}

async function ensureManagerLoaded() {
  renderManagerPanel();
  mgrState.initialized = true;
  if (mgrState.tab === 'space') await mgrLoadSpace();
}
`,
    managerSpaceScript(),
    managerMonitorScript(),
    managerCleanerScript(),
    managerOrganizerScript(),
    managerStartupScript(),
    managerProcessesScript(),
  ].join('\n');
}
