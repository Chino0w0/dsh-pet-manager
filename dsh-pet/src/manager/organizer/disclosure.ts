/** 暂存与一次性同意绑定的发送快照；令牌仅驻内存，不写入账本或聊天历史。 */
import { randomUUID } from 'node:crypto';
import { generateOrganizePlan, prepareOrganizeMessages, type GenerateOrganizePlanOptions } from './planner.ts';

/** 本机会显示的精确发送内容；并非模型生成的估算。 */
export interface OrganizerDisclosure {
  readonly disclosureId: string;
  readonly recipient: string;
  readonly preview: string;
  readonly expiresAtMs: number;
}

/** 限时且有界的预览，接收方或数据有变动时必须重新确认。 */
export function createOrganizerDisclosures(recipient: () => string, now: () => number = Date.now) {
  const pending = new Map<
    string,
    { view: OrganizerDisclosure; options: GenerateOrganizePlanOptions; messages: { system: string; user: string } }
  >();
  return {
    prepare(options: GenerateOrganizePlanOptions): OrganizerDisclosure {
      for (const [key, value] of pending) if (value.view.expiresAtMs <= now()) pending.delete(key);
      if (pending.size >= 8) pending.delete(pending.keys().next().value!);
      const messages = prepareOrganizeMessages(options);
      const view = {
        disclosureId: randomUUID(),
        recipient: recipient(),
        preview: messages.system + '\n\n' + messages.user,
        expiresAtMs: now() + 120000,
      };
      pending.set(view.disclosureId, { view, options, messages });
      return view;
    },
    async submit(id: string, consent: boolean) {
      const stored = pending.get(id);
      pending.delete(id);
      if (!consent || !stored || stored.view.expiresAtMs <= now() || stored.view.recipient !== recipient())
        throw new Error('本次外发同意无效或接收方已改变，请重新预览');
      return generateOrganizePlan(stored.options, stored.messages);
    },
    clear() {
      pending.clear();
    },
  };
}
