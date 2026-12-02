/**
 * 进程管理模块单元测试：验证解析、排序筛选、核心进程拦截、无注入终止与路径定位。
 *
 * 全部通过 mock 命令执行器与 mock 文件校验运行，绝不终止本机真实进程。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  isProtectedProcessEntry,
  listProcesses,
  openProcessLocation,
  parsePosixProcessOutput,
  parseWindowsProcessOutput,
  terminateProcess,
} from './processes.ts';
import type { CommandExecOptions, CommandExecutor } from './types.ts';

interface RecordedCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options?: CommandExecOptions;
}

describe('parseWindowsProcessOutput / parsePosixProcessOutput —— 输出解析', () => {
  test('兼容数组、单对象与原生 PowerShell PascalCase 字段', () => {
    const arrayJson = JSON.stringify([
      {
        pid: 1001,
        name: 'Code',
        memoryMb: 256.789,
        cpuSeconds: 12.345,
        exePath: 'C:\\Apps\\VSCode\\Code.exe',
        windowTitle: 'dsh-pet',
      },
      {
        Id: 2002,
        ProcessName: 'notepad',
        WorkingSet64: 10 * 1024 * 1024,
        CPU: 1.5,
        Path: 'C:\\Windows\\System32\\notepad.exe',
        MainWindowTitle: '无标题',
      },
      { pid: -1, name: 'bad' },
    ]);
    const parsed = parseWindowsProcessOutput(arrayJson);
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], {
      pid: 1001,
      name: 'Code',
      memoryMb: 256.79,
      cpuSeconds: 12.35,
      exePath: 'C:\\Apps\\VSCode\\Code.exe',
      windowTitle: 'dsh-pet',
    });
    assert.deepEqual(parsed[1], {
      pid: 2002,
      name: 'notepad',
      memoryMb: 10,
      cpuSeconds: 1.5,
      exePath: 'C:\\Windows\\System32\\notepad.exe',
      windowTitle: '无标题',
    });

    // PowerShell 5.1 仅一条记录时输出单个对象而非数组
    const single = parseWindowsProcessOutput(JSON.stringify({ pid: 42, name: 'demo', memoryMb: 5, cpuSeconds: 0.2 }));
    assert.equal(single.length, 1);
    assert.equal(single[0].pid, 42);
    assert.deepEqual(parseWindowsProcessOutput(''), []);
    assert.deepEqual(parseWindowsProcessOutput('null'), []);
    assert.deepEqual(parseWindowsProcessOutput('{broken'), []);
  });

  test('解析 POSIX ps 输出并正确换算天/时/分/秒与 RSS 内存', () => {
    const stdout = [
      '  101   20480  01:30.50 /usr/bin/node',
      '  202  102400  02:05:10 python3',
      '  303    4096  1-00:01:02 /sbin/systemd',
      'invalid line',
    ].join('\n');
    const parsed = parsePosixProcessOutput(stdout);
    assert.equal(parsed.length, 3);
    assert.deepEqual(parsed[0], {
      pid: 101,
      name: 'node',
      memoryMb: 20,
      cpuSeconds: 90.5,
      exePath: '/usr/bin/node',
      windowTitle: '',
    });
    assert.equal(parsed[1].memoryMb, 100);
    assert.equal(parsed[1].cpuSeconds, 7510);
    assert.equal(parsed[2].cpuSeconds, 86462);
  });
});

describe('listProcesses —— 实时进程列表、保护标注、排序与搜索', () => {
  test('Windows 模式标注核心进程、自身进程与自定义保护进程，支持排序/搜索/截断', async () => {
    const sample = JSON.stringify([
      { pid: 4, name: 'System', memoryMb: 1, cpuSeconds: 500, exePath: '', windowTitle: '' },
      { pid: 9999, name: 'node', memoryMb: 120, cpuSeconds: 20, exePath: 'C:\\node.exe', windowTitle: '' },
      { pid: 3001, name: 'chrome', memoryMb: 850.5, cpuSeconds: 95, exePath: 'C:\\chrome.exe', windowTitle: '首页' },
      {
        pid: 3002,
        name: 'explorer',
        memoryMb: 110,
        cpuSeconds: 40,
        exePath: 'C:\\Windows\\explorer.exe',
        windowTitle: '',
      },
      { pid: 3003, name: 'custom-guard', memoryMb: 40, cpuSeconds: 10, exePath: 'C:\\guard.exe', windowTitle: '守护' },
      { pid: 3004, name: 'notepad', memoryMb: 15, cpuSeconds: 1, exePath: 'C:\\notepad.exe', windowTitle: '周报.txt' },
    ]);
    const executor: CommandExecutor = async () => ({ exitCode: 0, stdout: sample, stderr: '' });

    const all = await listProcesses({
      platform: 'win32',
      currentPid: 9999,
      isProtectedProcess: (name) => name.toLowerCase() === 'custom-guard.exe',
      executor,
    });
    // 默认按 memory 降序
    assert.deepEqual(
      all.map((item) => item.pid),
      [3001, 9999, 3002, 3003, 3004, 4],
    );
    const byPid = new Map(all.map((item) => [item.pid, item]));
    assert.equal(byPid.get(4)?.protected, true);
    assert.equal(byPid.get(9999)?.protected, true);
    assert.equal(byPid.get(3002)?.protected, true);
    assert.equal(byPid.get(3003)?.protected, true);
    assert.equal(byPid.get(3001)?.protected, false);
    assert.equal(byPid.get(3004)?.protected, false);

    // 按 CPU 排序并截断前 2 条
    const topCpu = await listProcesses({ platform: 'win32', sortBy: 'cpu', limit: 2, currentPid: 9999, executor });
    assert.deepEqual(
      topCpu.map((item) => item.pid),
      [4, 3001],
    );

    // 搜索支持匹配窗口标题
    const searched = await listProcesses({ platform: 'win32', search: '周报', currentPid: 9999, executor });
    assert.deepEqual(
      searched.map((item) => item.name),
      ['notepad'],
    );
  });

  test('POSIX 模式走 ps 命令且按 name 排序', async () => {
    const calls: RecordedCall[] = [];
    const executor: CommandExecutor = async (command, args, options) => {
      calls.push({ command, args, options });
      return {
        exitCode: 0,
        stdout: '500 20480 00:10 /usr/bin/zsh\n600 10240 00:05 /usr/bin/alpha\n',
        stderr: '',
      };
    };
    const items = await listProcesses({ platform: 'linux', sortBy: 'name', currentPid: 12345, executor });
    assert.equal(calls[0].command, 'ps');
    assert.deepEqual(
      items.map((item) => item.name),
      ['alpha', 'zsh'],
    );
  });

  test('isProtectedProcessEntry 对 .exe 后缀大小写不敏感且兜底内置名单', () => {
    assert.equal(isProtectedProcessEntry(4, 'any', { currentPid: 5000 }), true);
    assert.equal(isProtectedProcessEntry(5000, 'node', { currentPid: 5000 }), true);
    assert.equal(isProtectedProcessEntry(8888, 'SVCHOST.EXE', { currentPid: 5000 }), true);
    assert.equal(isProtectedProcessEntry(8888, 'notepad', { currentPid: 5000 }), false);
  });
});

describe('terminateProcess —— 安全拦截与参数数组执行', () => {
  test('坚决拒绝非法 PID、内核 PID <= 4 与自身进程，不触发任何命令执行', async () => {
    const calls: RecordedCall[] = [];
    const executor: CommandExecutor = async (command, args, options) => {
      calls.push({ command, args, options });
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const invalid = await terminateProcess(0, { executor, platform: 'win32', currentPid: 5555 });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'invalid-argument');

    const kernel = await terminateProcess(4, { executor, platform: 'win32', currentPid: 5555 });
    assert.equal(kernel.ok, false);
    assert.equal(kernel.code, 'protected-target');

    const self = await terminateProcess(5555, { executor, platform: 'win32', currentPid: 5555 });
    assert.equal(self.ok, false);
    assert.equal(self.code, 'protected-target');

    assert.equal(calls.length, 0);
  });

  test('实时核验命中受保护系统进程或回调保护名单时拒绝调用 taskkill', async () => {
    const calls: RecordedCall[] = [];
    const executor: CommandExecutor = async (command, args, options) => {
      calls.push({ command, args, options });
      if (command === 'powershell.exe') {
        const pid = Number(options?.env?.DSH_TARGET_PID);
        const name = pid === 700 ? 'lsass' : 'vip-agent';
        return { exitCode: 0, stdout: JSON.stringify({ pid, name, exePath: `C:\\${name}.exe` }), stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const sysResult = await terminateProcess(700, { executor, platform: 'win32', currentPid: 5555 });
    assert.equal(sysResult.ok, false);
    assert.equal(sysResult.code, 'protected-target');

    const customResult = await terminateProcess(701, {
      executor,
      platform: 'win32',
      currentPid: 5555,
      isProtectedProcess: (name) => name === 'vip-agent.exe',
    });
    assert.equal(customResult.ok, false);
    assert.equal(customResult.code, 'protected-target');

    // 确认仅执行了查询核验，从未调用 taskkill
    assert.equal(
      calls.some((call) => call.command.toLowerCase().includes('taskkill')),
      false,
    );
  });

  test('普通进程终止使用 taskkill.exe 参数数组 /PID <pid> /T /F 并透传环境变量核验', async () => {
    const calls: RecordedCall[] = [];
    const executor: CommandExecutor = async (command, args, options) => {
      calls.push({ command, args, options });
      if (command === 'powershell.exe') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ pid: 4321, name: 'notepad', exePath: 'C:\\Windows\\notepad.exe' }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'SUCCESS', stderr: '' };
    };

    const result = await terminateProcess(4321, { executor, platform: 'win32', currentPid: 5555 });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options?.env?.DSH_TARGET_PID, '4321');
    assert.equal(calls[1].command, 'taskkill.exe');
    assert.deepEqual(calls[1].args, ['/PID', '4321', '/T', '/F']);
  });

  test('权限不足与目标不存在时返回对应结构化错误码，已知受保护 processName 快速拦截', async () => {
    const calls: RecordedCall[] = [];
    const executor: CommandExecutor = async (command, args, options) => {
      calls.push({ command, args, options });
      if (command === 'powershell.exe') {
        const pid = Number(options?.env?.DSH_TARGET_PID);
        if (pid === 4399) return { exitCode: 0, stdout: '', stderr: '' };
        return { exitCode: 0, stdout: JSON.stringify({ pid, name: 'elevated-app', exePath: '' }), stderr: '' };
      }
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'ERROR: The process could not be terminated. Reason: Access is denied.',
      };
    };

    const fastBlocked = await terminateProcess(4322, {
      executor,
      platform: 'win32',
      currentPid: 5555,
      processName: 'explorer.exe',
    });
    assert.equal(fastBlocked.ok, false);
    assert.equal(fastBlocked.code, 'protected-target');
    assert.equal(calls.length, 0);

    const missing = await terminateProcess(4399, { executor, platform: 'win32', currentPid: 5555 });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'not-found');

    const result = await terminateProcess(4322, { executor, platform: 'win32', currentPid: 5555 });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'access-denied');
    assert.equal(result.requiresAdmin, true);
  });

  test('POSIX 平台下使用 kill -TERM 参数数组', async () => {
    const calls: RecordedCall[] = [];
    const executor: CommandExecutor = async (command, args, options) => {
      calls.push({ command, args, options });
      if (command === 'ps') return { exitCode: 0, stdout: '/usr/bin/sleep\n', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const result = await terminateProcess(8080, { executor, platform: 'linux', currentPid: 5555 });
    assert.equal(result.ok, true);
    assert.deepEqual(calls[1], { command: 'kill', args: ['-TERM', '8080'], options: undefined });
  });
});

describe('openProcessLocation —— 可执行文件安全定位', () => {
  test('校验存在后调用 explorer.exe /select,<path>（detached）', async () => {
    const calls: RecordedCall[] = [];
    const executor: CommandExecutor = async (command, args, options) => {
      calls.push({ command, args, options });
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const result = await openProcessLocation('C:\\Program Files\\Demo\\app.exe', {
      platform: 'win32',
      executor,
      statPath: async () => ({ isFile: () => true }),
    });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'explorer.exe');
    assert.deepEqual(calls[0].args, ['/select,C:\\Program Files\\Demo\\app.exe']);
    assert.equal(calls[0].options?.detached, true);
  });

  test('拒绝相对路径、引号/控制字符及不存在的路径', async () => {
    const calls: RecordedCall[] = [];
    const executor: CommandExecutor = async (command, args, options) => {
      calls.push({ command, args, options });
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const rel = await openProcessLocation('relative\\app.exe', { platform: 'win32', executor });
    assert.equal(rel.ok, false);
    assert.equal(rel.code, 'invalid-argument');

    const injected = await openProcessLocation('C:\\app.exe" & calc.exe', { platform: 'win32', executor });
    assert.equal(injected.ok, false);
    assert.equal(injected.code, 'invalid-argument');

    const missing = await openProcessLocation('C:\\Apps\\missing.exe', {
      platform: 'win32',
      executor,
      statPath: async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'not-found');
    assert.equal(calls.length, 0);
  });
});
