/** 验证 standalone 与宿主共用面板的临时答复：绕开历史接口，只在命中宠物上渲染。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { jsx } from 'react/jsx-runtime';
import type { ReactElement } from 'react';
import { createSendActions } from './actions.ts';
import { buildPanel } from './view.ts';
import type { ChatPanelRuntime } from './runtime.ts';
import type { PanelData, ChatPanelState } from './types.ts';

test('临时回复直接展示，不从记忆重拉，不出现在另一只宠物的窗口', async (t) => {
  const text = '本地账本：45000 B';
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    seen.push(String(url));
    return Response.json({ ok: true, ephemeral: true, text });
  });
  let done: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    done = resolve;
  });
  let panel = {
    draft: '查空间',
    petId: 'main',
    pets: [],
    messages: [],
    rounds: [],
    selected: [],
    orphans: [],
    pending: null,
    loading: false,
    busy: false,
    persona: '',
    error: '',
  } as unknown as ChatPanelState;
  let reloads = 0;
  createSendActions({
    read: () => panel,
    patch: (change: Partial<PanelData>) => {
      panel = { ...panel, ...change };
      if (change.busy === false) done();
    },
    fail: (error) => assert.fail(String(error)),
    reload: async () => {
      reloads++;
    },
  }).send();
  await finished;
  assert.deepEqual(panel.localReply, { petId: 'main', text });
  assert.equal(seen.length, 1);
  assert.equal(reloads, 0);
  const rt = { h: jsx, t: (key: string) => key } as unknown as ChatPanelRuntime;
  const render = (petId: string) => renderToStaticMarkup(buildPanel(rt, { ...panel, petId }) as ReactElement);
  assert.match(render('main'), /role="status"[^>]*>本地账本：45000 B/);
  assert.doesNotMatch(render('other'), /45000 B/);
});
