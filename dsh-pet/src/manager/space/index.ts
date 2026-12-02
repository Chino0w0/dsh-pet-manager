/**
 * 空间服务：把显式授权、有限遍历、按根失效与本地账本装配在一起。
 * 快照不会启动遍历或监听。监听仅在主动扫描时建立；重启期间的空窗不可视为新鲜。
 * 释放时终止扫描并解除所有监听，未完成的扫描不会覆盖历史基线。
 * @module dsh-pet/src/manager/space
 */
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createVolumeView, rootVolumeId, type VolumeCapacity } from './volumes.ts';
import { createArchiveService } from './archive.ts';
import { SpaceLedger, SPACE_LIMITS, type SpaceRoot } from './ledger.ts';
import { compareSpace, type SpaceFreshness, type SpaceSnapshot } from './snapshot.ts';
import { checkSpaceRoot, samePath, scanSpaceRoot, SpaceInputError } from './traverse.ts';
export type { SpaceSnapshot } from './snapshot.ts';

function subscribeDirectory(path: string, change: (changedPath?: string) => void, failed: () => void) {
  const handle = watch(path, { persistent: false }, (event, name) =>
    change(event === 'change' && name ? join(path, name) : undefined),
  );
  handle.on('error', failed);
  return () => handle.close();
}
/** 依赖仅用于替换本机介质与时钟；不提供任意搜索入口。 */
export interface SpaceOptions {
  readonly ledgerPath: string;
  readonly protect?: (path: string) => boolean;
  readonly now?: () => number;
  readonly subscribe?: typeof subscribeDirectory;
  readonly scan?: typeof scanSpaceRoot;
  readonly volume?: (path: string, now: () => number) => Promise<VolumeCapacity>;
  readonly potentialByDevice?: () => ReadonlyMap<string, number>;
}
type Observation = { dirty: boolean; reliable: boolean; stops: (() => void)[] };
function containsPath(parent: string, child: string) {
  const suffix = relative(parent, child);
  return suffix === '' || (!suffix.startsWith('..' + sep) && suffix !== '..' && !isAbsolute(suffix));
}
/** 提供空间页与聊天共用的只读快照，授权与变更通过独立方法显式执行。 */
export function createSpaceService(options: SpaceOptions) {
  const ledger = new SpaceLedger(options.ledgerPath);
  const now = options.now ?? Date.now;
  const readVolumes = createVolumeView(resolve(options.ledgerPath), now, options.volume);
  const sessions = new Map<string, Observation>();
  const active = new Map<string, AbortController>();
  let scanCount = 0,
    disposed = false;
  const protect = (path: string) => samePath(path, options.ledgerPath) || Boolean(options.protect?.(path));
  function requireLive() {
    if (disposed) throw new SpaceInputError('空间服务已关闭。');
  }
  function getRoot(id: string) {
    requireLive();
    const root = ledger.read().roots.find((entry) => entry.rootId === id);
    if (!root) throw new SpaceInputError('未找到已授权的目录。');
    return root;
  }
  function update(root: SpaceRoot) {
    const state = ledger.read();
    ledger.write({ ...state, roots: [...state.roots.filter((entry) => entry.rootId !== root.rootId), root] });
  }
  function stopWatching(id: string) {
    const session = sessions.get(id);
    sessions.delete(id);
    for (const stop of session?.stops ?? []) stop();
  }
  function freshness(root: SpaceRoot): SpaceFreshness {
    if (root.ignored) return 'ignored';
    if (active.has(root.rootId)) return 'scanning';
    if (!root.baseline) return 'empty';
    const observation = sessions.get(root.rootId);
    if (!observation) return 'offline';
    if (observation.dirty) return 'dirty';
    if (root.baseline.truncated || root.baseline.skippedEntries) return 'partial';
    if (!observation.reliable) return 'unwatched';
    const age = now() - root.baseline.checkedAtMs;
    return age >= 0 && age < SPACE_LIMITS.ttlMs ? 'fresh' : 'expired';
  }
  async function snapshot(volumeId?: string): Promise<SpaceSnapshot> {
    requireLive();
    const state = ledger.read();
    const { defaultId, volumes } = await readVolumes(state.roots, options.potentialByDevice?.() ?? new Map());
    const view = volumes.find((v) => v.volumeId === (volumeId ?? defaultId));
    if (!view) throw new SpaceInputError('未知卷，仅支持账本和已授权目录所属卷。');
    const targetGb = state.volumeTargets?.[view.volumeId] ?? (view.volumeId === defaultId ? state.targetGb : 0);
    const roots = state.roots.map((root) => ({
      ...structuredClone(root),
      volumeId: rootVolumeId(root),
      purposes: structuredClone(root.baseline?.purposes ?? []),
      freshness: freshness(root),
      expiresAtMs: root.baseline ? root.baseline.checkedAtMs + SPACE_LIMITS.ttlMs : null,
    }));
    const recentGrowth = roots
      .flatMap((root) =>
        root.volumeId === view.volumeId &&
        !root.ignored &&
        root.previousCheckedAtMs !== undefined &&
        root.baseline &&
        root.deltaBytes !== null &&
        root.deltaBytes > 0
          ? [
              {
                rootId: root.rootId,
                fromMs: root.previousCheckedAtMs,
                toMs: root.baseline.checkedAtMs,
                deltaBytes: root.deltaBytes,
              },
            ]
          : [],
      )
      .sort((a, b) => b.deltaBytes - a.deltaBytes || b.toMs - a.toMs);
    return {
      volume: view.capacity ? { ...view.capacity } : null,
      volumes: structuredClone(volumes),
      selectedVolumeId: view.volumeId,
      roots,
      targetGb,
      safeBytes: view.verifiedFreedBytes,
      verifiedFreedBytes: view.verifiedFreedBytes,
      potentialBytes: view.potentialBytes,
      shortfallBytes: Math.max(0, Math.round(targetGb * 1e9) - view.verifiedFreedBytes),
      explanation: '目录大小不是垃圾。条件估算仅为已核验候选的逻辑大小；隔离、归档本身不释放源卷空间。',
      recentGrowth,
      scanCount,
    };
  }
  async function measure(id: string, signal?: AbortSignal) {
    const root = getRoot(id);
    if (root.ignored || active.size) throw new SpaceInputError('请先恢复关注，或等待正在进行的扫描。');
    const controller = new AbortController();
    active.set(id, controller);
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    stopWatching(id);
    const observation: Observation = { dirty: false, reliable: true, stops: [] };
    sessions.set(id, observation);
    const pending = new Set<string>();
    let measuring = true;
    try {
      combined.throwIfAborted();
      await checkSpaceRoot(root.rootDir, protect);
      combined.throwIfAborted();
      scanCount++;
      const baseline = await (options.scan ?? scanSpaceRoot)(root.rootDir, {
        signal: combined,
        protect,
        now,
        observe(path) {
          try {
            observation.stops.push(
              (options.subscribe ?? subscribeDirectory)(
                path,
                (changedPath) => {
                  if (measuring && changedPath && pending.size < SPACE_LIMITS.directories) pending.add(changedPath);
                  else observation.dirty = true;
                },
                () => {
                  observation.reliable = false;
                },
              ),
            );
            // Windows 首次访问子目录可能通知父监听器其元数据变化。本次尚未读过该子目录，
            // 现在已订阅且将完整测量；不能因此忽略已读文件、重命名或不明事件。
            pending.delete(path);
          } catch {
            observation.reliable = false;
          }
        },
      });
      combined.throwIfAborted();
      measuring = false;
      if (pending.size) observation.dirty = true;
      update({
        ...getRoot(id),
        previousCheckedAtMs: root.baseline?.checkedAtMs,
        baseline,
        ...compareSpace(root.baseline, baseline),
      });
    } catch (error) {
      stopWatching(id);
      if (combined.aborted) throw new SpaceInputError('扫描已取消，未替换历史基线。');
      throw error;
    } finally {
      active.delete(id);
    }
  }
  const archive = createArchiveService({
    now,
    protect,
    root(id) {
      const root = getRoot(id);
      return { ...root, freshness: freshness(root) };
    },
  });
  return {
    archive,
    snapshot,
    async baseline(rootDir: string, authorized: boolean, signal?: AbortSignal) {
      requireLive();
      if (authorized !== true) throw new SpaceInputError('建立基线需要明确授权。');
      const path = await checkSpaceRoot(rootDir, protect);
      requireLive();
      signal?.throwIfAborted();
      if (containsPath(path, options.ledgerPath)) throw new SpaceInputError('请选择不包含本地账本的目录。');
      const roots = ledger.read().roots;
      const existing = roots.find((root) => samePath(root.rootDir, path));
      if (active.size) throw new SpaceInputError('已有扫描正在进行。');
      if (
        !existing &&
        (roots.length >= SPACE_LIMITS.roots ||
          roots.some((root) => containsPath(root.rootDir, path) || containsPath(path, root.rootDir)))
      )
        throw new SpaceInputError('目录数已达上限，或与已有授权目录重叠。');
      const root = existing ?? {
        rootId: randomUUID(),
        rootDir: path,
        ignored: false,
        baseline: null,
        deltaBytes: null,
        explanation: '尚无已完成的基线。',
      };
      if (!existing) update(root);
      await measure(root.rootId, signal);
      return snapshot();
    },
    async refresh(rootId: string, signal?: AbortSignal) {
      const root = getRoot(rootId);
      if (freshness(root) !== 'fresh') await measure(rootId, signal);
      return snapshot();
    },
    async cancel(rootId: string) {
      getRoot(rootId);
      active.get(rootId)?.abort();
      return snapshot();
    },
    async ignore(rootId: string, ignored: boolean) {
      const root = getRoot(rootId);
      update({ ...root, ignored });
      if (ignored) {
        active.get(rootId)?.abort();
        stopWatching(rootId);
      }
      return snapshot();
    },
    async target(targetGb: number, volumeId?: string) {
      requireLive();
      if (!Number.isFinite(targetGb) || targetGb < 0 || targetGb > 1e6)
        throw new SpaceInputError('请输入 0 到 1000000 GB 的释放目标。');
      const { defaultId, volumes } = await readVolumes(ledger.read().roots, new Map());
      requireLive();
      const id = volumeId ?? defaultId;
      if (!volumes.some((view) => view.volumeId === id)) throw new SpaceInputError('不能为未知卷设置目标。');
      const state = ledger.read();
      ledger.write({
        ...state,
        targetGb: id === defaultId ? targetGb : state.targetGb,
        volumeTargets: { ...state.volumeTargets, [id]: targetGb },
      });
      return snapshot(id);
    },
    dispose() {
      disposed = true;
      archive.dispose();
      for (const task of active.values()) task.abort();
      for (const id of sessions.keys()) stopWatching(id);
    },
  };
}
/** 管家以命名子服务暴露账本，不将目录遍历注册为模型工具。 */
export type ManagerSpace = ReturnType<typeof createSpaceService>;
