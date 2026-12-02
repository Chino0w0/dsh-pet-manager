/**
 * 统一 AI 模型调用封装单元测试：验证 inherit / custom 双模式、协议适配、超时取消与防密钥泄露。
 * @module dsh-pet/src/manager/skills/ai-runner.test
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ManagerAiConfig } from '../config.ts';
import { ManagerAiError, createManagerAiCaller, invokeSkillWithAi } from './ai-runner.ts';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-ai-runner-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('manager/skills/ai-runner', () => {
  it('inherit 模式：转发给注入的 hostCall，未注入时抛出 host-unavailable', async () => {
    const inheritConfig: ManagerAiConfig = {
      mode: 'inherit',
      protocol: 'openai-compatible',
      baseUrl: '',
      model: '',
      apiKey: '',
    };

    const received: Array<{ system: string; user: string }> = [];
    const callModel = createManagerAiCaller({
      config: inheritConfig,
      hostCall: async (system, user) => {
        received.push({ system, user });
        return '{"summary":"ok","items":[]}';
      },
    });

    const text = await callModel('系统指令', '用户请求');
    assert.equal(text, '{"summary":"ok","items":[]}');
    assert.deepEqual(received, [{ system: '系统指令', user: '用户请求' }]);

    const noHostCaller = createManagerAiCaller({ config: inheritConfig });
    await assert.rejects(
      () => noHostCaller('sys', 'usr'),
      (error: unknown) => error instanceof ManagerAiError && error.code === 'host-unavailable',
    );
  });

  it('custom 模式（OpenAI-compatible）：正确拼接端点、Bearer 头并禁用重定向', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"summary":"openai-ok","items":[]}' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const callModel = createManagerAiCaller({
      config: {
        mode: 'custom',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1/',
        model: 'gpt-4o-mini',
        apiKey: 'sk-openai-secret-test',
      },
      fetch: mockFetch,
    });

    const output = await callModel('你是清理专家', '请评估扫描结果', { maxTokens: 512, temperature: 0.1 });
    assert.equal(output, '{"summary":"openai-ok","items":[]}');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://api.example.com/v1/chat/completions');
    assert.equal(requests[0].init?.redirect, 'error');

    const headers = requests[0].init?.headers as Record<string, string>;
    assert.equal(headers.authorization, 'Bearer sk-openai-secret-test');
    const body = JSON.parse(String(requests[0].init?.body)) as {
      model: string;
      max_tokens: number;
      temperature: number;
      messages: Array<{ role: string; content: string }>;
    };
    assert.equal(body.model, 'gpt-4o-mini');
    assert.equal(body.max_tokens, 512);
    assert.equal(body.temperature, 0.1);
    assert.deepEqual(body.messages, [
      { role: 'system', content: '你是清理专家' },
      { role: 'user', content: '请评估扫描结果' },
    ]);
  });

  it('custom 模式（Anthropic）：发送 x-api-key 与 anthropic-version 并提取全部文本块', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          content: [
            { type: 'text', text: '{"summary":' },
            { type: 'text', text: '"anthropic-ok"}' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const callModel = createManagerAiCaller({
      config: {
        mode: 'custom',
        protocol: 'anthropic',
        baseUrl: 'https://anthropic.example.com',
        model: 'claude-3-7-sonnet',
        apiKey: 'sk-ant-secret-test',
      },
      fetch: mockFetch,
    });

    const output = await callModel('系统规范', '整理请求');
    assert.equal(output, '{"summary":"anthropic-ok"}');
    assert.equal(requests[0].url, 'https://anthropic.example.com/v1/messages');
    const headers = requests[0].init?.headers as Record<string, string>;
    assert.equal(headers['x-api-key'], 'sk-ant-secret-test');
    assert.equal(headers['anthropic-version'], '2023-06-01');
  });

  it('错误分类与防密钥泄露：鉴权/限流/网络异常均脱敏且绝不回显 API Key', async () => {
    const secret = 'synthetic-redaction-fixture';
    const baseConfig: ManagerAiConfig = {
      mode: 'custom',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: secret,
    };

    const caller401 = createManagerAiCaller({
      config: baseConfig,
      fetch: async () => new Response(`invalid key ${secret}`, { status: 401 }),
    });
    await assert.rejects(
      () => caller401('s', 'u'),
      (error: unknown) => {
        assert.ok(error instanceof ManagerAiError);
        assert.equal(error.code, 'auth-failed');
        assert.equal(error.status, 401);
        assert.equal(error.message.includes(secret), false);
        return true;
      },
    );

    const caller429 = createManagerAiCaller({
      config: baseConfig,
      fetch: async () => new Response('too many requests', { status: 429 }),
    });
    await assert.rejects(
      () => caller429('s', 'u'),
      (error: unknown) => error instanceof ManagerAiError && error.code === 'rate-limited',
    );

    const callerNetFail = createManagerAiCaller({
      config: baseConfig,
      fetch: async () => {
        throw new Error(`socket failed with header Bearer ${secret}`);
      },
    });
    await assert.rejects(
      () => callerNetFail('s', 'u'),
      (error: unknown) => {
        assert.ok(error instanceof ManagerAiError);
        assert.equal(error.code, 'network-error');
        assert.equal(error.message.includes(secret), false);
        return true;
      },
    );

    const missingKeyCaller = createManagerAiCaller({
      config: { ...baseConfig, apiKey: '' },
    });
    await assert.rejects(
      () => missingKeyCaller('s', 'u'),
      (error: unknown) => error instanceof ManagerAiError && error.code === 'missing-api-key',
    );
  });

  it('动态配置切换、外部取消与 invokeSkillWithAi 协同执行', async () => {
    let activeConfig: ManagerAiConfig = {
      mode: 'inherit',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-dynamic',
    };

    const callModel = createManagerAiCaller({
      config: () => activeConfig,
      hostCall: async (system, user) => `host:${system.slice(0, 8)}:${user}`,
      fetch: async (_url, init) => {
        if (init?.signal?.aborted) throw new Error('aborted');
        return new Response(JSON.stringify({ choices: [{ message: { content: 'custom-reply' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const emptyUserDir = createTempDir();
    const skillResult = await invokeSkillWithAi({
      skillName: 'pc-cleanup',
      userPrompt: '扫描报告摘要',
      callModel,
      loaderOptions: { userDir: emptyUserDir },
    });
    assert.equal(skillResult.skillName, 'pc-cleanup');
    assert.equal(skillResult.skillSource, 'builtin');
    assert.ok(skillResult.text.startsWith('host:'));

    // 热切换为 custom 模式，无需重建 caller。
    activeConfig = { ...activeConfig, mode: 'custom' };
    assert.equal(await callModel('sys', 'usr'), 'custom-reply');

    // 验证 AbortSignal 取消。
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => callModel('sys', 'usr', { signal: ac.signal }),
      (error: unknown) => error instanceof ManagerAiError && error.code === 'aborted',
    );

    // 未知 Skill 抛出 skill-not-found。
    await assert.rejects(
      () =>
        invokeSkillWithAi({
          skillName: 'non-existent-skill',
          userPrompt: 'hi',
          callModel,
          loaderOptions: { userDir: emptyUserDir },
        }),
      (error: unknown) => error instanceof ManagerAiError && error.code === 'skill-not-found',
    );
  });

  it('超时与空响应校验：请求超时抛出 timeout，空内容与非法端点被明确分类拒绝', async () => {
    const timeoutCaller = createManagerAiCaller({
      config: {
        mode: 'custom',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-timeout-test',
      },
      fetch: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('timeout abort')), { once: true });
        }),
    });
    await assert.rejects(
      () => timeoutCaller('sys', 'usr', { timeoutMs: 20 }),
      (error: unknown) => error instanceof ManagerAiError && error.code === 'timeout',
    );

    const emptyCaller = createManagerAiCaller({
      config: {
        mode: 'custom',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-empty-test',
      },
      fetch: async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    await assert.rejects(
      () => emptyCaller('sys', 'usr'),
      (error: unknown) => error instanceof ManagerAiError && error.code === 'empty-response',
    );

    const badUrlCaller = createManagerAiCaller({
      config: {
        mode: 'custom',
        protocol: 'openai-compatible',
        baseUrl: 'ftp://example.com',
        model: 'gpt-4o-mini',
        apiKey: 'sk-bad-url',
      },
    });
    await assert.rejects(
      () => badUrlCaller('sys', 'usr'),
      (error: unknown) => error instanceof ManagerAiError && error.code === 'invalid-base-url',
    );
  });
});
