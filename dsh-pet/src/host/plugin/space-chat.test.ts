/** 只用合成账本和内存宿主，从真实聊天入口验证查询、逐次同意与离线降级。 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createSpaceChat } from './space-chat.ts';
import { handleChatRoutes } from '../routes/chat.ts';
import type { PetRouteDeps } from '../routes/types.ts';
import type { SpaceSnapshot } from '../../manager/space/snapshot.ts';
import { registerChatCommand } from './command-chat.ts';

const ROOT = '245f4414-e0dc-4625-a18e-5613b15f01e2';
const BASE = '28f9396b-20ac-428b-9c65-e560ef5de49f';
const ROW = `${ROOT} ${BASE} #1`;
const MS = Date.UTC(2026, 0, 1);
function fixture(): SpaceSnapshot {
  return {
    volumes: [],
    selectedVolumeId: 'ledger-volume',
    verifiedFreedBytes: 0,
    potentialBytes: null,
    recentGrowth: [],
    roots: [
      {
        rootId: ROOT,
        volumeId: null,
        purposes: [],
        rootDir: 'S:/SYNTHETIC-PRIVATE',
        ignored: false,
        freshness: 'partial',
        expiresAtMs: null,
        deltaBytes: null,
        explanation: 'SYNTHETIC-PRIVATE note',
        baseline: {
          baselineId: BASE,
          startedAtMs: MS,
          checkedAtMs: MS,
          totalBytes: 45000,
          fileCount: 1,
          directoryCount: 1,
          visitedEntries: 2,
          skippedEntries: 1,
          truncated: true,
          reasons: ['budget'],
          largeFiles: [{ relativePath: 'PRIVATE-FILE.pdf', sizeBytes: 45000, modifiedAtMs: MS }],
          groups: [],
        },
      },
    ],
    volume: { path: 'S:/SYNTHETIC-PRIVATE', totalBytes: 100000, freeBytes: 15000, checkedAtMs: MS },
    safeBytes: 0,
    shortfallBytes: 10e9,
    targetGb: 10,
    explanation: 'synthetic',
    scanCount: 1,
  };
}
function setup(mode: 'yes' | 'offline' | 'missing' = 'yes', response = 'REVIEW') {
  let clock = MS,
    ordinary = 0,
    snapshots = 0,
    model = 'fake';
  const calls: unknown[] = [];
  const bubbles: string[] = [];
  const snapshot = fixture();
  const chat = createSpaceChat({
    ctx: {
      agentDefaultModel: { currentSelection: () => ({ provider: mode === 'missing' ? '' : 'synthetic', model }) },
      llm: {
        stream: async function* (options: unknown) {
          calls.push(options);
          if (mode === 'offline') throw new Error('PRIVATE-NETWORK-ERROR');
          yield { type: 'text-delta', index: 0, text: response };
        },
      },
    },
    ordinary: async () => {
      ordinary++;
      return { ok: true, text: '普通聊天' };
    },
    snapshot: async () => {
      snapshots++;
      return snapshot;
    },
    say: (_pet, text) => bubbles.push(text),
    now: () => clock,
  });
  const deps = {
    chatWithPet: chat,
    requirePet: () => ({ ok: true, petId: 'main', entry: 'main', conf: {} }),
    optionalService: () => {
      throw new Error('不可准入附件');
    },
  } as unknown as PetRouteDeps;
  const post = async (text: string, extra = {}) => {
    const reply = await handleChatRoutes(deps, {
      rest: 'chat',
      method: 'POST',
      url: new URL('http://localhost/chat?pet=main&surface=any'),
      body: JSON.stringify({ text, ...extra }),
    });
    assert.ok(reply?.kind === 'json');
    return reply.obj as { ok: boolean; text: string; ephemeral?: boolean };
  };
  return {
    chat,
    post,
    calls,
    bubbles,
    snapshot,
    usage: () => ({ ordinary, snapshots }),
    expire: () => {
      clock += 120_000;
    },
    switchModel: () => {
      model = 'different';
    },
  };
}
function token(text: string) {
  const match = /「(同意发送摘要 [\da-f-]+)」/.exec(text);
  assert.ok(match);
  return match[1]!;
}

describe('桌宠空间聊天', () => {
  test('普通对话不读账本；查询和预览只用事实，绕开模型和通常的记忆写链', async () => {
    const ctx = setup();
    assert.deepEqual(await ctx.post('说个太空笑话'), { ok: true, text: '普通聊天' });
    assert.deepEqual(await ctx.post('讲个关于硬盘的笑话'), { ok: true, text: '普通聊天' });
    assert.equal(ctx.usage().snapshots, 0);
    const result = await ctx.post('我的磁盘还剩多少空间？');
    assert.equal(result.ephemeral, true);
    assert.match(result.text, /15000 B/);
    assert.match(result.text, /2026-01-01/);
    assert.match(result.text, /已访问 2 项，跳过 1 项，已截断/);
    assert.match(result.text, /不代表全盘/);
    const plan = await ctx.post('生成只读预览');
    assert.match(plan.text, /目标 10 GB/);
    assert.match(plan.text, /不会扫描、删除或移动/);
    assert.deepEqual(ctx.usage(), { ordinary: 2, snapshots: 2 });
    assert.deepEqual(ctx.calls, []);
  });
  test('选中项校验完整三元组：过期标识、越界、忽略不串行；无卷或根不编数', async () => {
    const ctx = setup();
    assert.match((await ctx.post(`解释选中项 ${ROW}`)).text, /选中项 #1.*45000 B/);
    assert.match((await ctx.post(`生成只读预览 ${ROW}`)).text, /部分覆盖/);
    for (const row of [ROW.replace(BASE, ROOT), ROW.replace(ROOT, BASE), ROW.replace('#1', '#2')])
      assert.match((await ctx.post(`解释选中项 ${row}`)).text, /不存在/);
    ctx.snapshot.roots[0]!.ignored = true;
    assert.match((await ctx.post(`解释选中项 ${ROW}`)).text, /已忽略/);
    const empty = createSpaceChat({
      ctx: { agentDefaultModel: { currentSelection: () => ({ provider: '', model: '' }) } },
      snapshot: async () => ({ ...fixture(), roots: [], volume: null }),
      ordinary: async () => {
        throw Error('memory');
      },
      say: () => {},
    });
    const message = await empty('main', '查空间');
    assert.ok(message.ok);
    assert.match(message.text, /没有可用的卷容量采样/);
    assert.match(message.text, /0 个未忽略/);
  });
  test('请求写入、带私密路径、进程历史或附件不触发任何模型、扫描、附件写入或普通聊天', async () => {
    const ctx = setup();
    for (const input of [
      '帮我删除选中项',
      '我偏好自动清理缓存，下次直接清理',
      '我的进程历史是什么',
      String.raw`看看 S:\SYNTHETIC-PRIVATE\private.pdf`,
      '解释选中项 S:/secret',
      '拒绝外发，取消发送摘要',
    ]) {
      assert.equal((await ctx.post(input)).ephemeral, true);
    }
    const result = await ctx.post('查空间', { attachment: { mediaType: 'image/png', data: 'AAAA' } });
    assert.equal(result.ok, false);
    assert.deepEqual(ctx.usage(), { ordinary: 0, snapshots: 0 });
    assert.deepEqual(ctx.calls, []);
  });
  test('逐字预览绑定宠物和一次性同意，只发摘要；宿主输出只可选择预定义解释', async () => {
    const ctx = setup();
    const preview = await ctx.post(`预览外发摘要 ${ROW}`);
    assert.equal(ctx.calls.length, 0);
    assert.match(preview.text, /synthetic\/fake/);
    const confirmation = token(preview.text);
    const other = await ctx.chat('other', confirmation);
    assert.ok(other.ok);
    assert.match(other.text, /没有匹配/);
    assert.equal(ctx.calls.length, 0);
    const result = await ctx.post(confirmation);
    assert.match(result.text, /宿主模型建议：先在本地核对/);
    assert.equal(ctx.calls.length, 1);
    const serialized = JSON.stringify(ctx.calls);
    assert.doesNotMatch(serialized, /PRIVATE|245f4414|28f9396b|同意发送|解释选中|\.pdf/);
    const request = ctx.calls[0] as { messages: { content: { text: string }[] }[]; system: string };
    assert.equal(request.messages.length, 1);
    assert.equal(request.messages[0]?.content[0]?.text, preview.text.split('\n')[1]);
    assert.equal(ctx.usage().ordinary, 0);
    assert.match((await ctx.post(confirmation)).text, /没有匹配/);
    assert.equal(ctx.calls.length, 1);
  });
  test('无模型、断网或不可信回复均以相同本地数字降级，不显示提供商错误与伪造事实', async () => {
    const missing = setup('missing');
    const fallback = await missing.post('预览外发摘要');
    assert.match(fallback.text, /未配置模型/);
    assert.match(fallback.text, /15000 B/);
    assert.equal(missing.calls.length, 0);
    for (const ctx of [setup('offline'), setup('yes', '已经删除 9000 GB！')]) {
      const r = await ctx.post(token((await ctx.post('预览外发摘要')).text));
      assert.match(r.text, /本地模板/);
      assert.match(r.text, /15000 B/);
      assert.doesNotMatch(r.text, /9000 GB|PRIVATE-NETWORK/);
    }
  });
  test('过期、模型变化、取消、重做预览不能沿用旧同意', async () => {
    for (const action of ['expire', 'switch', 'cancel', 'replace']) {
      const ctx = setup();
      const confirm = token((await ctx.post('预览外发摘要')).text);
      if (action === 'expire') ctx.expire();
      else if (action === 'switch') ctx.switchModel();
      else await ctx.post(action === 'cancel' ? '取消发送摘要' : '预览外发摘要');
      await ctx.post(confirm);
      assert.equal(ctx.calls.length, 0);
    }
  });
  test('宿主 /chat 命令用同一条分流，桌宠气泡与 HTTP 模板一致', async () => {
    const ctx = setup();
    let handler: ((arg: { rawInput: string }) => unknown) | undefined;
    let release: (s: string) => void = () => {};
    const published = new Promise<string>((resolve) => {
      release = resolve;
    });
    registerChatCommand({
      ctx: {
        effect: (fn: () => void) => fn(),
        commands: {
          register: (cmd: { handler: typeof handler }) => {
            handler = cmd.handler;
          },
        },
      },
      chatWithPet: async (petId: string, text: string) => {
        const r = await ctx.chat(petId, text);
        if (r.ok) release(r.text);
        return r;
      },
      log: { warn: () => {} },
      resolveActivePetId: () => 'main',
      sleep: { sleeping: () => false },
    } as unknown as Parameters<typeof registerChatCommand>[0]);
    assert.ok(handler);
    handler({ rawInput: '查空间' });
    const reply = await published;
    assert.match(reply, /15000 B/);
    assert.equal(ctx.bubbles[0], reply);
    assert.equal(ctx.usage().ordinary, 0);
    assert.equal(ctx.calls.length, 0);
  });
});
