/** 隔离 DOM 与请求适配器，验证管家入口的懒加载和本地文件行预览。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { managerScript } from './manager.ts';

class ViewNode {
  tag: string;
  props: Record<string, unknown>;
  children: ViewNode[];
  value: string;
  constructor(tag: string, props: Record<string, unknown> | null = {}, children: ViewNode[] = []) {
    this.tag = tag;
    this.props = props ?? {};
    this.children = children;
    this.value = String(props?.value ?? '');
  }
  append(...more: ViewNode[]) {
    this.children.push(...more);
  }
  replaceChildren() {
    this.children = [];
  }
  inspect(): string[] {
    return [String(this.props.text ?? ''), ...this.children.flatMap((k) => k.inspect())];
  }
}
function page() {
  const root = new ViewNode('div');
  const requests: string[] = [];
  const snapshot = {
    volume: { path: 'Z:/', totalBytes: 8e9, freeBytes: 2e9, checkedAtMs: 1e6 },
    targetGb: 1,
    safeBytes: 0,
    shortfallBytes: 1e9,
    explanation: '元数据不是可释放收益。',
    roots: [
      {
        rootId: 'root-id',
        rootDir: 'Z:/private',
        freshness: 'offline',
        ignored: false,
        deltaBytes: null,
        explanation: '首次基线',
        expiresAtMs: 1e6 + 1000,
        baseline: {
          baselineId: 'baseline-id',
          startedAtMs: 1e6,
          checkedAtMs: 1e6,
          totalBytes: 42,
          fileCount: 1,
          directoryCount: 1,
          skippedEntries: 0,
          visitedEntries: 1,
          truncated: false,
          reasons: [],
          largeFiles: [{ relativePath: '演示.txt', sizeBytes: 42, modifiedAtMs: 1e6 }],
        },
      },
    ],
  };
  const ctx = vm.createContext({
    byId: () => root,
    make: (tag: string, props: Record<string, unknown> | null, kids: ViewNode[]) => new ViewNode(tag, props, kids),
    setStatus: () => {},
    callApi: async (method: string, path: string) => {
      requests.push(method + ' ' + path);
      return { ok: true, snapshot };
    },
  });
  vm.runInContext(managerScript(), ctx);
  return { root, requests, run: (script: string) => vm.runInContext(script, ctx) };
}

test('首页连开十次，浏览器只请求轻量快照，无系统或扫描请求', async () => {
  const ui = page();
  for (let count = 0; count < 10; count++) await ui.run('ensureManagerLoaded()');
  assert.deepEqual(ui.requests, Array(10).fill('GET /manager/space'));
  const texts = ui.root.inspect();
  assert.ok(texts.some((text) => text.includes('2 GB 可用')));
  assert.ok(texts.includes('已证实释放 0 GB · 还差 1 GB'));
  assert.ok(texts.includes('离线期间未观察'));
  assert.ok(texts.includes('解释选中项 root-id baseline-id #1'));
  assert.ok(texts.some((text) => text.includes('解释 / 只读预览')));
});
test('仅选中体检标签才请求监控与健康，首次以外重复切换不重采', async () => {
  const ui = page();
  await ui.run('ensureManagerLoaded()');
  ui.run('renderManagerMonitorTab=()=>{};selectManagerTab("monitor")');
  await new Promise<void>((done) => setImmediate(done));
  assert.deepEqual(ui.requests.slice(1), ['GET /manager/config', 'GET /manager/health', 'GET /manager/monitor']);
  ui.run('selectManagerTab("monitor")');
  assert.equal(ui.requests.length, 4);
});

test('归档交互：选择榜单行只展示目标表单，先预览，再由独立确认动作提交固定令牌', async () => {
  const ui = page();
  await ui.run('ensureManagerLoaded()');
  ui.run(
    `const archiveTrace=[];const originalApi=callApi;callApi=async (method,path,body)=>{if(!path.includes('/archive/'))return originalApi(method,path,body);archiveTrace.push({method,path,body});return path.endsWith('/preview')?{ok:true,preview:{previewId:'token',bytes:42,freeBytes:1000000000,reserveBytes:67108864,expiresAtMs:1000000,destinationRootDir:'Z:/target',destinationName:'演示.txt',crossVolume:true}}:{ok:true,receipt:{message:'已校验归档副本，原件保留。',destinationRootDir:'Z:/target',destinationName:'演示.txt',copiedBytes:42,sha256:'digest'}};};mgrArchiveSelect(mgrSpace.snapshot.roots[0],1,'演示.txt');`,
  );
  assert.ok(ui.root.inspect().includes('归档到另一个目录'));
  assert.equal(ui.run('archiveTrace.length'), 0);
  await ui.run(`mgrArchive.destination='to-id';mgrArchiveAction('preview')`);
  assert.equal(ui.run('archiveTrace.length'), 1);
  assert.ok(ui.root.inspect().includes('确认创建并校验副本'));
  assert.ok(ui.root.inspect().some((text) => text.includes('源卷收益 0 B')));
  await ui.run(`mgrArchiveAction('execute')`);
  const trace = JSON.parse(ui.run('JSON.stringify(archiveTrace)'));
  assert.deepEqual(trace, [
    {
      method: 'POST',
      path: '/manager/space/archive/preview',
      body: { rootId: 'root-id', baselineId: 'baseline-id', row: 1, destinationRootId: 'to-id' },
    },
    { method: 'POST', path: '/manager/space/archive/execute', body: { previewId: 'token', confirmed: true } },
  ]);
  assert.ok(ui.root.inspect().includes('已校验归档副本，原件保留。'));
});

test('大文件入口只预填当前已授权根，未知/已忽略 ID 不跳转、不执行查询', async () => {
  const ui = page();
  await ui.run('ensureManagerLoaded()');
  ui.run(
    `const jumps=[];selectManagerTab=id=>jumps.push(id);mgrSpaceOpenDiscovery('invalid');mgrSpaceOpenDiscovery('root-id');mgrSpace.snapshot.roots[0].ignored=true;mgrSpaceOpenDiscovery('root-id')`,
  );
  assert.equal(ui.run('mgrState.searchDir'), 'Z:/private');
  assert.deepEqual(JSON.parse(ui.run('JSON.stringify(jumps)')), ['organizer']);
  assert.deepEqual(ui.requests, ['GET /manager/space']);
});
