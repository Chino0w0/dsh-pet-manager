/**
 * 桌宠聊天的只读空间分支：只有快照读取口，没有扫描或执行能力。
 * 管家回合在普通聊天之前截获；不经记忆、天气、语音与动作链。
 * 外发批准绑定当前宠物、模型和预览原文；只在内存短期保存且只能消费一次。
 */
import { randomUUID } from 'node:crypto';
import { generateChat, type ChatGenerateInput } from '../chat.ts';
import { currentModel, modelLabel, type ModelRef } from '../model-selection.ts';
import type { ChatMemory } from './chat-memory.ts';
import { spaceFacts, type ChatSpaceSnapshot } from './space-chat-facts.ts';
import { spaceChatIntent, type SpaceIntent } from './space-chat-intent.ts';

const TTL_MS = 120_000;
const MAX_PENDING = 32;
const HINT = '需要模型辅助解读？先输入「预览外发摘要」（选中项可在其后附同一组标识）。';
const SYSTEM =
  '为只读空间账本选择一条建议。仅输出 COVERAGE、REVIEW 或 TARGET 之一：COVERAGE 表示先核实覆盖；REVIEW 表示人工核对；TARGET 表示复核释放目标。不要生成数字、命令或文件名。';
const NOTES: ReadonlyMap<string, string> = new Map([
  ['COVERAGE', '先核对采样时间与授权目录的覆盖范围。'],
  ['REVIEW', '先在本地核对选中项的用途与备份，再做决定。'],
  ['TARGET', '先对照账本中的安全候选与目标缺口，勿把未覆盖空间视为可释放。'],
]);
interface Approval {
  readonly token: string;
  readonly until: number;
  readonly recipient: ModelRef;
  readonly summary: string;
  readonly localText: string;
}
interface SpaceChatDeps {
  readonly ctx: ChatGenerateInput['ctx'];
  readonly snapshot: () => Promise<ChatSpaceSnapshot>;
  readonly ordinary: ChatMemory['chatWithPet'];
  /** 只发布不带语音与动作的临时气泡。 */
  readonly say: (petId: string, text: string) => void;
  readonly now?: () => number;
}

/** 将 HTTP、standalone 与命令行共用的普通对话包上一层本地意图分流。 */
export function createSpaceChat(deps: SpaceChatDeps) {
  const pending = new Map<string, Approval>();
  const now = deps.now ?? Date.now;
  async function confirm(petId: string, token: string) {
    const approval = pending.get(petId);
    if (!approval || approval.token !== token) return '没有匹配的外发预览，未发送。请先输入「预览外发摘要」。';
    pending.delete(petId);
    const selected = currentModel(deps.ctx);
    if (
      approval.until <= now() ||
      selected?.provider !== approval.recipient.provider ||
      selected.model !== approval.recipient.model
    )
      return '预览已过期或宿主模型已更换，未发送。请重新预览。';
    try {
      const result = await generateChat({
        ctx: { llm: deps.ctx.llm, agentDefaultModel: { currentSelection: () => approval.recipient } },
        system: SYSTEM,
        userText: approval.summary,
        history: [],
      });
      const note = result.ok ? NOTES.get(result.text.trim()) : undefined;
      if (note) return `${approval.localText}\n宿主模型建议：${note}`;
    } catch {
      /* 连接与服务商异常不回显；本地账本仍是事实来源。 */
    }
    return `${approval.localText}\n宿主模型未返回可用建议，以上是本地模板回答。`;
  }
  async function answer(petId: string, intent: SpaceIntent): Promise<string> {
    if (intent.kind === 'confirm') return confirm(petId, intent.token);
    pending.delete(petId);
    if (intent.kind === 'bad-consent') return '未发送；请先输入「预览外发摘要」，逐字核对后再按提示确认。';
    if (intent.kind === 'bad-selection') return '标识无效。请从空间页复制当前根、基线和行号；不接受文件路径。';
    if (intent.kind === 'private')
      return '本轮含有本机文件或进程明细，不进入聊天记忆，也未发送给模型。可输入「查空间」，或从空间页复制选中项解释指令。';
    if (intent.kind === 'refuse')
      return '聊天只能查询已有账本或生成只读预览，不能扫描、清理、移动或更改设置。偏好不是执行授权。';
    let snapshot: ChatSpaceSnapshot;
    try {
      snapshot = await deps.snapshot();
    } catch {
      return '本地空间账本暂不可读；未扫描，不能推测数值。';
    }
    const facts = spaceFacts(snapshot, intent.kind, 'selection' in intent ? intent.selection : undefined);
    if (!facts.summary) return facts.text;
    if (intent.kind !== 'share') return `${facts.text}\n${HINT}`;
    const recipient = currentModel(deps.ctx);
    if (!recipient) return `${facts.text}\n宿主未配置模型，已用本地模板，未外发。`;
    for (const [id, entry] of pending) if (entry.until <= now()) pending.delete(id);
    if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
    const token = randomUUID();
    pending.set(petId, { token, until: now() + TTL_MS, recipient, summary: facts.summary, localText: facts.text });
    return `尚未发送。接收方：当前宿主模型 ${modelLabel(recipient)}。仅发送以下账本摘要（不含路径、文件名、进程历史、聊天记录或附件）：\n${facts.summary}\n若同意，在两分钟内单独回复「同意发送摘要 ${token}」；不发送可回复「取消发送摘要」。`;
  }
  return async (petId: string, text: string, image?: ChatGenerateInput['image']) => {
    const intent = spaceChatIntent(text);
    if (!intent) return deps.ordinary(petId, text, image);
    const reply = image ? '只读管家不接收附件，本轮未发送。请仅发送文本。' : await answer(petId, intent);
    deps.say(petId, reply);
    return { ok: true as const, text: reply, ephemeral: true as const };
  };
}
