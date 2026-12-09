/**
 * 管家配置模块单元测试：校验默认值、补丁合并、原子持久化与 API Key 脱敏边界。
 * @module dsh-pet/src/manager/config.test
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  DEFAULT_MANAGER_CONFIG,
  createManagerConfigStore,
  defaultManagerConfigPath,
  loadManagerConfig,
  mergeManagerConfig,
  parseManagerConfig,
  saveManagerConfig,
  toPublicManagerConfig,
  updateManagerConfig,
} from './config.ts';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-manager-config-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('manager/config', () => {
  it('默认路径推导：优先使用 DSH_HOME，未设置时回落到用户目录 .dsh', () => {
    const fromDshHome = defaultManagerConfigPath({ DSH_HOME: 'D:\\CustomDsh' });
    assert.equal(fromDshHome, join('D:\\CustomDsh', 'dsh-pet', 'manager-config.json'));

    const fromProfile = defaultManagerConfigPath({ USERPROFILE: 'C:\\Users\\Tester' });
    assert.equal(fromProfile, join('C:\\Users\\Tester', '.dsh', 'dsh-pet', 'manager-config.json'));
  });

  it('读取不存在的配置文件：返回默认配置副本且温度监控默认关闭', () => {
    const dir = createTempDir();
    const cfgPath = join(dir, 'missing', 'manager-config.json');
    const loaded = loadManagerConfig(cfgPath);

    assert.deepEqual(loaded, DEFAULT_MANAGER_CONFIG);
    assert.equal(loaded.monitor.enabled, true);
    assert.equal(loaded.monitor.cpuEnabled, true);
    assert.equal(loaded.monitor.memoryEnabled, true);
    assert.equal(loaded.monitor.diskEnabled, true);
    assert.equal(loaded.monitor.networkEnabled, false);
    assert.equal(loaded.monitor.temperatureEnabled, false);
    assert.equal(loaded.ai.mode, 'inherit');
    assert.equal(loaded.safety.useRecycleBin, true);
  });

  it('保存与回读：完整配置经原子写落盘后可精确读回', () => {
    const dir = createTempDir();
    const cfgPath = join(dir, 'nested', 'manager-config.json');
    const custom = parseManagerConfig({
      monitor: {
        temperatureEnabled: true,
        intervalMs: 5_000,
        thresholds: { cpuPercent: 90, tempCelsius: 88 },
      },
      everything: {
        mode: 'cli',
        cliPath: 'C:\\Tools\\es.exe',
        timeoutMs: 8_000,
      },
      ai: {
        mode: 'custom',
        protocol: 'anthropic',
        baseUrl: 'https://api.example.com',
        model: 'claude-sonnet',
        apiKey: 'sk-test-secret-1234',
      },
      safety: {
        extraProtectedPaths: ['D:\\Vault'],
        maxCleanupItems: 250,
      },
    });

    saveManagerConfig(custom, cfgPath);
    const reloaded = loadManagerConfig(cfgPath);
    assert.deepEqual(reloaded, custom);
    assert.equal(reloaded.monitor.thresholds.memoryPercent, DEFAULT_MANAGER_CONFIG.monitor.thresholds.memoryPercent);
  });

  it('局部更新与密钥语义：省略 apiKey 时保留旧密钥，clearApiKey 显式清空且禁止与新密钥冲突', () => {
    const dir = createTempDir();
    const cfgPath = join(dir, 'manager-config.json');

    updateManagerConfig(
      {
        ai: {
          mode: 'custom',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.openai.example/v1',
          model: 'gpt-4o-mini',
          apiKey: 'sk-keep-me-secret',
        },
      },
      cfgPath,
    );

    const afterModelChange = updateManagerConfig({ ai: { model: 'gpt-4.1-mini', apiKey: '' } }, cfgPath);
    assert.equal(afterModelChange.ai.model, 'gpt-4.1-mini');
    assert.equal(afterModelChange.ai.apiKey, 'sk-keep-me-secret');

    assert.throws(
      () => mergeManagerConfig(afterModelChange, { ai: { apiKey: 'sk-new', clearApiKey: true } }),
      /Conflicting AI apiKey update/,
    );

    const afterClear = updateManagerConfig({ ai: { clearApiKey: true } }, cfgPath);
    assert.equal(afterClear.ai.apiKey, '');
  });

  it('对外脱敏视图：toPublicManagerConfig 彻底移除 apiKey 并准确返回 hasApiKey', () => {
    const withKey = parseManagerConfig({ ai: { apiKey: 'sk-never-expose-me' } });
    const publicWithKey = toPublicManagerConfig(withKey);
    assert.equal(publicWithKey.ai.hasApiKey, true);
    assert.equal('apiKey' in publicWithKey.ai, false);
    assert.equal(JSON.stringify(publicWithKey).includes('sk-never-expose-me'), false);

    const withoutKey = parseManagerConfig({ ai: { apiKey: '' } });
    const publicWithoutKey = toPublicManagerConfig(withoutKey);
    assert.equal(publicWithoutKey.ai.hasApiKey, false);
    assert.equal('apiKey' in publicWithoutKey.ai, false);
  });

  it('严格校验与防泄露：拒绝未知键、非法端点与含空白密钥，且错误消息绝不回显密钥', () => {
    assert.throws(() => parseManagerConfig({ unknownSection: true }), /Invalid manager config patch/);
    assert.throws(() => parseManagerConfig({ monitor: { intervalMs: 50 } }), /Invalid manager config patch/);
    assert.throws(() => parseManagerConfig({ ai: { baseUrl: 'file:///etc/passwd' } }), /Invalid manager config patch/);
    assert.throws(
      () => parseManagerConfig({ ai: { baseUrl: 'https://user:pass@api.example.com' } }),
      /Invalid manager config patch/,
    );

    const badSecret = 'sk-secret-with space-999';
    assert.throws(
      () => parseManagerConfig({ ai: { apiKey: badSecret } }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(badSecret), false);
        return true;
      },
    );

    const dir = createTempDir();
    const brokenPath = join(dir, 'broken.json');
    writeFileSync(brokenPath, '{not-json', 'utf8');
    assert.throws(() => loadManagerConfig(brokenPath), /Malformed manager config JSON/);
  });

  it('配置存储门面：更新成功后持久化并对外脱敏，非法补丁失败时不污染内存状态', () => {
    const dir = createTempDir();
    const cfgPath = join(dir, 'store.json');
    const store = createManagerConfigStore(cfgPath);

    assert.equal(store.publicConfig().ai.hasApiKey, false);
    const updated = store.update({
      monitor: { cpuEnabled: false, temperatureEnabled: true },
      ai: { mode: 'custom', baseUrl: 'https://llm.local/v1', model: 'qwen', apiKey: 'sk-store-secret' },
    });

    assert.equal(updated.monitor.cpuEnabled, false);
    assert.equal(updated.monitor.temperatureEnabled, true);
    assert.equal(updated.ai.hasApiKey, true);
    assert.equal('apiKey' in updated.ai, false);
    assert.equal(store.current().ai.apiKey, 'sk-store-secret');

    assert.throws(() => store.update({ safety: { maxCleanupItems: 999_999 } }), /Invalid manager config patch/);
    assert.equal(store.current().safety.maxCleanupItems, DEFAULT_MANAGER_CONFIG.safety.maxCleanupItems);

    const diskText = readFileSync(cfgPath, 'utf8');
    assert.ok(diskText.includes('sk-store-secret'));
    assert.equal(store.reload().ai.hasApiKey, true);
  });
});
