/** 用合成账本验证已初始化的宿主通道；不创建服务、不读配置、不读本机文件。 */
import { createSpaceChat } from '../../src/host/plugin/space-chat.ts';
import type { ChatGenerateInput } from '../../src/host/chat.ts';

/** 父级先核实目标服务是获准的 DeepSeek，再将既有 ctx 传入；生成预览本身不调用模型。 */
export async function previewSyntheticSpaceChatSmoke(ctx: ChatGenerateInput['ctx']) {
  const chat = createSpaceChat({
    ctx,
    snapshot: async () => ({ roots: [], volume: null, targetGb: 1, safeBytes: 0, shortfallBytes: 1_000_000_000 }),
    ordinary: async () => {
      throw new Error('Synthetic smoke must not use ordinary chat or memory.');
    },
    say: () => {},
  });
  const pet = 'synthetic-space-smoke';
  const preview = await chat(pet, '预览外发摘要');
  if (!preview.ok) throw new Error('Synthetic space preview failed.');
  const command = /「(同意发送摘要 [a-f0-9-]+)」/.exec(preview.text)?.[1];
  if (!command) throw new Error('No host model available; nothing sent.');
  return {
    preview: preview.text,
    /** 必须传入预览中的完整批准指令；缺省不发送，拒绝与过期均不能冒充上游成功。 */
    async confirm(explicitCommand: string) {
      if (explicitCommand !== command) throw new Error('Explicit confirmation required; nothing sent.');
      const reply = await chat(pet, explicitCommand);
      if (!reply.ok || !reply.text.includes('宿主模型建议：')) throw new Error('No verified model recommendation.');
      return { ok: true as const, text: reply.text };
    },
  };
}
