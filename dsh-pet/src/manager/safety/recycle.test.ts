/**
 * 安全回收站模块单元测试：验证红线拒绝、环境变量传参防注入、符号链接防护与批量上限。
 * @module dsh-pet/src/manager/safety/recycle.test
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  RECYCLE_TARGET_ENV_VAR,
  moveManyToRecycleBin,
  moveToRecycleBin,
  type RecycleCommandExecutor,
} from './recycle.ts';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-recycle-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('manager/safety/recycle', () => {
  it('防注入：Windows 经环境变量传递含特殊字符的文件路径，绝不拼接到 PowerShell 命令参数中', async () => {
    const dir = createTempDir();
    const trickyName = "evil'; $(calc.exe) [1] `whoami`.tmp";
    const targetFile = join(dir, trickyName);
    writeFileSync(targetFile, 'temp-data', 'utf8');

    const calls: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const mockExecutor: RecycleCommandExecutor = async (command, args, options) => {
      calls.push({ command, args, env: options.env });
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const result = await moveToRecycleBin(targetFile, {
      platform: 'win32',
      executor: mockExecutor,
    });

    assert.equal(result.ok, true);
    assert.equal(result.kind, 'file');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'powershell.exe');
    assert.equal(calls[0].env[RECYCLE_TARGET_ENV_VAR], targetFile);
    // 确认参数数组中绝不出现路径或注入片段。
    for (const arg of calls[0].args) {
      assert.equal(arg.includes(trickyName), false);
      assert.equal(arg.includes('calc.exe'), false);
    }
    assert.ok(calls[0].args.some((arg) => arg.includes('Microsoft.VisualBasic.FileIO.FileSystem')));
  });

  it('红线拒绝：系统关键路径与自定义保护路径绝不触发执行器', async () => {
    let executed = false;
    const mockExecutor: RecycleCommandExecutor = async () => {
      executed = true;
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const sysResult = await moveToRecycleBin('C:\\Windows\\System32\\cmd.exe', {
      platform: 'win32',
      executor: mockExecutor,
      statPath: async () => ({ isDirectory: false, isFile: true, isSymbolicLink: false }),
    });
    assert.equal(sysResult.ok, false);
    assert.equal(sysResult.code, 'protected-path');

    const dir = createTempDir();
    const guardedFile = join(dir, 'important.txt');
    writeFileSync(guardedFile, 'keep', 'utf8');

    const extraResult = await moveToRecycleBin(guardedFile, {
      guardOptions: { extraProtectedPaths: [dir] },
      executor: mockExecutor,
    });
    assert.equal(extraResult.ok, false);
    assert.equal(extraResult.code, 'protected-path');
    assert.equal(executed, false);
  });

  it('符号链接与父目录联接防护：自身符号链接及经父目录链接解析到受保护路径的普通文件均被拒绝', async () => {
    let executed = false;
    const mockExecutor: RecycleCommandExecutor = async () => {
      executed = true;
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const symlinkResult = await moveToRecycleBin('D:\\Temp\\tricky-link', {
      platform: 'win32',
      statPath: async () => ({ isDirectory: false, isFile: false, isSymbolicLink: true }),
      resolveRealPath: async () => 'C:\\Windows\\System32\\drivers\\etc\\hosts',
      executor: mockExecutor,
    });

    assert.equal(symlinkResult.ok, false);
    assert.equal(symlinkResult.code, 'protected-path');
    assert.equal(symlinkResult.kind, 'symlink');

    // 普通文件本身非符号链接，但其父目录为指向 C:\Windows 的 Junction/符号链接。
    const parentJunctionResult = await moveToRecycleBin('D:\\Temp\\win-link\\System32\\cmd.exe', {
      platform: 'win32',
      statPath: async () => ({ isDirectory: false, isFile: true, isSymbolicLink: false }),
      resolveRealPath: async () => 'C:\\Windows\\System32\\cmd.exe',
      executor: mockExecutor,
    });

    assert.equal(parentJunctionResult.ok, false);
    assert.equal(parentJunctionResult.code, 'protected-path');
    assert.equal(parentJunctionResult.kind, 'file');
    assert.equal(executed, false);
  });

  it('目标缺失、目录回收、dry-run 与执行器失败路径均返回清晰结构化结果', async () => {
    const dir = createTempDir();
    const missing = join(dir, 'nope.tmp');
    const missingRes = await moveToRecycleBin(missing, {
      executor: async () => {
        throw new Error('should not execute');
      },
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, 'not-found');

    const subDir = join(dir, 'cache-folder');
    mkdirSync(subDir);
    let called = false;
    const dryRes = await moveToRecycleBin(subDir, {
      dryRun: true,
      executor: async () => {
        called = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.kind, 'directory');
    assert.equal(called, false);

    const failRes = await moveToRecycleBin(subDir, {
      platform: 'win32',
      executor: async () => ({ exitCode: 1, stdout: '', stderr: 'Access denied' }),
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.code, 'executor-failed');
    assert.ok(failRes.message.includes('Access denied'));
  });

  it('跨平台命令构造与批量上限：Linux/macOS 安全传参且超限批次被直接拦截', async () => {
    const calls: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const linuxRes = await moveToRecycleBin('/tmp/dsh-demo.tmp', {
      platform: 'linux',
      statPath: async () => ({ isDirectory: false, isFile: true, isSymbolicLink: false }),
      executor: async (command, args, options) => {
        calls.push({ command, args, env: options.env });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(linuxRes.ok, true);
    assert.equal(calls[0].command, 'gio');
    assert.deepEqual(calls[0].args, ['trash', '--', '/tmp/dsh-demo.tmp']);

    const macRes = await moveToRecycleBin('/tmp/dsh-mac-demo.tmp', {
      platform: 'darwin',
      statPath: async () => ({ isDirectory: false, isFile: true, isSymbolicLink: false }),
      executor: async (command, args, options) => {
        calls.push({ command, args, env: options.env });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(macRes.ok, true);
    assert.equal(calls[1].command, 'osascript');
    assert.equal(calls[1].env[RECYCLE_TARGET_ENV_VAR], '/tmp/dsh-mac-demo.tmp');
    assert.equal(calls[1].args.join(' ').includes('/tmp/dsh-mac-demo.tmp'), false);

    const limitRes = await moveManyToRecycleBin(['a', 'b', 'c'], { maxItems: 2 });
    assert.equal(limitRes.ok, false);
    assert.equal(limitRes.results[0].code, 'batch-limit-exceeded');
  });
});
