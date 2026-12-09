/** 归档协议仅接受账本行号或一次性令牌，路径和复制参数不得来自执行请求。 */
import { z } from 'zod';
import type { ManagerSpace } from '../../manager/space/index.ts';
import type { RouteInput } from './types.ts';
import { okResult } from './result.ts';
const id = z.string().uuid();
const selection = z
  .object({ rootId: id, baselineId: id, row: z.number().int().min(1).max(16), destinationRootId: id })
  .strict();
const token = z.object({ previewId: id }).strict();
/** JSON 解析、体积、HTTP 方法和异常统一由空间路由处理。 */
export async function handleArchiveRoutes(archive: ManagerSpace['archive'], input: RouteInput, request: unknown) {
  const { rest, signal } = input;
  if (rest === 'manager/space/archive/preview')
    return okResult({ ok: true, preview: await archive.preview(selection.parse(request)) });
  if (rest === 'manager/space/archive/execute') {
    const args = token
      .extend({ confirmed: z.literal(true) })
      .strict()
      .parse(request);
    return okResult({ ok: true, receipt: await archive.execute(args.previewId, args.confirmed, signal) });
  }
  if (rest === 'manager/space/archive/cancel') {
    archive.cancel(token.parse(request).previewId);
    return okResult({ ok: true });
  }
  return undefined;
}
