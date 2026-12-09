/** 与打包入口使用相同的宿主替身，以免把 standalone 文本增量误交给 DSH 的另一种块协议。 */
const aliases = new Set(['dsh-home-paths', 'dsh-credentials', 'dsh-llm']);
export async function resolve(id, ctx, next) {
  const [scope, name, other] = id.split('/');
  if (scope === '@deepseek-ai' && !other && aliases.has(name))
    return { url: new URL('../../src/standalone/shims/' + name + '.ts', import.meta.url).href, shortCircuit: true };
  return next(id, ctx);
}
