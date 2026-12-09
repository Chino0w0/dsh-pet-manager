/**
 * 独立模式「电脑管家」控制台面板单元测试：
 * 覆盖 HTML Tab/Panel 与严格 CSP 约束、脚本语法、懒加载行为、监控独立开关提交、
 * AI 清理风险分级与二次确认、Everything/Dry-Run/回滚、右键受保护项拦截、进程与快捷控制及 XSS 防护。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { settingsPage, settingsScript, settingsStyle } from '../settings-page.ts';

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
  readonly headers: Record<string, string>;
}

interface FakeNode {
  nodeType: number;
  tag: string;
  id: string;
  className: string;
  textContent: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  hidden: boolean;
  isConnected: boolean;
  attrs: Record<string, string>;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: FakeNode[];
  listeners: Record<string, Array<(event?: unknown) => Promise<void> | void>>;
  classList: { toggle(name: string, force?: boolean): void };
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  addEventListener(name: string, fn: (event?: unknown) => Promise<void> | void): void;
  removeEventListener(): void;
  append(...kids: unknown[]): void;
  replaceChildren(...kids: unknown[]): void;
  remove(): void;
  focus(): void;
  scrollIntoView(): void;
  reportValidity(): boolean;
  querySelectorAll(selector: string): FakeNode[];
  contains(target: unknown): boolean;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
  readonly firstElementChild: FakeNode | null;
}

/** 轻量可交互 DOM 沙箱，支持整页 settingsScript 执行与深度查找节点。 */
async function mountSettingsSandbox(overrides?: {
  contextMenuToggleResponse?: Record<string, unknown>;
  cleanerScanItems?: Array<Record<string, unknown>>;
  rollbackResult?: Record<string, unknown>;
  search?: string;
  managerWindow?: Record<string, unknown>;
}) {
  const nodesById = new Map<string, FakeNode>();
  const requests: RecordedRequest[] = [];

  function createNode(tag: string, initialId = ''): FakeNode {
    const el: FakeNode = {
      nodeType: 1,
      tag: tag.toLowerCase(),
      id: initialId,
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      isConnected: true,
      attrs: initialId ? { id: initialId } : {},
      dataset: {},
      style: {},
      children: [],
      listeners: {},
      classList: { toggle() {} },
      setAttribute(name, value) {
        const str = String(value);
        el.attrs[name] = str;
        if (name === 'id') {
          el.id = str;
          nodesById.set(str, el);
        } else if (name.startsWith('data-')) {
          const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
          el.dataset[camel] = str;
        }
      },
      getAttribute(name) {
        return name in el.attrs ? el.attrs[name] : null;
      },
      addEventListener(name, fn) {
        if (!el.listeners[name]) el.listeners[name] = [];
        el.listeners[name].push(fn);
      },
      removeEventListener() {},
      append(...kids) {
        for (const kid of kids) {
          if (kid && typeof kid === 'object') el.children.push(kid as FakeNode);
        }
      },
      replaceChildren(...kids) {
        el.children.length = 0;
        el.append(...kids);
      },
      remove() {
        el.isConnected = false;
      },
      focus() {},
      scrollIntoView() {},
      reportValidity: () => true,
      querySelectorAll: () => [],
      contains: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 36, width: 200, height: 36 }),
      get firstElementChild() {
        return el.children.find((kid) => kid && kid.nodeType === 1) ?? null;
      },
    };
    if (initialId) nodesById.set(initialId, el);
    return el;
  }

  const body = createNode('body');
  const tabChat = createNode('button', 'tab-chat');
  tabChat.className = 'navCell';
  tabChat.dataset = { tab: 'chat', title: '对话' };
  const tabConfig = createNode('button', 'tab-config');
  tabConfig.className = 'navCell';
  tabConfig.dataset = { tab: 'config', title: '配置' };
  const tabManager = createNode('button', 'tab-manager');
  tabManager.className = 'navCell';
  tabManager.dataset = { tab: 'manager', title: '电脑管家' };

  const panelChat = createNode('section', 'panel-chat');
  const panelConfig = createNode('section', 'panel-config');
  panelConfig.hidden = true;
  const panelManager = createNode('section', 'panel-manager');
  panelManager.hidden = true;
  const managerRoot = createNode('div', 'manager-root');
  panelManager.append(managerRoot);
  const pageTitle = createNode('h1', 'page-title');
  pageTitle.textContent = '对话';

  const navCells = [tabChat, tabConfig, tabManager];

  const getElementById = (id: string): FakeNode => {
    const found = nodesById.get(id);
    if (found) return found;
    return createNode('div', id);
  };

  let managerConfig: Record<string, unknown> = {
    monitor: {
      enabled: true,
      intervalMs: 3000,
      cpuEnabled: true,
      memoryEnabled: true,
      diskEnabled: true,
      networkEnabled: true,
      temperatureEnabled: false,
      petLinkageEnabled: true,
      cooldownMs: 60000,
      thresholds: { cpuPercent: 85, memoryPercent: 85, diskUsedPercent: 90, tempCelsius: 85 },
    },
    everything: { enabled: true, mode: 'auto', cliPath: '', httpUrl: '', timeoutMs: 8000 },
    ai: { mode: 'inherit', protocol: 'openai-compatible', baseUrl: '', model: '', hasApiKey: true },
    safety: { useRecycleBin: true, extraProtectedPaths: [], maxCleanupItems: 500 },
  };

  const fetchMock = async (
    url: string,
    opts?: { method?: string; body?: string; headers?: Record<string, string> },
  ) => {
    const method = opts?.method ?? 'GET';
    const parsedBody = opts?.body ? JSON.parse(opts.body) : undefined;
    requests.push({ url, method, body: parsedBody, headers: opts?.headers ?? {} });

    const reply = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload });

    if (url === '/dsh-pet-7340/manager/config' && method === 'GET') {
      return reply({ ok: true, config: managerConfig });
    }
    if (url === '/dsh-pet-7340/manager/config' && method === 'PUT') {
      const patch = parsedBody as Record<string, Record<string, unknown>>;
      if (patch.monitor) {
        managerConfig = { ...managerConfig, monitor: { ...(managerConfig.monitor as object), ...patch.monitor } };
      }
      if (patch.ai) {
        const curAi = managerConfig.ai as Record<string, unknown>;
        const nextHasKey = patch.ai.clearApiKey ? false : patch.ai.apiKey ? true : curAi.hasApiKey;
        managerConfig = {
          ...managerConfig,
          ai: {
            mode: patch.ai.mode ?? curAi.mode,
            protocol: patch.ai.protocol ?? curAi.protocol,
            baseUrl: patch.ai.baseUrl ?? curAi.baseUrl,
            model: patch.ai.model ?? curAi.model,
            hasApiKey: nextHasKey,
          },
        };
      }
      return reply({ ok: true, config: managerConfig });
    }
    if (url === '/dsh-pet-7340/manager/health') {
      return reply({
        ok: true,
        report: {
          score: 88,
          grade: 'good',
          headline: '系统运行良好，发现 1 项可优化建议',
          issueCount: 1,
          checkedAtMs: 1700000000000,
          items: [
            {
              category: 'junk',
              title: '系统垃圾',
              status: 'warning',
              deduction: 12,
              maxDeduction: 20,
              summary: '检测到 1.2 GB 临时缓存',
              suggestion: { actionId: 'clean-junk', label: '前往清理', detail: '建议使用 AI 垃圾清理' },
            },
          ],
        },
      });
    }
    if (url.startsWith('/dsh-pet-7340/manager/monitor')) {
      return reply({
        ok: true,
        latest: {
          timestampMs: 1700000000000,
          switches: managerConfig.monitor,
          cpu: { usagePercent: 24.5, cores: 8, model: 'Mock CPU', speedMhz: 3200 },
          memory: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, freeBytes: 8 * 1024 ** 3, usedPercent: 50 },
          disk: {
            drives: [
              {
                mount: 'C:',
                totalBytes: 500 * 1024 ** 3,
                usedBytes: 250 * 1024 ** 3,
                freeBytes: 250 * 1024 ** 3,
                usedPercent: 50,
              },
            ],
            totalBytes: 500 * 1024 ** 3,
            usedBytes: 250 * 1024 ** 3,
            freeBytes: 250 * 1024 ** 3,
            usedPercent: 50,
            maxUsedPercent: 50,
            hottestMount: 'C:',
            cached: false,
          },
          network: {
            rxBytesPerSec: 2048,
            txBytesPerSec: 1024,
            rxTotalBytes: 10000,
            txTotalBytes: 5000,
            interfaceCount: 1,
          },
          temperature: { available: false, reason: '未检测到 WMI 温度传感器，已优雅降级' },
          alerts: [],
        },
      });
    }
    if (url === '/dsh-pet-7340/manager/cleaner/scan') {
      const scanItems = overrides?.cleanerScanItems ?? [
        {
          path: 'C:\\Temp\\safe.tmp',
          category: 'temp',
          sizeBytes: 10240,
          modifiedAt: '2026-11-20',
          source: 'user-temp',
        },
        {
          path: 'C:\\Users\\Me\\important.docx',
          category: 'temp',
          sizeBytes: 10240,
          modifiedAt: '2026-11-20',
          source: 'user-temp',
        },
      ];
      return reply({
        ok: true,
        scanId: 'scan-1',
        report: {
          scannedAt: '2026-11-21T03:00:00.000Z',
          durationMs: 120,
          totalBytes: scanItems.length * 10240,
          categories: [{ category: 'temp', itemCount: scanItems.length, totalBytes: scanItems.length * 10240 }],
          duplicateGroups: [],
          warnings: [],
          items: scanItems,
        },
        hotspots: {
          scannedAt: '2026-11-21T03:00:00.000Z',
          totalItems: scanItems.length,
          totalBytes: scanItems.length * 10240,
          bucketCount: 2,
          categories: [{ category: 'temp', itemCount: scanItems.length, totalBytes: scanItems.length * 10240 }],
          buckets: [
            {
              bucketId: 'b1',
              dirPath: 'C:\\Temp',
              label: '用户/系统临时目录 (Temp)',
              category: 'temp',
              source: 'user-temp',
              itemCount: 1,
              totalBytes: 10240,
              ageBreakdown: {
                older30dCount: 0,
                older30dBytes: 0,
                days7to30Count: 0,
                days7to30Bytes: 0,
                days1to7Count: 1,
                days1to7Bytes: 10240,
                within24hCount: 0,
                within24hBytes: 0,
              },
              topExtensions: [{ ext: '.tmp', count: 1, bytes: 10240 }],
              sampleItems: [],
              focusHints: ['陈旧临时缓存'],
            },
          ],
          topLargeFiles: [],
          duplicateSummary: { groupCount: 0, totalWastedBytes: 0, topGroups: [] },
          detectedFocusAreas: [],
        },
      });
    }
    if (url === '/dsh-pet-7340/manager/cleaner/inspect') {
      return reply({
        ok: true,
        bucket: { bucketId: 'b1', label: '用户/系统临时目录 (Temp)' },
        totalMatched: 1,
        totalMatchedBytes: 10240,
        returnedCount: 1,
        offset: 0,
        extBreakdown: [{ ext: '.tmp', count: 1, bytes: 10240 }],
        items: [
          {
            path: 'C:\\Temp\\safe.tmp',
            name: 'safe.tmp',
            sizeBytes: 10240,
            modifiedAt: '2026-11-20T00:00:00.000Z',
            category: 'temp',
            source: 'user-temp',
          },
        ],
      });
    }
    if (url === '/dsh-pet-7340/manager/cleaner/agent/start') {
      return reply({
        ok: true,
        job: {
          jobId: 'job-clean-1',
          status: 'completed',
          startedAtMs: 1700000000000,
          updatedAtMs: 1700000001000,
          finishedAtMs: 1700000001000,
          steps: [
            {
              stepIndex: 1,
              phase: 'cluster',
              title: '热点目录聚类完成',
              thought: '已聚类为 2 个热点目录桶',
              toolCalls: [],
              timestampMs: 1700000000000,
            },
            {
              stepIndex: 2,
              phase: 'investigate',
              title: '第 1 轮重点目录审查',
              thought: '下钻审查 b1 临时目录内容',
              toolCalls: [{ tool: 'inspect_bucket', summary: '下钻审查 b1：命中 1 项', resultCount: 1 }],
              timestampMs: 1700000000500,
            },
            {
              stepIndex: 3,
              phase: 'done',
              title: '分级清理方案已生成',
              thought: '已区分安全缓存与个人文档',
              toolCalls: [],
              timestampMs: 1700000001000,
            },
          ],
          plan: {
            mode: 'staged-agent',
            totalScannedItems: 2,
            summary: '建议仅清理 1 个安全临时目录桶与 1 个安全临时文件',
            estimatedReclaimBytes: 10240,
            droppedHallucinatedCount: 0,
            protectedOverrideCount: 1,
            warnings: [],
            buckets: [
              {
                bucketId: 'b1',
                dirPath: 'C:\\Temp',
                label: '用户/系统临时目录 (Temp)',
                category: 'temp',
                source: 'user-temp',
                risk: 'safe',
                recommended: true,
                ageFilter: 'older-than-24h',
                matchedItemCount: 1,
                matchedBytes: 10240,
                totalItemCount: 1,
                totalBytes: 10240,
                reason: '24 小时前陈旧临时目录可安全移入回收站',
                samplePaths: ['C:\\Temp\\safe.tmp'],
              },
              {
                bucketId: 'b2',
                dirPath: 'C:\\Users\\Me',
                label: '个人文档目录',
                category: 'temp',
                source: 'user-temp',
                risk: 'do-not-delete',
                recommended: false,
                ageFilter: 'all',
                matchedItemCount: 0,
                matchedBytes: 0,
                totalItemCount: 1,
                totalBytes: 10240,
                reason: '系统红线保护目录禁止删除',
                samplePaths: [],
              },
            ],
            items: [
              { path: 'C:\\Temp\\safe.tmp', risk: 'safe', recommended: true, reason: '过期临时缓存', sizeBytes: 10240 },
              {
                path: 'C:\\Users\\Me\\important.docx',
                risk: 'do-not-delete',
                recommended: false,
                reason: '用户重要文档禁止删除',
                sizeBytes: 10240,
              },
            ],
          },
        },
      });
    }
    if (url === '/dsh-pet-7340/manager/cleaner/ai-plan') {
      return reply({
        ok: true,
        plan: {
          summary: '建议仅清理 1 个安全临时文件',
          estimatedReclaimBytes: 10240,
          droppedHallucinatedCount: 0,
          protectedOverrideCount: 1,
          warnings: [],
          items: [
            { path: 'C:\\Temp\\safe.tmp', risk: 'safe', recommended: true, reason: '过期临时缓存', sizeBytes: 10240 },
            {
              path: 'C:\\Users\\Me\\important.docx',
              risk: 'do-not-delete',
              recommended: false,
              reason: '用户重要文档禁止删除',
              sizeBytes: 10240,
            },
          ],
        },
      });
    }
    if (url === '/dsh-pet-7340/manager/cleaner/quarantine') return reply({ ok: true, receipts: [] });
    if (url === '/dsh-pet-7340/manager/cleaner/preview')
      return reply({
        ok: true,
        plan: {
          scanId: 'scan-1',
          planId: 'p1',
          action: 'quarantine',
          candidates: [{ path: 'candidate.tmp', sizeBytes: 10240 }],
          candidateBytes: 10240,
          skippedCount: 1,
          truncatedRemainingCount: 0,
        },
      });
    if (url === '/dsh-pet-7340/manager/cleaner/execute') {
      return reply({
        ok: true,
        result: {
          dryRun: false,
          succeededCount: 1,
          skippedCount: 0,
          failedCount: 0,
          quarantinedBytes: 10240,
          recycledBytes: 0,
          items: [],
          errors: [],
        },
      });
    }
    if (url === '/dsh-pet-7340/manager/files/everything-status') {
      return reply({
        ok: true,
        status: {
          available: false,
          backend: 'native',
          configuredMode: 'auto',
          httpReachable: false,
          cliPath: null,
          message: '使用本地遍历回退',
        },
      });
    }
    if (url === '/dsh-pet-7340/manager/files/large')
      return reply({
        ok: true,
        backend: 'cli',
        partial: true,
        explanation: '仅索引候选，不是容量基线。',
        items: [{ relativePath: 'dir/<large>.bin', sizeBytes: 88888888, modifiedAt: '' }],
      });
    if (url.startsWith('/dsh-pet-7340/manager/files/search')) {
      return reply({
        ok: true,
        mode: 'native',
        items: [
          {
            path: 'D:\\Docs\\<img src=x onerror=alert(1)>.pdf',
            name: '<img src=x onerror=alert(1)>.pdf',
            isDirectory: false,
            sizeBytes: 4096,
            modifiedAt: '',
            extension: '.pdf',
          },
        ],
      });
    }
    if (url === '/dsh-pet-7340/manager/organizer/disclosure')
      return reply({
        ok: true,
        disclosure: {
          disclosureId: 'fixture-preview',
          recipient: 'fixture-model',
          preview: 'candidate.pdf <img onerror=oops>',
          expiresAtMs: Date.now() + 60000,
        },
      });
    if (url === '/dsh-pet-7340/manager/organizer/ai-plan') {
      return reply({
        ok: true,
        plan: {
          rootDir: 'D:\\Desktop',
          summary: '归类 1 份文档',
          conflictCount: 0,
          rejectedOperations: [],
          warnings: [],
          operations: [
            {
              op: 'move',
              from: 'D:\\Desktop\\a.pdf',
              to: 'D:\\Desktop\\工作文档\\a.pdf',
              category: '工作文档',
              reason: 'PDF 报告',
              conflict: 'none',
            },
          ],
        },
      });
    }
    if (url === '/dsh-pet-7340/manager/organizer/execute') {
      return reply({ ok: true, batchId: 'batch-1', result: { dryRun: false } });
    }
    if (url === '/dsh-pet-7340/manager/organizer/undo-logs') {
      return reply({
        ok: true,
        batches: [
          {
            id: 'batch-1',
            createdAt: '2026-11-21',
            rootDir: 'D:\\Desktop',
            summary: '归类 1 份文档',
            status: 'applied',
            actions: [{ op: 'move', from: 'D:\\Desktop\\a.pdf', to: 'D:\\Desktop\\工作文档\\a.pdf' }],
          },
        ],
      });
    }
    if (url === '/dsh-pet-7340/manager/organizer/rollback') {
      return reply({
        ok: true,
        result: overrides?.rollbackResult ?? {
          ok: true,
          batchId: 'batch-1',
          status: 'rolled-back',
          dryRun: false,
          restoredCount: 1,
          skippedCount: 0,
          failedCount: 0,
          items: [],
          message: '批次已完整回滚',
        },
      });
    }
    if (url === '/dsh-pet-7340/manager/startup') {
      return reply({
        ok: true,
        items: [
          {
            id: 'registry-hkcu:abc',
            name: 'DemoApp',
            revision: 'a'.repeat(64),
            command: 'C:\\demo.exe',
            source: 'registry-hkcu',
            location: 'HKCU\\...\\Run',
            enabled: true,
            requiresAdmin: false,
          },
        ],
      });
    }
    if (url === '/dsh-pet-7340/manager/startup/toggle') {
      return reply({ ok: true, message: '已禁用启动项 DemoApp' });
    }
    if (url === '/dsh-pet-7340/manager/context-menu') {
      return reply({
        ok: true,
        items: [
          {
            id: 'ctxmenu:protected-open',
            label: '打开',
            keyName: 'open',
            category: 'file',
            handlerKind: 'shell',
            hive: 'HKCR',
            registryPath: 'HKCR\\*\\shell\\open',
            command: '',
            enabled: true,
            protected: true,
            requiresAdmin: true,
          },
          {
            id: 'ctxmenu:vscode',
            revision: 'b'.repeat(64),
            label: '通过 <Code> 打开',
            keyName: 'VSCode',
            category: 'file',
            handlerKind: 'shell',
            hive: 'HKCU',
            registryPath: 'HKCU\\Software\\Classes\\*\\shell\\VSCode',
            command: 'code.exe "%1"',
            enabled: true,
            protected: false,
            requiresAdmin: false,
          },
        ],
      });
    }
    if (url === '/dsh-pet-7340/manager/context-menu/toggle') {
      return reply(overrides?.contextMenuToggleResponse ?? { ok: true, message: '已禁用右键项' });
    }
    if (url.startsWith('/dsh-pet-7340/manager/processes')) {
      return reply({
        ok: true,
        items: [
          { pid: 4, name: 'System', memoryMb: 1, cpuSeconds: 500, exePath: '', windowTitle: '', protected: true },
          {
            pid: 4321,
            name: 'notepad',
            memoryMb: 20,
            cpuSeconds: 1.5,
            exePath: 'C:\\notepad.exe',
            windowTitle: '笔记',
            protected: false,
          },
        ],
      });
    }
    if (url === '/dsh-pet-7340/manager/processes/terminate') {
      return reply({ ok: true, message: '已终止 notepad' });
    }
    if (url === '/dsh-pet-7340/manager/quick-action') {
      return reply({ ok: true, message: '已锁屏' });
    }
    if (url === '/dsh-pet-7340/manager/focus' && method === 'GET') {
      return reply({ ok: true, config: { enabled: false, intervalMinutes: 45, breakMinutes: 5, message: '休息一下' } });
    }
    if (url === '/dsh-pet-7340/manager/focus' && method === 'PUT') {
      return reply({ ok: true, config: parsedBody });
    }
    return reply({ ok: true, services: [], profiles: {}, savedKeys: [] });
  };

  const loc = { hash: '#token=test-cap', pathname: '/standalone-ai/', search: overrides?.search ?? '' };
  runInNewContext(settingsScript, {
    URLSearchParams,
    setTimeout,
    clearTimeout,
    console,
    window: {
      addEventListener() {},
      removeEventListener() {},
      innerHeight: 800,
      ...(overrides?.managerWindow ? { managerWindow: overrides.managerWindow } : {}),
    },
    document: {
      getElementById,
      createElement: (tag: string) => createNode(tag),
      createElementNS: (_ns: string, tag: string) => createNode(tag),
      createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
      querySelectorAll: (selector: string) => (selector === '.navCell' || selector === '[data-tab]' ? navCells : []),
      addEventListener() {},
      removeEventListener() {},
      body,
    },
    location: loc,
    history: {
      replaceState(_state: unknown, _title: string, nextUrl?: string) {
        // 模拟真实浏览器：history.replaceState(..., location.pathname) 会清空 location.search 与 location.hash
        if (typeof nextUrl === 'string' && !nextUrl.includes('?')) loc.search = '';
        if (typeof nextUrl === 'string' && !nextUrl.includes('#')) loc.hash = '';
      },
    },
    fetch: fetchMock,
  });

  await settle();

  const walk = (root: FakeNode, out: FakeNode[] = []): FakeNode[] => {
    out.push(root);
    for (const kid of root.children) if (kid && kid.nodeType === 1) walk(kid, out);
    return out;
  };

  const click = async (node: FakeNode) => {
    for (const fn of node.listeners.click ?? []) void fn();
    await settle();
  };

  const lastDialogButtons = () => {
    const masks = body.children.filter((kid) => kid.className === 'dialogMask' && kid.isConnected);
    const panel = masks[masks.length - 1]?.children[0];
    return panel ? panel.children[2].children : [];
  };

  return {
    tabManager,
    panelChat,
    panelManager,
    pageTitle,
    managerRoot,
    requests,
    byId: (id: string) => nodesById.get(id),
    walkRoot: () => walk(managerRoot),
    click,
    lastDialogButtons,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('电脑管家 HTML 外壳、CSP 与脚本语法校验', () => {
  test('HTML 包含 tab-manager 与 panel-manager 且零内联样式/脚本/危险 API', () => {
    assert.match(
      settingsPage,
      /id="tab-manager"[^>]*data-tab="manager"[^>]*data-title="电脑管家"[^>]*aria-controls="panel-manager"/,
    );
    assert.match(
      settingsPage,
      /<section class="panel" id="panel-manager" role="tabpanel" aria-labelledby="tab-manager" hidden>/,
    );
    assert.doesNotMatch(settingsPage, /\sstyle=/i, 'CSP style-src self 严禁内联 style 属性');
    assert.doesNotMatch(settingsPage, /<script(?![^>]*\bsrc=)/i, 'CSP script-src self 严禁内联 script');
    assert.doesNotMatch(settingsScript, /localStorage|sessionStorage|document\.cookie|innerHTML/);
    assert.match(settingsStyle, /\.mgrSubNav/);
    assert.match(settingsStyle, /\.mgrProtectedRow/);
    assert.doesNotThrow(() => new Function(settingsScript), '整页脚本语法必须合法');
  });
});

describe('电脑管家面板交互：懒加载、监控独立开关、AI 清理预览与右键受保护项', () => {
  test('首次打开 tab-chat 不发任何 /manager/* 请求；切到 tab-manager 后懒加载并支持保存独立开关', async () => {
    const page = await mountSettingsSandbox();
    assert.equal(
      page.requests.some((req) => req.url.includes('/manager/')),
      false,
      '默认打开对话页时不得提前发 /manager/* 请求',
    );

    await page.click(page.tabManager);
    assert.equal(page.panelChat.hidden, true);
    assert.equal(page.panelManager.hidden, false);
    assert.equal(page.pageTitle.textContent, '电脑管家');
    assert.ok(page.requests.some((req) => req.url === '/dsh-pet-7340/manager/space'));
    assert.ok(!page.requests.some((req) => /manager\/(health|startup|context-menu)/.test(req.url)));
    await page.click(page.byId('mgr-subtab-monitor')!);
    assert.ok(page.requests.some((req) => req.url === '/dsh-pet-7340/manager/config' && req.method === 'GET'));
    assert.ok(page.requests.some((req) => req.url === '/dsh-pet-7340/manager/health'));
    assert.equal(page.byId('mgr-health-score')?.textContent, '88');
    // 温度不可用时展示优雅降级原因
    assert.ok(
      page.walkRoot().some((node) => node.textContent.includes('未检测到 WMI 温度传感器')),
      '温度不可用应展示友好提示原因',
    );

    // 切换独立的温度检测开关并提交 PUT /manager/config
    const tempSwitch = page.byId('mgr-sw-temp')!;
    assert.equal(tempSwitch.checked, false);
    tempSwitch.checked = true;
    for (const fn of tempSwitch.listeners.change ?? []) await fn();
    await page.click(page.byId('mgr-monitor-save')!);

    const putReq = page.requests.find((req) => req.url === '/dsh-pet-7340/manager/config' && req.method === 'PUT');
    assert.ok(putReq, '点击保存监控开关应发出 PUT /manager/config');
    assert.equal((putReq.body as { monitor: { temperatureEnabled: boolean } }).monitor.temperatureEnabled, true);
  });

  test('AI 垃圾清理：扫描热点聚类、分步审查不回传全量 report、禁止勾选 do-not-delete、按目录桶+路径二次确认执行', async () => {
    const page = await mountSettingsSandbox();
    await page.click(page.tabManager);
    await page.click(page.byId('mgr-subtab-cleaner')!);

    assert.equal(page.byId('mgr-ai-key-state')?.textContent, '已保存 · 不回显');
    assert.equal(page.byId('mgr-ai-apikey')?.value, '');

    await page.click(page.byId('mgr-cleaner-scan')!);
    assert.ok(page.byId('mgr-cleaner-hotspot-table'), '扫描后应优先展示热点目录聚类表');

    await page.click(page.byId('mgr-cleaner-ai-plan')!);
    assert.equal(
      page.requests.some((r) => r.url.endsWith('/cleaner/agent/start')),
      false,
    );
    await page.click(page.lastDialogButtons()[1]);

    const agentStartReq = page.requests.find((req) => req.url === '/dsh-pet-7340/manager/cleaner/agent/start');
    assert.ok(agentStartReq, '应启动异步分步 AI 清理审查任务');
    assert.equal((agentStartReq.body as { consentToModel: boolean }).consentToModel, true);
    assert.equal(
      'report' in ((agentStartReq.body as Record<string, unknown>) ?? {}),
      false,
      '绝不可把全量扫描 report 塞进 POST 请求体（防止请求正文过大）',
    );

    assert.ok(page.byId('mgr-cleaner-agent-steps'), '应渲染 DeepSeek 分步审查轨迹卡片');
    assert.ok(page.byId('mgr-cleaner-bucket-table'), 'AI 分析后应渲染目录桶分级清理表格');
    assert.ok(page.byId('mgr-cleaner-plan-table'), 'AI 分析后应渲染重点单文件分级表格');
    const allNodes = page.walkRoot();
    assert.ok(allNodes.some((node) => node.textContent.includes('安全清理 (safe)')));
    assert.ok(allNodes.some((node) => node.textContent.includes('禁止删除 (do-not-delete)')));
    assert.ok(allNodes.some((node) => node.textContent.includes('仅清 24 小时前')));

    const disabledCheckboxes = allNodes.filter(
      (node) => node.tag === 'input' && node.attrs.type === 'checkbox' && node.disabled,
    );
    assert.equal(disabledCheckboxes.length, 2, 'do-not-delete 目录桶与单文件条目的勾选框均必须被禁用');

    await page.click(page.byId('mgr-cleaner-execute')!);
    assert.ok(page.walkRoot().some((node) => node.textContent.includes('candidate.tmp')));
    await page.click(page.byId('mgr-cleaner-confirm')!);
    await page.click(page.lastDialogButtons()[0]);
    assert.equal(
      page.requests.some((r) => r.url.endsWith('/cleaner/execute')),
      false,
    );
    await page.click(page.byId('mgr-cleaner-confirm')!);
    await page.click(page.lastDialogButtons()[1]);
    const req = page.requests.find((r) => r.url.endsWith('/cleaner/execute'));
    assert.deepEqual(req?.body, { scanId: 'scan-1', planId: 'p1', confirmed: true, action: 'quarantine' });
    assert.ok(page.walkRoot().some((node) => node.textContent.includes('隔离不腾出容量')));
  });

  test('登录启动项预览：取消不写，确认提交显示项及其版本', async () => {
    const page = await mountSettingsSandbox();
    await page.click(page.tabManager);
    await page.click(page.byId('mgr-subtab-startup')!);
    const btn = page.walkRoot().find((node) => node.attrs['data-startup-id'] === 'registry-hkcu:abc')!;
    assert.ok(btn);
    await page.click(btn);
    assert.equal(
      page.requests.some((req) => req.url.endsWith('/startup/toggle')),
      false,
    );
    await page.click(page.lastDialogButtons()[0]);
    assert.equal(
      page.requests.some((req) => req.url.endsWith('/startup/toggle')),
      false,
    );
    await page.click(btn);
    await page.click(page.lastDialogButtons()[1]);
    const submit = page.requests.find((req) => req.url.endsWith('/startup/toggle'));
    assert.deepEqual(submit?.body, {
      id: 'registry-hkcu:abc',
      enabled: false,
      confirmed: true,
      revision: 'a'.repeat(64),
    });
  });

  test('右键菜单管理：系统核心受保护项按钮禁用不发请求，遇 requiresAdmin 显示管理员提示', async () => {
    const page = await mountSettingsSandbox({
      contextMenuToggleResponse: { ok: false, requiresAdmin: true, message: '修改 HKCR 注册表被拒绝' },
    });
    await page.click(page.tabManager);
    await page.click(page.byId('mgr-subtab-startup')!);

    const nodes = page.walkRoot();
    const protectedBtn = nodes.find((node) => node.attrs['data-ctx-id'] === 'ctxmenu:protected-open');
    const normalBtn = nodes.find((node) => node.attrs['data-ctx-id'] === 'ctxmenu:vscode');
    assert.ok(protectedBtn, '应渲染受保护右键项按钮');
    assert.equal(protectedBtn.disabled, true, '受保护右键项必须禁止切换');
    assert.equal(protectedBtn.textContent, '系统保护');

    // 即使强行触发 click 监听也绝不发 toggle 请求
    await page.click(protectedBtn);
    assert.equal(
      page.requests.some((req) => req.url === '/dsh-pet-7340/manager/context-menu/toggle'),
      false,
    );

    // 普通项触发 toggle，遇到 requiresAdmin 给出管理员提示
    assert.ok(normalBtn);
    assert.equal(normalBtn.disabled, false);
    await page.click(normalBtn);
    assert.equal(
      page.requests.some((req) => req.url.endsWith('/context-menu/toggle')),
      false,
    );
    await page.click(page.lastDialogButtons()[0]);
    assert.equal(
      page.requests.some((req) => req.url.endsWith('/context-menu/toggle')),
      false,
    );
    await page.click(normalBtn);
    await page.click(page.lastDialogButtons()[1]);
    const toggleReq = page.requests.find((req) => req.url === '/dsh-pet-7340/manager/context-menu/toggle');
    assert.deepEqual(toggleReq?.body, {
      id: 'ctxmenu:vscode',
      enabled: false,
      confirmed: true,
      revision: 'b'.repeat(64),
    });
    assert.match(page.byId('mgr-ctx-status')?.textContent ?? '', /需要管理员权限/);
  });

  test('文件检索 XSS 文本安全渲染、Dry-Run 预览与进程/快捷控制', async () => {
    const page = await mountSettingsSandbox();
    await page.click(page.tabManager);
    await page.click(page.byId('mgr-subtab-organizer')!);

    const queryInput = page.byId('mgr-file-query')!;
    queryInput.value = 'alert';
    for (const fn of queryInput.listeners.input ?? []) await fn();
    const searchDir = page.byId('mgr-file-dir')!;
    searchDir.value = 'D:\\Docs';
    for (const fn of searchDir.listeners.input ?? []) await fn();
    await page.click(page.byId('mgr-file-search-btn')!);
    assert.ok(
      page.walkRoot().some((node) => node.textContent === '<img src=x onerror=alert(1)>.pdf'),
      '恶意文件名必须原样进入 textContent，不解析为 HTML',
    );

    assert.equal(
      page.requests.some((r) => r.url.endsWith('/files/large')),
      false,
      '进入子页与搜索不触发大文件发现',
    );
    await page.click(page.byId('mgr-large-files-btn')!);
    assert.deepEqual(page.requests.find((r) => r.url.endsWith('/files/large'))?.body, { rootDir: searchDir.value });
    assert.ok(page.walkRoot().some((node) => node.textContent.includes('dir/<large>.bin')));
    assert.match(page.byId('mgr-search-status')?.textContent ?? '', /仅索引候选/);
    // 生成 Dry-Run 方案并预览
    const orgRoot = page.byId('mgr-org-root')!;
    orgRoot.value = 'D:\\Desktop';
    for (const fn of orgRoot.listeners.input ?? []) await fn();
    await page.click(page.byId('mgr-org-plan-btn')!);
    assert.equal(page.byId('mgr-org-disclosure-preview')?.textContent, 'candidate.pdf <img onerror=oops>');
    assert.ok(page.walkRoot().some((node) => node.textContent.includes('接收方：fixture-model')));
    assert.deepEqual(page.requests.find((r) => r.url.endsWith('/organizer/disclosure'))?.body, {
      rootDir: orgRoot.value,
      inspectDocs: false,
    });
    await page.click(page.byId('mgr-org-disclosure-cancel')!);
    assert.equal(
      page.requests.some((r) => r.url.endsWith('/organizer/ai-plan')),
      false,
    );
    await page.click(page.byId('mgr-org-plan-btn')!);
    await page.click(page.byId('mgr-org-disclosure-send')!);
    assert.deepEqual(page.requests.find((r) => r.url.endsWith('/organizer/ai-plan'))?.body, {
      disclosureId: 'fixture-preview',
      consentToModel: true,
    });
    assert.ok(page.byId('mgr-org-preview-list'), '应展示 Dry-Run 整理方案预览列表');

    // 切到进程与快捷工具，验证快捷锁屏与专注提醒提交
    await page.click(page.byId('mgr-subtab-processes')!);
    await page.click(page.byId('mgr-qa-lock')!);
    const qaReq = page.requests.find((req) => req.url === '/dsh-pet-7340/manager/quick-action');
    assert.deepEqual(qaReq?.body, { action: 'lock-screen' });

    await page.click(page.byId('mgr-focus-save')!);
    const focusReq = page.requests.find((req) => req.url === '/dsh-pet-7340/manager/focus' && req.method === 'PUT');
    assert.ok(focusReq, '保存专注提醒应发送 PUT /manager/focus');
  });

  test('超过 50 项时，扫描完成不静默勾选可见或隐藏条目', async () => {
    const sixtyItems = Array.from({ length: 60 }, (_, idx) => ({
      path: `C:\\Temp\\item-${idx}.tmp`,
      category: 'temp',
      sizeBytes: 1024,
      modifiedAt: '2026-11-20',
      source: 'user-temp',
    }));
    const page = await mountSettingsSandbox({ cleanerScanItems: sixtyItems });
    await page.click(page.tabManager);
    await page.click(page.byId('mgr-subtab-cleaner')!);
    await page.click(page.byId('mgr-cleaner-scan')!);

    const execBtn = page.byId('mgr-cleaner-execute')!;
    assert.equal(execBtn.disabled, true, '默认不勾选任何项，包括隐藏条目');
    assert.equal(
      page.requests.some((r) => r.url.endsWith('/cleaner/preview')),
      false,
    );
  });

  test('整理批次部分回滚或失败时按 RollbackBatchResult 展示 restored/skipped/failed 并标红提示', async () => {
    const page = await mountSettingsSandbox({
      rollbackResult: {
        ok: false,
        batchId: 'batch-1',
        status: 'partial-rollback',
        dryRun: false,
        restoredCount: 1,
        skippedCount: 2,
        failedCount: 1,
        items: [],
        message: '部分条目存在目标冲突未能回滚',
      },
    });
    await page.click(page.tabManager);
    await page.click(page.byId('mgr-subtab-organizer')!);

    const rollbackBtn = page.walkRoot().find((node) => node.tag === 'button' && node.textContent === '一键撤销回滚');
    assert.ok(rollbackBtn, '应渲染一键撤销回滚按钮');
    await page.click(rollbackBtn);
    await page.click(page.lastDialogButtons()[1]);

    const status = page.byId('mgr-undo-status')!;
    assert.equal(status.dataset.error, 'true', '部分回滚/失败态必须标为 error，不得误报成功');
    assert.match(status.textContent, /部分条目存在目标冲突未能回滚/);
    assert.match(status.textContent, /已还原 1 项，跳过 2 项，失败 1 项/);
  });

  test('原生桌面窗口模式：?tab=manager 默认直达电脑管家并挂载无边框标题栏按钮', async () => {
    const calls: string[] = [];
    let stateCb: ((s: { pinned: boolean; maximized: boolean }) => void) | undefined;
    const page = await mountSettingsSandbox({
      search: '?tab=manager',
      managerWindow: {
        isDesktopWindow: true,
        togglePin: () => calls.push('pin'),
        minimize: () => calls.push('min'),
        toggleMaximize: () => calls.push('max'),
        close: () => calls.push('close'),
        onStateChange: (cb: (s: { pinned: boolean; maximized: boolean }) => void) => {
          stateCb = cb;
        },
        onNavigateTab: () => {},
      },
    });
    assert.equal(page.panelManager.hidden, false, '?tab=manager 打开后应直接停在电脑管家面板');
    assert.equal(page.panelChat.hidden, true);
    assert.equal(page.byId('win-bar')?.hidden, false, '原生桌面窗应显示自定义无边框标题栏');
    assert.ok(page.byId('mgr-space-baseline'), '原生管家默认打开空间账本而非体检');

    await page.click(page.byId('win-pin')!);
    await page.click(page.byId('win-min')!);
    await page.click(page.byId('win-max')!);
    await page.click(page.byId('win-close')!);
    assert.deepEqual(calls, ['pin', 'min', 'max', 'close']);

    stateCb?.({ pinned: true, maximized: true });
    assert.equal(page.byId('win-pin')?.textContent, '已置顶');
    assert.equal(page.byId('win-pin')?.getAttribute('aria-pressed'), 'true');
  });
});
