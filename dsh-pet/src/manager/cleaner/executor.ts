/**
 * 每个管家实例持有一份当前扫描与一个短期预演；重扫、更新审查约束均使旧计划失效。
 * 执行只消费服务端清单，文件身份、保留副本、当前护栏在回收前重新检查。
 * 真正的回收必须交给可按身份执行的适配器，本模块不提供路径删除退路。
 */
import { randomUUID } from 'node:crypto';
import { readFileIdentity, type FileIdentity } from '../discovery/metadata.ts';
import { cleanupPathKey, isCleanupEligible, sameCleanupIdentity } from './cleanup-policy.ts';
import { filterBucketItemsByAge } from './hotspots.ts';
import type {
  AiCleanupPlan,
  CleanupConfirmation,
  CleanupExecutionItem,
  CleanupExecutionResult,
  CleanupHotspotIndex,
  CleanupPreview,
  CleanupSelection,
  JunkItem,
  JunkScanReport,
} from './types.ts';

const PLAN_TTL_MS = 5 * 60_000;

interface ScanSnapshot {
  readonly scanId: string;
  readonly byPath: Map<string, JunkItem>;
  readonly hotspots: CleanupHotspotIndex;
  readonly keepers: Map<string, JunkItem>;
  readonly denied: Set<string>;
}

/** 每次回收由适配器验证同一身份；不支持时应返回失败而非按路径删除。 */
interface CleanupExecutorDeps {
  readonly action: 'recycle' | 'quarantine';
  readonly now?: () => number;
  readonly inspect?: typeof readFileIdentity;
  readonly isProtectedPath: (target: string) => boolean;
  readonly maxItems: () => number;
  readonly recycle: (
    target: string,
    expected: FileIdentity,
    isCurrent: () => boolean,
    keeper?: { path: string; identity: FileIdentity },
  ) => Promise<{ ok: boolean; receiptId?: string; message?: string }>;
}

/** 在丢失或混入旧快照时拒绝整次请求。 */
function invalidPlan(): never {
  throw new TypeError('扫描或预演无效、过期或已使用，请重新预演。');
}

/** 只收录当前扫描中的路径，未知路径绝不拿去做文件系统探测。 */
function selectItems(scan: ScanSnapshot, selection: CleanupSelection, nowMs: number) {
  const selected = new Map<string, JunkItem>();
  let skipped = 0;
  for (const target of selection.paths ?? []) {
    const key = cleanupPathKey(target);
    const item = scan.byPath.get(key);
    if (item) selected.set(key, item);
    else skipped++;
  }
  for (const id of new Set(selection.bucketIds ?? [])) {
    const bucket = scan.hotspots.bucketItems.get(id);
    if (!bucket) {
      skipped++;
      continue;
    }
    const filtered = filterBucketItemsByAge(bucket, selection.bucketAgeFilters?.[id] ?? 'all', nowMs);
    for (const raw of filtered) {
      const key = cleanupPathKey(raw.path);
      const item = scan.byPath.get(key);
      if (item) selected.set(key, item);
    }
    skipped += bucket.length - filtered.length;
  }
  return {
    selected: [...selected.values()].sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path)),
    skipped,
  };
}

/** 创建隔离于其他实例、重启即失效的清理会话。 */
export function createCleanupSession(deps: CleanupExecutorDeps) {
  const now = deps.now ?? Date.now;
  const inspect = deps.inspect ?? readFileIdentity;
  let generation = '';
  let snapshot: ScanSnapshot | undefined;
  let active: { preview: CleanupPreview; items: JunkItem[]; version: number } | undefined;
  let version = 0;
  let busy = false;
  async function unchanged(item: JunkItem) {
    if (!item.identity || deps.isProtectedPath(item.path)) return false;
    try {
      return sameCleanupIdentity(item.identity, await inspect(item.path));
    } catch {
      return false;
    }
  }
  async function permitted(item: JunkItem, scan: ScanSnapshot) {
    const key = cleanupPathKey(item.path);
    if (scan.denied.has(key) || !isCleanupEligible(item, now())) return false;
    const keeper = scan.keepers.get(key);
    if (keeper && (cleanupPathKey(keeper.path) === key || !(await unchanged(keeper)))) return false;
    return unchanged(item);
  }
  return {
    beginScan() {
      generation = randomUUID();
      snapshot = undefined;
      active = undefined;
      version++;
      return generation;
    },
    publish(scanId: string, report: JunkScanReport, hotspots: CleanupHotspotIndex) {
      if (scanId !== generation) invalidPlan();
      const byPath = new Map<string, JunkItem>();
      for (const item of report.items) {
        const key = cleanupPathKey(item.path);
        if (!byPath.has(key) || isCleanupEligible(item, now())) byPath.set(key, item);
      }
      const keepers = new Map<string, JunkItem>();
      for (const group of report.duplicateGroups) {
        const keeper = group.files[0];
        if (keeper) for (const item of group.files) keepers.set(cleanupPathKey(item.path), keeper);
      }
      snapshot = { scanId, hotspots, byPath, keepers, denied: new Set() };
    },
    restrict(advice: AiCleanupPlan) {
      if (!snapshot) return;
      active = undefined;
      version++;
      // 负面判定只累加：后来的模型答复不能撤销本次扫描已知的单项或整桶禁令。
      for (const item of advice.items) if (item.risk !== 'safe') snapshot.denied.add(cleanupPathKey(item.path));
      for (const bucket of advice.buckets ?? []) {
        const items = snapshot.hotspots.bucketItems.get(bucket.bucketId) ?? [];
        const allowed = new Set(filterBucketItemsByAge(items, bucket.ageFilter, now()));
        for (const item of items)
          if (bucket.risk !== 'safe' || !allowed.has(item)) snapshot.denied.add(cleanupPathKey(item.path));
      }
    },
    async preview(selection: CleanupSelection, signal?: AbortSignal): Promise<CleanupPreview> {
      const scan = snapshot;
      if (!scan || scan.scanId !== selection.scanId || busy) invalidPlan();
      active = undefined;
      const own = ++version;
      const { selected, skipped } = selectItems(scan, selection, now());
      const items: JunkItem[] = [];
      let skippedCount = skipped,
        truncatedRemainingCount = 0;
      for (const item of selected) {
        if (generation !== scan.scanId || own !== version || signal?.aborted) invalidPlan();
        if (!(await permitted(item, scan))) skippedCount++;
        else if (items.length >= deps.maxItems()) truncatedRemainingCount++;
        else items.push(item);
      }
      if (generation !== scan.scanId || own !== version || signal?.aborted) invalidPlan();
      const preview = {
        action: deps.action,
        scanId: scan.scanId,
        planId: randomUUID(),
        expiresAtMs: now() + PLAN_TTL_MS,
        candidates: items.map(({ path, sizeBytes }) => ({ path, sizeBytes })),
        candidateBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
        skippedCount,
        truncatedRemainingCount,
      };
      active = { preview, items, version: own };
      return structuredClone(preview);
    },
    /** 当前有效预演的文件大小按卷汇总；不重新探测文件，也不表示磁盘空间已经释放。 */
    potentialByDevice(): ReadonlyMap<string, number> {
      const sums = new Map<string, number>(),
        seen = new Set<string>();
      if (
        !active ||
        active.version !== version ||
        active.preview.scanId !== generation ||
        now() >= active.preview.expiresAtMs ||
        active.items.length > deps.maxItems()
      )
        return sums;
      for (const item of active.items) {
        if (!item.identity || deps.isProtectedPath(item.path)) continue;
        const { dev, ino, sizeBytes } = item.identity,
          key = dev + ':' + ino;
        if (seen.has(key)) continue;
        seen.add(key);
        sums.set(dev, (sums.get(dev) ?? 0) + sizeBytes);
      }
      return sums;
    },
    async execute(confirmation: CleanupConfirmation, signal?: AbortSignal): Promise<CleanupExecutionResult> {
      const plan = active,
        scan = snapshot;
      if (
        !plan ||
        !scan ||
        busy ||
        (confirmation.action ?? 'recycle') !== deps.action ||
        confirmation.confirmed !== true ||
        scan.scanId !== confirmation.scanId ||
        plan.preview.planId !== confirmation.planId ||
        now() >= plan.preview.expiresAtMs
      )
        invalidPlan();
      active = undefined;
      busy = true;
      const isCurrent = () =>
        !signal?.aborted &&
        version === plan.version &&
        now() < plan.preview.expiresAtMs &&
        plan.items.length <= deps.maxItems();
      const items: CleanupExecutionItem[] = [];
      try {
        for (const item of plan.items) {
          if (!isCurrent() || !(await permitted(item, scan)) || !isCurrent()) {
            items.push({
              path: item.path,
              status: 'skipped',
              recycledBytes: 0,
              message: '文件、保留副本、计划或保护范围已变化',
            });
            continue;
          }
          try {
            const keeper = scan.keepers.get(cleanupPathKey(item.path));
            const outcome = await deps.recycle(
              item.path,
              item.identity!,
              () => isCurrent() && !deps.isProtectedPath(item.path),
              keeper?.identity ? { path: keeper.path, identity: keeper.identity } : undefined,
            );
            items.push(
              outcome.ok
                ? deps.action === 'quarantine'
                  ? { path: item.path, status: 'quarantined', recycledBytes: 0, receiptId: outcome.receiptId }
                  : { path: item.path, status: 'recycled', recycledBytes: item.sizeBytes }
                : { path: item.path, status: 'failed', recycledBytes: 0, message: outcome.message ?? '回收站拒绝操作' },
            );
          } catch {
            items.push({
              path: item.path,
              status: 'failed',
              recycledBytes: 0,
              message:
                deps.action === 'quarantine'
                  ? '隔离失败或未确认完成，请核对原位置与回执，未尝试永久删除'
                  : '回收失败，未尝试永久删除',
            });
          }
        }
      } finally {
        busy = false;
      }
      const errors = items
        .filter((item) => item.status === 'failed')
        .map((item) => ({ path: item.path, message: item.message! }));
      return {
        quarantinedBytes: items.reduce(
          (sum, item, index) => sum + (item.status === 'quarantined' ? plan.items[index].sizeBytes : 0),
          0,
        ),
        succeededCount: items.filter((item) => item.status === 'recycled' || item.status === 'quarantined').length,
        skippedCount: items.filter((item) => item.status === 'skipped').length,
        failedCount: errors.length,
        recycledBytes: items.reduce((sum, item) => sum + item.recycledBytes, 0),
        items,
        errors,
      };
    },
  };
}
