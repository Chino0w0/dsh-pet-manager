/** 显式在线 smoke，仅把合成账本送到 DeepSeek 官方；不读真实目录、配置或聊天历史。 */
import { register } from 'node:module';
register('./standalone-smoke-resolver.mjs', import.meta.url);
const { previewSyntheticSpaceChatSmoke } = await import('./space-chat-smoke.ts');
import { validateSettings, DEFAULT_AI_SETTINGS } from '../../src/standalone/ai-config.ts';
import { createTextStream } from '../../src/standalone/ai-provider/stream.ts';
const service = 'deepseek-official',
  baseUrl = 'https://api.deepseek.com';
if (process.env.DSH_PET_ALLOW_LIVE !== '1' || !process.env.DEEPSEEK_API_KEY || !process.env.DSH_PET_LIVE_MODEL) {
  console.error('需要显式启用在线验证，并提供模型名与环境凭据。没有发送请求。');
  process.exitCode = 2;
} else {
  let httpStatus = null,
    requests = 0,
    asciiChoice = false,
    emittedChars = 0;
  try {
    const model = process.env.DSH_PET_LIVE_MODEL;
    const settings = validateSettings(
      {
        service,
        keys: { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY },
        profiles: { [service]: { model, baseUrl, protocol: 'openai-compatible' } },
        maxTokens: 2048,
        timeoutMs: 30000,
      },
      DEFAULT_AI_SETTINGS,
    );
    const runtime = {
      store: { current: () => settings },
      logger: { warn() {}, debug() {} },
      ready: () => true,
      disposed: false,
      paused: false,
      saving: false,
      active: undefined,
      fetcher: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== baseUrl) throw new Error('Unexpected endpoint');
        requests++;
        const response = await fetch(input, { ...init, redirect: 'error' });
        httpStatus = response.status;
        return response;
      },
    };
    const generate = createTextStream(runtime);
    async function* inspect(options) {
      let text = '';
      for await (const block of generate(options)) {
        text += block.text;
        yield block;
      }
      emittedChars = text.length;
      asciiChoice = /^(COVERAGE|REVIEW|TARGET)$/.test(text.trim());
    }
    const session = await previewSyntheticSpaceChatSmoke({
      agentDefaultModel: { currentSelection: () => ({ provider: 'standalone', model }) },
      llm: { stream: inspect },
    });
    const command = /「(同意发送摘要 [a-f0-9-]+)」/.exec(session.preview)?.[1];
    if (!command) throw new Error('Approval unavailable');
    const reply = await session.confirm(command);
    if (requests !== 1 || httpStatus !== 200 || !reply.ok) throw new Error('No success');
    console.log(
      JSON.stringify({ ok: true, model, source: 'synthetic-space', httpStatus, requests, acceptedAdvice: true }),
    );
  } catch {
    console.error(
      JSON.stringify({ ok: false, source: 'synthetic-space', httpStatus, requests, emittedChars, asciiChoice }),
    );
    process.exitCode = 1;
  }
}
