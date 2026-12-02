/** 将缓存视图投影为本地答复与可逐字预览的外发摘要；后者只由枚举和数值组成。 */
import type { SpaceSnapshot, SpaceFreshness } from '../../manager/space/snapshot.ts';
import type { SpaceSelection } from './space-chat-intent.ts';

/** 不依赖可扫描或执行的管家门面，时间、单位均沿用账本协议。 */
export type ChatSpaceSnapshot = Pick<SpaceSnapshot, 'roots' | 'volume' | 'safeBytes' | 'shortfallBytes' | 'targetGb'>;
const STATUS: Readonly<Record<SpaceFreshness, string>> = {
  fresh: '受观察且在有效期内',
  dirty: '目录已变更',
  expired: '已过期',
  offline: '离线',
  unwatched: '未受观察',
  partial: '部分覆盖',
  scanning: '更新中',
  ignored: '已忽略',
  empty: '无基线',
};
const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;
function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const unit = Math.min(UNITS.length - 1, Math.floor(Math.log2(value) / 10));
  return `${(value / 1024 ** unit).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${UNITS[unit]}（${value} B）`;
}
function stamp(ms: number): string {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '时间未知';
}
function coverage(root: ChatSpaceSnapshot['roots'][number]) {
  const measure = root.baseline;
  const mark = STATUS[root.freshness] ?? '新鲜度未知';
  return measure
    ? `${stamp(measure.checkedAtMs)}，${mark}；已访问 ${measure.visitedEntries} 项，跳过 ${measure.skippedEntries} 项，${measure.truncated ? '已截断' : '未截断'}。`
    : `尚无基线，${mark}。`;
}
const SELECTION_HINT = '请从空间页的大文件列表复制「解释选中项 根ID 基线ID #行号」；我不会按输入的路径查文件。';
const NO_WRITE = '这是只读预览，不会扫描、删除或移动文件。大文件并不等于可安全清理。';
/** 数字、时间和覆盖信息均来自同一份快照；没有来源时不推断全盘占用。 */
export function spaceFacts(
  snapshot: ChatSpaceSnapshot,
  kind: 'status' | 'preview' | 'selection' | 'share',
  selection?: SpaceSelection,
): { text: string; summary?: string } {
  const roots = snapshot.roots.filter((root) => !root.ignored);
  if (selection) {
    const root = roots.find((one) => one.rootId === selection.rootId);
    const baseline = root?.baseline;
    if (!root || !baseline || baseline.baselineId !== selection.baselineId || !baseline.largeFiles[selection.index])
      return { text: '该根已忽略、基线已更换或行号不存在。' + SELECTION_HINT };
    const row = baseline.largeFiles[selection.index]!;
    const text = `选中项 #${selection.index + 1}：账本记录大小 ${bytes(row.sizeBytes)}，最后修改 ${stamp(row.modifiedAtMs)}。\n来源：所选根的本地缓存基线，${coverage(root)}\n${NO_WRITE}`;
    return {
      text,
      summary: `所选缓存项大小=${row.sizeBytes} B；基线有效=${root.freshness === 'fresh' ? '是' : '否'}；基线截断=${baseline.truncated ? '是' : '否'}。`,
    };
  }
  if (kind === 'selection') return { text: SELECTION_HINT };
  const { volume } = snapshot;
  const volumeLine = volume
    ? `卷容量 ${bytes(volume.totalBytes)}，剩余 ${bytes(volume.freeBytes)}。来源：卷容量采样 ${stamp(volume.checkedAtMs)}。`
    : '没有可用的卷容量采样，无法报告剩余空间。';
  const rootLines = roots.map(
    (root, index) =>
      `根 ${index + 1}：${root.baseline ? `已记录 ${bytes(root.baseline.totalBytes)}；${root.deltaBytes === null ? '无可比变化量' : `与上期相比 ${root.deltaBytes >= 0 ? '+' : '−'}${bytes(Math.abs(root.deltaBytes))}`}；` : ''}${coverage(root)}`,
  );
  const covered = `覆盖：${roots.length} 个未忽略的授权根（${snapshot.roots.length - roots.length} 个已忽略）；基线不代表全盘。`;
  const review = roots.some((root) => root.freshness !== 'fresh')
    ? '先核对过期、未覆盖或不完整的根；需要更新时，在空间页手动选择该根。'
    : roots.length
      ? '逐项核对大文件用途；目录占用不能直接计入可释放空间。'
      : '目前没有纳入覆盖的根，无法列出可复核条目。';
  const plan = `只读预览：目标 ${snapshot.targetGb} GB，已证实可安全释放 ${bytes(snapshot.safeBytes)}，目标缺口 ${bytes(snapshot.shortfallBytes)}。
建议：${review}
${NO_WRITE}`;
  const text = [
    volumeLine,
    covered,
    ...rootLines,
    ...(kind === 'preview' ? [plan] : []),
    '可在空间页选择一项复制解释指令，或输入「生成只读预览」。',
  ].join('\n');
  const summary = `有基线的授权根=${roots.filter((root) => root.baseline !== null).length}；新鲜基线=${roots.filter((root) => root.freshness === 'fresh').length}；安全候选=${snapshot.safeBytes} B；目标缺口=${snapshot.shortfallBytes} B。`;
  return { text, summary };
}
