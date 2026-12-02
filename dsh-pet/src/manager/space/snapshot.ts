/** 将缓存证据转为本地解释；只有覆盖范围可比时才计算上次测量以来的净变动。 */
import type { SpacePurpose } from './purpose.ts';
import type { VolumeSummary, VolumeCapacity } from './volumes.ts';
import { SPACE_LIMITS, type SpaceBaseline, type SpaceRoot } from './ledger.ts';

/** fresh 只表示在缓存有效期内且未收到变更通知，不证明底层文件恒定不变。 */
export type SpaceFreshness =
  'fresh' | 'dirty' | 'expired' | 'offline' | 'unwatched' | 'partial' | 'scanning' | 'ignored' | 'empty';
/** 授权根快照包含历史测量时间、相对榜单与比较区间。 */
export interface SpaceSnapshot {
  readonly roots: readonly (SpaceRoot & {
    freshness: SpaceFreshness;
    expiresAtMs: number | null;
    purposes: readonly SpacePurpose[];
    volumeId: string | null;
  })[];
  readonly volume: VolumeCapacity | null;
  readonly selectedVolumeId: string;
  readonly volumes: readonly VolumeSummary[];
  readonly verifiedFreedBytes: number;
  readonly potentialBytes: number | null;
  readonly recentGrowth: readonly { rootId: string; fromMs: number; toMs: number; deltaBytes: number }[];
  readonly targetGb: number;
  readonly safeBytes: number;
  readonly shortfallBytes: number;
  readonly explanation: string;
  /** 当前进程实际开始的遍历次数，不包含卷容量查询。 */
  readonly scanCount: number;
}
/** 目录统计的是文件逻辑长度；占用的变化不是清理承诺。 */
export function compareSpace(
  previous: SpaceBaseline | null,
  current: SpaceBaseline,
): Pick<SpaceRoot, 'deltaBytes' | 'explanation'> {
  if (previous && (!previous.directoryId || !current.directoryId || previous.directoryId !== current.directoryId))
    return { deltaBytes: null, explanation: '目录或所属卷身份变化，不能跨目录或跨卷比较两次基线。' };
  if (current.truncated || current.skippedEntries || previous?.truncated || previous?.skippedEntries)
    return { deltaBytes: null, explanation: '覆盖不完整；只报告已观察到的占用，不推算整个目录的增长。' };
  if (!previous) return { deltaBytes: null, explanation: '首次基线，尚无上一期可比较。' };
  const deltaBytes = current.totalBytes - previous.totalBytes;
  // 榜单未满时缺席可确定为 0；满榜时不把未知的小分组当作没有占用。
  const groups = new Set([...previous.groups, ...current.groups].map((group) => group.name));
  function observedBytes(baseline: SpaceBaseline, name: string) {
    return (
      baseline.groups.find((group) => group.name === name)?.bytes ??
      (baseline.groups.length < SPACE_LIMITS.top ? 0 : null)
    );
  }
  let largest: { name: string; delta: number } | null = null;
  for (const name of groups) {
    const before = observedBytes(previous, name);
    const after = observedBytes(current, name);
    if (before === null || after === null || before === after) continue;
    const delta = after - before;
    if (!largest || Math.abs(delta) > Math.abs(largest.delta)) largest = { name, delta };
  }
  const since = new Date(previous.checkedAtMs).toISOString();
  return {
    deltaBytes,
    explanation:
      `与 ${since} 相比，目录文件逻辑大小${deltaBytes === 0 ? '未变' : deltaBytes > 0 ? '增加 ' + deltaBytes + ' B' : '减少 ' + Math.abs(deltaBytes) + ' B'}。` +
      (largest ? `可核实的分组中，${largest.name} 变化 ${largest.delta > 0 ? '+' : ''}${largest.delta} B。` : ''),
  };
}
