/** 空间账本路由：读快照不接受触发遍历的参数，写操作要求逐项通过严格校验。 */
import { z } from 'zod';
import { handleArchiveRoutes } from './manager-space-archive.ts';
import type { ManagerSpace } from '../../manager/space/index.ts';
import { SpaceInputError } from '../../manager/space/traverse.ts';
import type { RouteResult } from '../http.ts';
import type { RouteInput } from './types.ts';
import { failResult, invalidJson, methodNotAllowed, okResult, payloadTooLarge } from './result.ts';

const byId = z.object({ rootId: z.string().uuid() }).strict();
const authorize = z.object({ rootDir: z.string().trim().min(1).max(4096), authorized: z.literal(true) }).strict();
const goal = z
  .object({ targetGb: z.number().finite().min(0).max(1e6), volumeId: z.string().min(1).max(80).optional() })
  .strict();
const preference = byId.extend({ ignored: z.boolean() }).strict();
/** 未匹配交回公共 404；目录范围失败与取消作为可解释的业务结果返回。 */
export async function handleSpaceRoutes(space: ManagerSpace, input: RouteInput): Promise<RouteResult | undefined> {
  const { rest, method, body, signal } = input;
  if (rest === 'manager/space') {
    if (method !== 'GET') return methodNotAllowed();
    const volumeId = input.url.searchParams.get('volumeId');
    try {
      return okResult({
        ok: true,
        snapshot: volumeId === null ? await space.snapshot() : await space.snapshot(volumeId),
      });
    } catch (error) {
      if (error instanceof SpaceInputError) return failResult('bad-request', error.message);
      throw error;
    }
  }
  if (
    ![
      'manager/space/baseline',
      'manager/space/refresh',
      'manager/space/cancel',
      'manager/space/ignore',
      'manager/space/target',
      'manager/space/archive/preview',
      'manager/space/archive/execute',
      'manager/space/archive/cancel',
    ].includes(rest)
  )
    return undefined;
  if (method !== 'POST') return methodNotAllowed();
  if (Buffer.byteLength(body ?? '', 'utf8') > 16 * 1024) return payloadTooLarge();
  let request: unknown;
  try {
    request = JSON.parse(body ?? '');
  } catch {
    return invalidJson();
  }
  try {
    if (rest.startsWith('manager/space/archive/')) return await handleArchiveRoutes(space.archive, input, request);
    let snapshot;
    if (rest === 'manager/space/baseline') {
      const args = authorize.parse(request);
      snapshot = await space.baseline(args.rootDir, args.authorized, signal);
    } else if (rest === 'manager/space/refresh') {
      snapshot = await space.refresh(byId.parse(request).rootId, signal);
    } else if (rest === 'manager/space/cancel') {
      snapshot = await space.cancel(byId.parse(request).rootId);
    } else if (rest === 'manager/space/ignore') {
      const args = preference.parse(request);
      snapshot = await space.ignore(args.rootId, args.ignored);
    } else if (rest === 'manager/space/target') {
      const args = goal.parse(request);
      snapshot = args.volumeId ? await space.target(args.targetGb, args.volumeId) : await space.target(args.targetGb);
    }
    return okResult({ ok: true, snapshot });
  } catch (error) {
    if (error instanceof SpaceInputError) return failResult('bad-request', error.message);
    if (error instanceof z.ZodError) return failResult('bad-request', '空间账本参数不合法或缺少显式授权。');
    throw error;
  }
}
