/**
 * 安全红线护栏单元测试：覆盖 Windows/POSIX 路径规范化、系统红线、沙箱越界与核心进程保护。
 * @module dsh-pet/src/manager/safety/guard.test
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PROTECTED_PROCESS_NAMES,
  checkProtectedPath,
  checkProtectedProcess,
  createPathGuard,
  isPathWithinSandbox,
  isProtectedPath,
  isProtectedProcess,
  normalizeGuardPath,
} from './guard.ts';

const WIN_ENV: NodeJS.ProcessEnv = {
  SystemDrive: 'C:',
  SystemRoot: 'C:\\Windows',
  WINDIR: 'C:\\Windows',
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  USERPROFILE: 'C:\\Users\\Alice',
  APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
};

const WIN_OPTIONS = {
  platform: 'win32' as const,
  env: WIN_ENV,
  homeDir: 'C:\\Users\\Alice',
};

describe('manager/safety/guard', () => {
  it('路径规范化：统一分隔符、剥离 Windows 扩展前缀并拒绝控制字符', () => {
    assert.equal(normalizeGuardPath('c:/windows/system32/', 'win32'), 'c:\\windows\\system32');
    assert.equal(normalizeGuardPath('\\\\?\\C:\\Windows\\System32', 'win32'), 'C:\\Windows\\System32');
    assert.equal(normalizeGuardPath('C:', 'win32'), 'C:\\');
    assert.equal(normalizeGuardPath('C:\\Users\\Alice\\Temp\\..\\Downloads\\', 'win32'), 'C:\\Users\\Alice\\Downloads');
    assert.equal(normalizeGuardPath('', 'win32'), '');
    assert.equal(normalizeGuardPath('C:\\Temp\\bad\0file.txt', 'win32'), '');
    assert.equal(normalizeGuardPath('/tmp/demo/../file.txt', 'linux'), '/tmp/file.txt');
  });

  it('Windows 系统关键路径红线：大小写无关拦截系统目录、盘符根、回收站、卷元数据与凭据目录', () => {
    const blockedCases = [
      'C:\\',
      'd:/',
      'C:\\Windows',
      'c:/windows/system32/cmd.exe',
      '\\\\?\\c:\\Windows\\win.ini',
      'C:\\Program Files',
      'c:\\program files\\Git\\bin\\git.exe',
      'C:\\Program Files (x86)\\Common Files',
      'D:\\$Recycle.Bin\\S-1-5-21\\file.tmp',
      'E:\\System Volume Information\\tracking.log',
      'C:\\Users\\Alice\\.ssh\\id_ed25519',
      'c:\\users\\alice\\.gnupg\\pubring.kbx',
      'C:\\Users\\Alice',
      'C:\\Users\\Alice\\AppData',
      'c:/users/alice/appdata',
      'C:\\Users\\Alice\\AppData\\Local',
      'C:\\Users\\Alice\\AppData\\Roaming',
      'C:\\Users',
      'C:\\ProgramData',
      '\\\\.\\PhysicalDrive0',
      '\\\\fileserver\\share\\doc.txt',
    ];

    for (const candidate of blockedCases) {
      const result = checkProtectedPath(candidate, WIN_OPTIONS);
      assert.equal(result.protected, true, `预期受保护路径被拦截：${candidate}`);
      assert.ok(result.reason);
    }
  });

  it('Windows 普通工作与临时目录：允许常规路径，并支持 extraProtectedPaths 扩展红线', () => {
    const allowedCases = [
      'C:\\Users\\Alice\\AppData\\Local\\Temp\\installer.tmp',
      'C:\\Users\\Alice\\Downloads\\report.pdf',
      'D:\\Projects\\demo\\dist\\bundle.js',
    ];

    for (const candidate of allowedCases) {
      assert.equal(isProtectedPath(candidate, WIN_OPTIONS), false, `预期普通路径放行：${candidate}`);
    }

    const guard = createPathGuard({
      ...WIN_OPTIONS,
      extraProtectedPaths: ['D:\\Vault\\Secrets'],
    });
    assert.equal(guard.isProtected('d:/vault/secrets/keys.txt'), true);
    assert.equal(guard.isProtected('D:\\Vault'), true);
    assert.equal(guard.isProtected('D:\\Vault\\Public\\note.txt'), false);
  });

  it('POSIX 系统路径红线：拦截根目录、系统目录与用户 .ssh，放行普通临时目录', () => {
    const posixOpts = { platform: 'linux' as const, env: { HOME: '/home/alice' }, homeDir: '/home/alice' };
    assert.equal(isProtectedPath('/', posixOpts), true);
    assert.equal(isProtectedPath('/etc/passwd', posixOpts), true);
    assert.equal(isProtectedPath('/usr/bin/node', posixOpts), true);
    assert.equal(isProtectedPath('/home/alice/.ssh/id_rsa', posixOpts), true);
    assert.equal(isProtectedPath('/tmp/cache/item.tmp', posixOpts), false);
  });

  it('沙箱边界检查：阻断 .. 路径穿越与同前缀兄弟目录绕过', () => {
    assert.equal(isPathWithinSandbox('D:\\Work\\Docs\\a.txt', 'D:\\Work', 'win32'), true);
    assert.equal(isPathWithinSandbox('d:/work/docs/a.txt', 'D:\\Work', 'win32'), true);
    assert.equal(isPathWithinSandbox('D:\\Work\\..\\Windows\\win.ini', 'D:\\Work', 'win32'), false);
    assert.equal(isPathWithinSandbox('D:\\Work2\\a.txt', 'D:\\Work', 'win32'), false);
  });

  it('系统核心进程保护：大小写无关拦截名单进程、保留 PID、自身 PID 与自定义名单', () => {
    assert.ok(PROTECTED_PROCESS_NAMES.includes('lsass.exe'));
    const blockedNames = [
      'System',
      'Registry',
      'smss.exe',
      'CSRSS.EXE',
      'csrss',
      'wininit.exe',
      'services.exe',
      'C:\\Windows\\System32\\lsass.exe',
      'winlogon.exe',
      'dwm.exe',
      'explorer.exe',
      'svchost.exe',
    ];
    for (const procName of blockedNames) {
      assert.equal(isProtectedProcess(procName, 4096, { selfPid: 9999 }), true, `预期拦截进程：${procName}`);
    }

    assert.equal(checkProtectedProcess({ name: 'custom.exe', pid: 4 }, { selfPid: 9999 }).protected, true);
    assert.equal(checkProtectedProcess({ name: 'node.exe', pid: 9999 }, { selfPid: 9999 }).protected, true);
    assert.equal(isProtectedProcess('my-db.exe', 1234, { selfPid: 9999, extraProtectedProcesses: ['MY-DB'] }), true);
    assert.equal(isProtectedProcess('notepad.exe', 2345, { selfPid: 9999 }), false);
  });
});
