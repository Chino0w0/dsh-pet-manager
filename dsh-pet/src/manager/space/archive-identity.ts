/** 归档身份取自内核文件编号；文件的内容版本还需大小及纳秒时间，目录不绑定易变化的 mtime。 */
import type { BigIntStats } from 'node:fs';
/** 区分同路径下被替换的文件和目标目录，避免字符串路径充当身份。 */
export function nodeIdentity(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}
/** 建立基线时只保存元数据版本；内容校验仅在确认复制后进行。 */
export function fileRevision(stat: BigIntStats) {
  return `${nodeIdentity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}
