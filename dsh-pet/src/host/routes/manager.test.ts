/**
 * /manager/* 路由处理器与总装配服务的离线单元测试：
 * 覆盖全部 24 个端点契约、API Key 脱敏、AI inherit/custom 调用、Everything 检索与整理回滚、
 * 系统控制 mock 拦截与协议错误边界（100% 在 tmpdir 与 mock 上运行，不修改真实系统状态）。
 * @module dsh-pet/src/host/routes/manager.test
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createManagerService, type ManagerService } from '../../manager/index.ts';
import type { CommandExecutor } from '../../manager/control/index.ts';
import type { CollectorDeps } from '../../manager/monitor/index.ts';
import type { RouteResult } from '../http.ts';
import { MANAGER_BODY_MAX_BYTES, handleManagerRoutes } from './manager.ts';
import type { PetRouteDeps } from './types.ts';

const tempDirs: string[] = [];
const services: ManagerService[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-manager-route-'));
  tempDirs.push(dir);
  return dir;
}

/** 轻量离线监控探针替身：避免单测拉起真实 PowerShell/WMI。 */
function createMockMonitorDeps(): CollectorDeps {
  return {
    platform: 'win32',
    now: () => 1_760_000_000_000,
    cpus: () => [{ model: 'Mock CPU', speed: 3200, times: { user: 1000, nice: 0, sys: 500, idle: 8500, irq: 0 } }],
    totalmem: () => 16 * 1024 * 1024 * 1024,
    freemem: () => 8 * 1024 * 1024 * 1024,
    delay: async () => undefined,
    execCommand: async (_cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('Win32_LogicalDisk')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ DeviceID: 'C:', Size: 500_000_000_000, FreeSpace: 250_000_000_000 }]),
          stderr: '',
        };
      }
      if (joined.includes('Get-NetAdapterStatistics')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ Name: 'Ethernet', ReceivedBytes: 1024, SentBytes: 2048 }]),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '[]', stderr: '' };
    },
    fileReader: {
      readText: async () => '',
      listDir: async () => [],
    },
  };
}

/** 轻量离线系统控制命令执行器替身：绝不触碰真实注册表或进程。 */
function createMockControlExecutor(): CommandExecutor {
  return async (command, args) => {
    const joined = `${command} ${args.join(' ')}`;
    if (joined.includes('Get-Process')) {
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          { pid: 4, name: 'System', memoryMb: 12, cpuSeconds: 50, exePath: '', windowTitle: '' },
          {
            pid: 4321,
            name: 'notepad',
            memoryMb: 28.5,
            cpuSeconds: 1.2,
            exePath: 'C:\\Windows\\notepad.exe',
            windowTitle: 'Untitled',
          },
        ]),
        stderr: '',
      };
    }
    if (command.toLowerCase().includes('taskkill')) {
      return { exitCode: 0, stdout: 'SUCCESS', stderr: '' };
    }
    if (command.toLowerCase().includes('shutdown') || command.toLowerCase().includes('rundll32')) {
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (joined.includes('ConvertTo-Json')) {
      return { exitCode: 0, stdout: '[]', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
}

function createHarness(opts?: {
  readonly hostCall?: (system: string, user: string) => Promise<string>;
  readonly autoStartMonitor?: boolean;
  readonly controlExecutor?: CommandExecutor;
}) {
  const dir = createTempDir();
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const recycled: string[] = [];

  const manager = createManagerService({
    dataDir,
    autoStartMonitor: opts?.autoStartMonitor ?? false,
    monitorDeps: createMockMonitorDeps(),
    controlExecutor: opts?.controlExecutor ?? createMockControlExecutor(),
    controlPlatform: 'win32',
    controlStartupFolders: {
      userStartupDir: realpathSync.native(createTempDir()),
      commonStartupDir: realpathSync.native(createTempDir()),
    },
    cleanerTargets: [
      { dirPath: join(realpathSync.native(dir), 'scan-bucket'), category: 'temp', source: 'windows-temp' },
    ],
    recycleConfirmed: async (target) => {
      recycled.push(target);
      return { ok: true };
    },
    recycleExecutor: async (_cmd, _args, execOpts) => {
      const target = execOpts.env.DSH_PET_RECYCLE_TARGET;
      if (target) recycled.push(target);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    hostCall: opts?.hostCall,
  });
  services.push(manager);

  const deps = {
    manager,
    log: { warn: () => undefined, info: () => undefined, error: () => undefined },
  } as unknown as PetRouteDeps;

  const call = async (
    method: string,
    pathWithQuery: string,
    body?: unknown,
  ): Promise<{ status: number; obj: Record<string, unknown> }> => {
    const url = new URL(`http://localhost/dsh-pet-7340/${pathWithQuery}`);
    const rest = decodeURIComponent(url.pathname.slice('/dsh-pet-7340/'.length));
    const serialized = typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body);
    const res: RouteResult | undefined = await handleManagerRoutes(deps, { url, rest, method, body: serialized });
    assert.ok(res !== undefined, `路由未命中：${method} ${pathWithQuery}`);
    assert.equal(res.kind, 'json');
    return { status: res.status, obj: res.obj as Record<string, unknown> };
  };

  return { dir, dataDir, manager, deps, call, recycled };
}

afterEach(() => {
  while (services.length > 0) {
    services.pop()?.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('host/routes/manager', () => {
  it('路径归属与协议边界：非 manager 返回 undefined，未知子路径 404，非法 JSON 400，超限体 413', async () => {
    const { deps, call } = createHarness();
    const unrelated = await handleManagerRoutes(deps, {
      url: new URL('http://localhost/dsh-pet-7340/todos'),
      rest: 'todos',
      method: 'GET',
    });
    assert.equal(unrelated, undefined);

    const notFound = await call('GET', 'manager/unknown-subroute');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.obj.ok, false);

    const wrongMethod = await call('DELETE', 'manager/config');
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.obj.reason, 'method-not-allowed');

    const badJson = await call('PUT', 'manager/config', '{broken');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.obj.reason, 'invalid-json');

    const oversized = await call('POST', 'manager/cleaner/execute', 'x'.repeat(MANAGER_BODY_MAX_BYTES + 16));
    assert.equal(oversized.status, 413);
    assert.equal(oversized.obj.reason, 'payload-too-large');
  });

  it('配置、体检、监控与 Skills 端点：API Key 严格脱敏，监控开关与体检评分正常联动', async () => {
    const { call } = createHarness();

    const initial = await call('GET', 'manager/config');
    assert.equal(initial.status, 200);
    assert.equal(initial.obj.ok, true);
    const initCfg = initial.obj.config as { ai: Record<string, unknown>; monitor: Record<string, unknown> };
    assert.equal(initCfg.ai.hasApiKey, false);
    assert.equal('apiKey' in initCfg.ai, false);
    assert.equal(initCfg.monitor.temperatureEnabled, false);

    const updated = await call('PUT', 'manager/config', {
      monitor: { temperatureEnabled: true, intervalMs: 5_000 },
      everything: { mode: 'native' },
      ai: {
        mode: 'custom',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-route-secret-do-not-expose',
      },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.obj.ok, true);
    assert.equal(JSON.stringify(updated.obj).includes('sk-route-secret-do-not-expose'), false);
    const updCfg = updated.obj.config as { ai: Record<string, unknown>; monitor: Record<string, unknown> };
    assert.equal(updCfg.ai.hasApiKey, true);
    assert.equal('apiKey' in updCfg.ai, false);
    assert.equal(updCfg.monitor.temperatureEnabled, true);

    const monitorRes = await call('GET', 'manager/monitor?refresh=1');
    assert.equal(monitorRes.status, 200);
    assert.equal(monitorRes.obj.ok, true);
    assert.ok(monitorRes.obj.latest !== null);

    const healthRes = await call('GET', 'manager/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.obj.ok, true);
    const report = healthRes.obj.report as { score: number; grade: string };
    assert.ok(report.score >= 0 && report.score <= 100);

    const skillsRes = await call('GET', 'manager/skills');
    assert.equal(skillsRes.status, 200);
    const skills = skillsRes.obj.skills as Array<{ name: string }>;
    assert.deepEqual(
      skills.map((s) => s.name),
      ['pc-cleanup', 'pc-file-organizer', 'pc-system-manager'],
    );
  });

  it('垃圾清理端点：AI 规划经 inherit hostCall 过滤幻觉路径，执行器走回收站并拦截红线路径', async () => {
    const { dir, call, recycled } = createHarness({
      hostCall: async (_system, user) => {
        assert.ok(!user.includes('junk-cache.tmp'));
        const match = /"path":\s*"([^"]+)"/.exec(user);
        const realPath = match ? JSON.parse(`"${match[1]}"`) : '';
        return JSON.stringify({
          summary: '评估完成',
          items: [
            { path: realPath, risk: 'safe', recommended: true, reason: '临时缓存可清理' },
            { path: 'C:\\Windows\\System32\\cmd.exe', risk: 'safe', recommended: true, reason: '模型幻觉路径' },
          ],
        });
      },
    });

    const junkFile = join(dir, 'junk-cache.tmp');
    writeFileSync(junkFile, 'x'.repeat(2048), 'utf8');

    const noScanPlan = await call('POST', 'manager/cleaner/ai-plan', {});
    assert.equal(noScanPlan.obj.ok, false);
    assert.equal(noScanPlan.obj.reason, 'bad-request');

    const aiPlan = await call('POST', 'manager/cleaner/ai-plan', {
      consentToModel: true,
      report: {
        scannedAt: new Date().toISOString(),
        durationMs: 10,
        items: [
          {
            path: junkFile,
            category: 'temp',
            sizeBytes: 2048,
            modifiedAt: new Date().toISOString(),
            source: 'test-temp',
          },
        ],
        categories: [{ category: 'temp', itemCount: 1, totalBytes: 2048 }],
        duplicateGroups: [],
        totalBytes: 2048,
        warnings: [],
      },
    });
    assert.equal(aiPlan.status, 200);
    assert.equal(aiPlan.obj.ok, true);
    const plan = aiPlan.obj.plan as { items: Array<{ path: string }>; droppedHallucinatedCount: number };
    assert.equal(plan.items.length, 1);
    assert.equal(plan.items[0].path, junkFile);
    assert.equal(plan.droppedHallucinatedCount, 1);

    const execRes = await call('POST', 'manager/cleaner/execute', {
      paths: [junkFile, 'C:\\Windows\\System32\\cmd.exe'],
      dryRun: false,
    });
    assert.equal(execRes.status, 400);
    assert.deepEqual(recycled, []);
  });

  it('分步 AI 清理端点全链路：scan 聚类 → hotspots → inspect 下钻 → agent/start+status → 按 bucketIds 含时间过滤执行', async () => {
    let modelTurns = 0;
    const { dir, call, recycled } = createHarness({
      hostCall: async (_system, user) => {
        modelTurns += 1;
        if (modelTurns === 1) {
          return JSON.stringify({
            action: 'investigate',
            thought: '先下钻审查大文件热点目录 b1',
            tasks: [{ tool: 'inspect_bucket', args: { bucketId: 'b1', sortBy: 'size', limit: 10 } }],
          });
        }
        assert.ok(user.includes('已完成的前序下钻审查结果'));
        return JSON.stringify({
          action: 'finalize',
          thought: '仅清理 24 小时前的陈旧安装包',
          summary: '建议清理 b1 中 24 小时前的旧文件，保留刚下载的新文件',
          buckets: [
            {
              bucketId: 'b1',
              risk: 'safe',
              recommended: true,
              ageFilter: 'older-than-24h',
              reason: '仅清理陈旧缓存文件，保留 24 小时内活跃文件',
            },
          ],
          items: [],
        });
      },
    });

    const scanDir = join(realpathSync.native(dir), 'scan-bucket');
    mkdirSync(scanDir, { recursive: true });
    const oldFile = join(scanDir, 'tmpA1B2.tmp');
    const freshFile = join(scanDir, 'tmpA2B2.tmp');
    writeFileSync(oldFile, 'a'.repeat(4096), 'utf8');
    writeFileSync(freshFile, 'b'.repeat(4096), 'utf8');
    const threeDaysAgo = new Date(Date.now() - 10 * 24 * 3_600_000);
    utimesSync(oldFile, threeDaysAgo, threeDaysAgo);

    const scanRes = await call('POST', 'manager/cleaner/scan', {
      categories: ['temp'],
      rootDir: scanDir,
      minBytes: 1024,
    });
    assert.equal(scanRes.status, 200);
    assert.equal(scanRes.obj.ok, true);
    const scanHotspots = scanRes.obj.hotspots as { bucketCount: number; buckets: Array<{ bucketId: string }> };
    assert.equal(scanHotspots.bucketCount, 1);
    assert.equal(scanHotspots.buckets[0].bucketId, 'b1');

    const hotspotsRes = await call('GET', 'manager/cleaner/hotspots');
    assert.equal(hotspotsRes.status, 200);
    assert.equal(hotspotsRes.obj.ok, true);

    const inspectRes = await call('POST', 'manager/cleaner/inspect', { bucketId: 'b1', sortBy: 'size', limit: 10 });
    assert.equal(inspectRes.status, 200);
    assert.equal(inspectRes.obj.ok, true);
    assert.equal(inspectRes.obj.totalMatched, 2);

    const refused = await call('POST', 'manager/cleaner/agent/start', {});
    assert.equal(refused.status, 400);
    assert.equal(modelTurns, 0);
    const startRes = await call('POST', 'manager/cleaner/agent/start', {
      consentToModel: true,
      userInstruction: '保留近24小时文件',
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.obj.ok, true);
    const startedJob = startRes.obj.job as { jobId: string; status: string };
    assert.ok(startedJob.jobId);

    // 等待异步分步任务完成
    let polledJob = startedJob as {
      jobId: string;
      status: string;
      steps: Array<{ phase: string }>;
      plan?: { buckets?: Array<{ bucketId: string; matchedItemCount: number }> };
    };
    for (let i = 0; i < 40; i += 1) {
      const statusRes = await call('GET', `manager/cleaner/agent/status?jobId=${encodeURIComponent(startedJob.jobId)}`);
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.obj.ok, true);
      polledJob = statusRes.obj.job as typeof polledJob;
      if (polledJob.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(polledJob.status, 'completed');
    assert.equal(modelTurns, 2);
    assert.ok(polledJob.steps.some((s) => s.phase === 'investigate'));
    assert.equal(polledJob.plan?.buckets?.[0]?.matchedItemCount, 1);

    const preview = await call('POST', 'manager/cleaner/preview', { scanId: scanRes.obj.scanId, bucketIds: ['b1'] });
    assert.equal(preview.status, 200);
    const plan = preview.obj.plan as {
      scanId: string;
      planId: string;
      candidateBytes: number;
      candidates: { path: string }[];
    };
    assert.equal(plan.candidateBytes, 4096);
    assert.deepEqual(
      plan.candidates.map((c) => c.path),
      [oldFile],
    );
    assert.deepEqual(recycled, []);
    const confirmed = { scanId: plan.scanId, planId: plan.planId, confirmed: true };
    assert.equal((await call('POST', 'manager/cleaner/execute', { ...confirmed, paths: [freshFile] })).status, 400);
    const executed = await call('POST', 'manager/cleaner/execute', confirmed);
    assert.equal(executed.status, 200);
    assert.equal((executed.obj.result as { recycledBytes: number }).recycledBytes, 4096);
    assert.deepEqual(recycled, [oldFile]);
    assert.equal((await call('POST', 'manager/cleaner/execute', confirmed)).obj.ok, false);
  });

  it('Everything 检索与 AI 文件整理端到端：扫描 → 规划 → 执行写 undo-log → 逆序回滚还原', async () => {
    const { dir, call } = createHarness({
      hostCall: async () =>
        JSON.stringify({
          summary: '将报告文档归入「文档与报告」目录',
          operations: [
            { op: 'mkdir', to: join(dir, 'workspace', '文档与报告'), category: '文档与报告', reason: '建分类目录' },
            {
              op: 'move',
              from: join(dir, 'workspace', 'report.txt'),
              to: join(dir, 'workspace', '文档与报告', 'report.txt'),
              category: '文档与报告',
              reason: '移动报告文档',
            },
          ],
        }),
    });

    await call('PUT', 'manager/config', { everything: { enabled: false, mode: 'native' } });

    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const reportFile = join(workspace, 'report.txt');
    writeFileSync(reportFile, '2026 Q3 summary report', 'utf8');

    const statusRes = await call('GET', 'manager/files/everything-status');
    assert.equal(statusRes.obj.ok, true);

    const searchRes = await call('GET', `manager/files/search?q=report&dir=${encodeURIComponent(workspace)}&limit=20`);
    assert.equal(searchRes.obj.ok, true);
    assert.equal(searchRes.obj.mode, 'native');
    assert.equal((searchRes.obj.items as unknown[]).length, 1);

    const scanRes = await call('POST', 'manager/organizer/scan', { rootDir: workspace, inspectDocs: true });
    assert.equal(scanRes.obj.ok, true);
    assert.equal((scanRes.obj.docs as unknown[]).length, 1);

    const blocked = await call('POST', 'manager/organizer/ai-plan', { rootDir: workspace });
    assert.equal(blocked.status, 400);
    const prepared = await call('POST', 'manager/organizer/disclosure', {
      rootDir: workspace,
      instruction: '按文档分类',
    });
    assert.equal(prepared.status, 200);
    const disclosure = prepared.obj.disclosure as { disclosureId: string; preview: string };
    assert.ok(!disclosure.preview.includes(JSON.stringify(dir).slice(1, -1)));
    assert.ok(!disclosure.preview.includes('2026 Q3 summary report'));
    const planRes = await call('POST', 'manager/organizer/ai-plan', {
      disclosureId: disclosure.disclosureId,
      consentToModel: true,
    });
    const replay = await call('POST', 'manager/organizer/ai-plan', {
      disclosureId: disclosure.disclosureId,
      consentToModel: true,
    });
    assert.notEqual(replay.obj.ok, true);
    assert.equal(planRes.obj.ok, true);
    const plan = planRes.obj.plan as Record<string, unknown>;

    const execRes = await call('POST', 'manager/organizer/execute', {
      rootDir: workspace,
      plan,
      dryRun: false,
    });
    assert.equal(execRes.obj.ok, true);
    const batchId = execRes.obj.batchId as string;
    assert.ok(batchId);
    assert.equal(existsSync(reportFile), false);
    assert.equal(existsSync(join(workspace, '文档与报告', 'report.txt')), true);

    const logsRes = await call('GET', 'manager/organizer/undo-logs');
    assert.equal(logsRes.obj.ok, true);
    assert.equal((logsRes.obj.batches as Array<{ id: string }>)[0].id, batchId);

    const rollbackRes = await call('POST', 'manager/organizer/rollback', { batchId });
    assert.equal(rollbackRes.obj.ok, true);
    assert.equal(existsSync(reportFile), true);
    assert.equal(readFileSync(reportFile, 'utf8'), '2026 Q3 summary report');
  });

  it('登录启动路由：读取不完整和空列表分开，只有匹配的已确认预览才能写入和撤销', async () => {
    let available = true;
    let value: string | null = '%LOCALAPPDATA%\\Route.exe';
    const controlExecutor: CommandExecutor = async (_command, _args, options) => {
      const env = options?.env ?? {};
      if (!available) return { exitCode: 1, stdout: '', stderr: 'Access is denied' };
      if (env.DSH_RUN_MODE) {
        const expected = JSON.parse(env.DSH_RUN_EXPECTED!);
        value = env.DSH_RUN_MODE === 'restore' ? expected.command : null;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      const items =
        env.DSH_REG_HIVE === 'HKCU' && value !== null
          ? [{ name: 'Route', command: value, valueType: 'ExpandString' }]
          : [];
      return { exitCode: 0, stdout: JSON.stringify(items), stderr: '' };
    };
    const { call } = createHarness({ controlExecutor });
    const list = await call('GET', 'manager/startup');
    const [item] = list.obj.items as Array<{ id: string; revision: string }>;
    const request = { id: item.id, enabled: false, revision: item.revision, confirmed: true };
    for (const body of [
      { ...request, confirmed: false },
      { ...request, path: 'arbitrary' },
      { ...request, revision: 'invalid' },
    ]) {
      assert.equal((await call('POST', 'manager/startup/toggle', body)).obj.reason, 'bad-request');
    }
    assert.equal(
      (await call('POST', 'manager/startup/toggle', { ...request, revision: '0'.repeat(64) })).obj.code,
      'state-conflict',
    );
    assert.notEqual(value, null);
    assert.equal((await call('POST', 'manager/startup/toggle', request)).obj.ok, true);
    assert.equal(value, null);
    const [off] = (await call('GET', 'manager/startup')).obj.items as Array<{ revision: string }>;
    assert.equal(
      (await call('POST', 'manager/startup/toggle', { ...request, enabled: true, revision: off.revision })).obj.ok,
      true,
    );
    assert.equal(value, '%LOCALAPPDATA%\\Route.exe');
    available = false;
    for (const route of ['manager/startup', 'manager/context-menu']) {
      const incomplete = await call('GET', route);
      assert.equal(incomplete.status, 503);
      assert.equal(incomplete.obj.complete, false);
      assert.equal(incomplete.obj.code, 'read-incomplete');
      assert.equal(incomplete.obj.items, undefined);
    }
  });

  it('系统控制端点：进程保护拒绝杀核心进程，启动项/右键菜单/快捷操作/专注提醒正常响应', async () => {
    const { call } = createHarness();

    const procs = await call('GET', 'manager/processes?sortBy=memory&limit=10');
    assert.equal(procs.obj.ok, true);
    const items = procs.obj.items as Array<{ pid: number; protected: boolean }>;
    assert.equal(items.length, 2);

    const killSys = await call('POST', 'manager/processes/terminate', { pid: 4 });
    assert.equal(killSys.obj.ok, false);
    assert.equal(killSys.obj.code, 'protected-target');

    const startupList = await call('GET', 'manager/startup');
    assert.equal(startupList.obj.ok, true);

    const startupToggle = await call('POST', 'manager/startup/toggle', { id: 'missing-id', enabled: false });
    assert.equal(startupToggle.obj.ok, false);
    assert.equal(startupToggle.obj.reason, 'bad-request');
    assert.equal(startupList.obj.complete, true);

    const cmList = await call('GET', 'manager/context-menu');
    assert.equal(cmList.obj.ok, true);

    const cmToggle = await call('POST', 'manager/context-menu/toggle', { id: 'missing-cm', enabled: false });
    assert.equal(cmToggle.obj.ok, false);
    assert.equal(cmToggle.obj.reason, 'bad-request');
    assert.equal(cmList.obj.complete, true);

    const badShutdown = await call('POST', 'manager/quick-action', { action: 'schedule-shutdown', delaySeconds: 10 });
    assert.equal(badShutdown.obj.ok, false);
    assert.equal(badShutdown.obj.code, 'invalid-argument');

    const lockRes = await call('POST', 'manager/quick-action', { action: 'lock-screen' });
    assert.equal(lockRes.obj.ok, true);

    const focusGet = await call('GET', 'manager/focus');
    assert.equal(focusGet.obj.ok, true);
    assert.equal((focusGet.obj.config as { enabled: boolean }).enabled, false);

    const focusPut = await call('PUT', 'manager/focus', { enabled: true, intervalMinutes: 30 });
    assert.equal(focusPut.obj.ok, true);
    assert.equal((focusPut.obj.config as { enabled: boolean; intervalMinutes: number }).enabled, true);
    assert.equal((focusPut.obj.config as { intervalMinutes: number }).intervalMinutes, 30);
  });

  it('回归：everything.httpUrl 为空串时保存成功且同数据目录重启不崩溃', async () => {
    const { dataDir, call } = createHarness();

    const saveEmptyUrl = await call('PUT', 'manager/config', {
      everything: { enabled: true, mode: 'native', httpUrl: '' },
    });
    assert.equal(saveEmptyUrl.status, 200);
    assert.equal(saveEmptyUrl.obj.ok, true);
    const savedCfg = saveEmptyUrl.obj.config as { everything: { httpUrl: string } };
    assert.equal(savedCfg.everything.httpUrl, '');

    const restarted = createManagerService({
      dataDir,
      autoStartMonitor: false,
      monitorDeps: createMockMonitorDeps(),
      controlExecutor: createMockControlExecutor(),
    });
    services.push(restarted);

    const status = await restarted.getEverythingStatus();
    assert.equal(status.configuredMode, 'native');
    assert.equal(status.backend, 'native');
  });
});
