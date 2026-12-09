/** 本地空间对话的显式意图；只解析快照标识，不把输入解释为系统命令或路径。 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROW = new RegExp(String.raw`^(${UUID})\s+(${UUID})\s+#([1-9][0-9]{0,5})$`, 'i');
const CONFIRM = new RegExp(String.raw`^同意发送摘要\s+(${UUID})$`, 'i');
const LOCAL_ID = new RegExp(UUID, 'i');
const SPACE_TOPIC =
  /磁盘|硬盘|[a-z]盘|存储空间|可用空间|剩余空间|空间(?:占用|还剩|用了|去向|变化|增长|账本|怎么(?:少|满|不够)|(?:突然|变|越来越)(?:少|小|满)|去哪)|空间[都又]?被.{0,12}占|(?:这|哪|那个)(?:个)?文件(?:能删|占多少|多大)|(?:剩|还剩)(?:余|下|多少)(?:磁盘|可用)?空间|腾出.{0,12}(?:[gGtT][bB]?|空间)|(?:查|看|腾出|释放|清理|整理|占[了用]?|多少|最近的)(?:一?[下眼看查]|我的|本机|电脑|磁盘|剩余|可用|的)*空间|大文件|选中项|所选项|清理(?:方案|计划|建议|预览)|整理(?:方案|计划|预览)|只读预览/i;
const LOCAL_DETAIL =
  /[a-z]:[\x5c/]|\x5c\x5c|(?:^|[^a-z\d:/])\/(?:[^/\s]+\/)+|[\p{L}\d_.-]+[\x5c/][\p{L}\d_.-]+\.[a-z\d]{1,12}\b|[^\s\x5c/:]+\.(?:exe|dll|pdf|xlsx?|docx?|pptx?|zip|7z|txt|csv|jsonc?|log|mp4|png|jpe?g|md)\b|进程(?:历史|列表|记录|明细)|(?:最近|运行过|启动过).{0,12}进程|\bpid\s*[:=#]?\s*\d+/iu;
const WRITE =
  /(?:删除|删掉|移动|清空|终止|关闭进程|自动清理|直接清理|执行清理|执行整理|全盘扫描|扫描全盘|重新扫描|开始扫描|马上清理|现在清理|帮我清理|帮我整理)/;

/** 行号只对一份指定根的基线有意义。 */
export interface SpaceSelection {
  readonly rootId: string;
  readonly baselineId: string;
  readonly index: number;
}
/** 未匹配时交回普通桌宠；命中的管家回合均不应进入聊天记忆。 */
export type SpaceIntent =
  | { kind: 'status' | 'private' | 'refuse' | 'bad-selection' | 'bad-consent' }
  | { kind: 'selection' | 'preview' | 'share'; selection?: SpaceSelection }
  | { kind: 'confirm'; token: string };

/** 判断管家话题与隐私边界；没有目标的偏好或肯定语不能产生执行/外发授权。 */
export function spaceChatIntent(text: string): SpaceIntent | undefined {
  const trimmed = text.trim();
  const consent = CONFIRM.exec(trimmed);
  if (consent) return { kind: 'confirm', token: consent[1]! };
  if (/(?:这个|这项|这个文件|选中的(?:文件|目录)?)(?:可以|能不能|能)删(?:除|掉)?[吗么？?]?/.test(trimmed))
    return { kind: 'selection' };
  if (/同意发送摘要|确认发送摘要|取消发送摘要/.test(trimmed)) return { kind: 'bad-consent' };
  const command = /^(解释选中项|生成只读预览|预览外发摘要)(?:\s+(.+))?$/s.exec(trimmed);
  if (command) {
    const kind = command[1] === '解释选中项' ? 'selection' : command[1] === '预览外发摘要' ? 'share' : 'preview';
    if (!command[2]) return { kind };
    const match = ROW.exec(command[2]);
    return match
      ? { kind, selection: { rootId: match[1]!, baselineId: match[2]!, index: Number(match[3]) - 1 } }
      : { kind: 'bad-selection' };
  }
  const localTopic = SPACE_TOPIC.test(trimmed);
  const privateDetail = LOCAL_DETAIL.test(trimmed) || LOCAL_ID.test(trimmed);
  if (!privateDetail && /笑话|故事|写诗|科普|什么是|是什么原理/.test(trimmed) && !/我的|本机|选中项/.test(trimmed))
    return undefined;
  if (
    WRITE.test(trimmed) &&
    (localTopic || /文件|缓存|目录|进程|回收站|扫描|(?:直接|自动|执行|马上|现在)清理/.test(trimmed) || privateDetail)
  )
    return { kind: 'refuse' };
  if (
    privateDetail ||
    /(?:我的|本机|查看|列出|当时|昨天|最近).{0,16}进程|进程.{0,12}(?:占用|历史|清单|用量|运行记录)/.test(trimmed)
  )
    return { kind: 'private' };
  if (!localTopic && !/^(?:本机|电脑)?空间[？?！!。]?$/.test(trimmed)) return undefined;
  if (/预览|计划|方案|腾出|如何清理|怎么清理/.test(trimmed)) return { kind: 'preview' };
  if (/选中|所选|这个文件/.test(trimmed)) return { kind: 'selection' };
  if (
    !/查|看|多少|多大|多满|还剩|占|剩余|可用|够不够|够吗|满了|不足|告急|不够|变少|突然|用了|增长|差多少|去向|去了哪|去哪|变化|账本|状态|趋势|我的|本机/.test(
      trimmed,
    ) &&
    !/^(?:空间|磁盘空间|磁盘|硬盘)[？?！!。]?$/.test(trimmed)
  )
    return undefined;
  return { kind: 'status' };
}
