/** 在已授权遍历中按可说明的扩展名与目录片段累计用途；不读内容，也不据此判断能否删除。 */
import { extname, sep } from 'node:path';
import { z } from 'zod';
const labels = {
  recording: '录屏',
  installer: '安装包',
  model: '模型文件',
  'virtual-disk': '虚拟磁盘',
  'dev-cache': '开发工具缓存',
  database: '数据库',
  video: '视频（用途未确认）',
  unknown: '用途未知',
} as const;
type Kind = keyof typeof labels;
/** 可持久化的观察结果；证据仅含规则匹配到的片段，不暴露完整文件名。 */
export const purposeSchema = z.object({
  kind: z.enum(['recording', 'installer', 'model', 'virtual-disk', 'dev-cache', 'database', 'video', 'unknown']),
  label: z.string().max(32),
  bytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  evidence: z.array(z.string().max(64)).max(4),
});
/** 按文件逻辑大小统计；一次遍历每份文件只归到一个用途。 */
export type SpacePurpose = z.infer<typeof purposeSchema>;
const BY_EXTENSION: Readonly<Record<string, Kind>> = {
  '.msi': 'installer',
  '.msix': 'installer',
  '.msixbundle': 'installer',
  '.pkg': 'installer',
  '.deb': 'installer',
  '.rpm': 'installer',
  '.apk': 'installer',
  '.gguf': 'model',
  '.safetensors': 'model',
  '.onnx': 'model',
  '.vhd': 'virtual-disk',
  '.vhdx': 'virtual-disk',
  '.vmdk': 'virtual-disk',
  '.qcow2': 'virtual-disk',
  '.vdi': 'virtual-disk',
  '.sqlite': 'database',
  '.sqlite3': 'database',
  '.mdb': 'database',
  '.accdb': 'database',
};
function classify(path: string): { kind: Kind; evidence: string } {
  const extension = extname(path).toLowerCase();
  const parts = path.toLowerCase().split(sep).slice(0, -1);
  const segments = '/' + parts.join('/') + '/';
  const cachePattern = [
    '/_cacache/',
    '/__pycache__/',
    '/.gradle/caches/',
    '/.nuget/packages/',
    '/pip/cache/',
    '/node_modules/.cache/',
  ].find((pattern) => segments.includes(pattern));
  if (cachePattern) return { kind: 'dev-cache', evidence: '目录特征：' + cachePattern };
  if (['.mkv', '.mp4', '.webm', '.mov', '.avi'].includes(extension)) {
    const capture = parts.find((part) =>
      ['recordings', 'screen recordings', 'captures', '录屏', '屏幕录制'].includes(part),
    );
    return capture
      ? { kind: 'recording', evidence: '录制目录 ' + capture + ' + ' + extension }
      : { kind: 'video', evidence: '扩展名 ' + extension };
  }
  const kind = BY_EXTENSION[extension] ?? 'unknown';
  return { kind, evidence: kind === 'unknown' ? '没有足够的扩展名或目录证据' : '扩展名 ' + extension };
}
/** 每类最多保存四条不同证据；不会保存与来源文件数成正比的路径列表。 */
export function collectPurpose(groups: Map<string, SpacePurpose>, path: string, bytes: number) {
  const { kind, evidence } = classify(path);
  let group = groups.get(kind);
  if (!group) {
    group = { kind, label: labels[kind], bytes: 0, fileCount: 0, evidence: [] };
    groups.set(kind, group);
  }
  group.bytes += bytes;
  group.fileCount++;
  if (group.evidence.length < 4 && !group.evidence.includes(evidence)) group.evidence.push(evidence);
}
