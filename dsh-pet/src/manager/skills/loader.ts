/**
 * 内置与用户自定义 Agent Skills 加载器：扫描 `SKILL.md`、解析 frontmatter 并支持用户层覆盖。
 *
 * 只读加载 Skill 文本与元数据，不执行模型调用（见 ./ai-runner）也不写磁盘。
 * 必须始终成立：Skill 名称严格限制为安全标识符，阻断 `..` 与路径分隔符穿越；
 * 同名 Skill 时用户目录优先覆盖内置目录，并拒绝读取符号链接或超限文件。
 * @module dsh-pet/src/manager/skills/loader
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 单个 SKILL.md 文件体积上限（字节）。 */
const MAX_SKILL_BYTES = 262_144;

/** 合法 Skill 名称白名单，彻底阻断路径穿越与分隔符注入。 */
const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Skill 来源分类。 */
export type SkillSource = 'builtin' | 'user';

/** Skill 列表摘要条目。 */
export interface SkillSummary {
  /** Skill 目录名（作为加载主键）。 */
  readonly name: string;
  /** frontmatter 中的描述摘要。 */
  readonly description: string;
  /** frontmatter 中的触发时机说明。 */
  readonly whenToUse: string;
  /** 生效来源：内置或用户自定义覆盖。 */
  readonly source: SkillSource;
  /** 是否覆盖了同名的内置 Skill。 */
  readonly overridesBuiltin: boolean;
  /** 实际读取的 `SKILL.md` 绝对路径。 */
  readonly filePath: string;
}

/** 完整加载后的 Skill 对象（含正文与 frontmatter）。 */
export interface LoadedSkill extends SkillSummary {
  /** 去除 frontmatter 后的 Markdown 指令正文（可直接作为模型 system prompt）。 */
  readonly body: string;
  /** 原始文件全文。 */
  readonly rawContent: string;
  /** 解析出的扁平键值 frontmatter 字段。 */
  readonly frontmatter: Readonly<Record<string, string>>;
}

/** Skill 加载选项（支持注入内置目录与用户覆盖目录以便测试）。 */
export interface SkillLoaderOptions {
  /** 内置 Skill 根目录，默认指向包内 `assets/skills`。 */
  readonly builtinDir?: string;
  /** 用户自定义覆盖目录，默认指向 `$DSH_HOME/dsh-pet/skills`。 */
  readonly userDir?: string;
  /** 环境变量，用于推导默认 `$DSH_HOME`。 */
  readonly env?: NodeJS.ProcessEnv;
}

/** Skill 加载器门面。 */
export interface SkillLoader {
  listSkills(): SkillSummary[];
  loadSkill(name: string): LoadedSkill | undefined;
}

/** 从当前模块位置向上查找包根目录（兼容 `src/` 直跑与 `lib/` 打包产物）。 */
function findPackageRoot(): string {
  let cursor = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth += 1) {
    if (existsSync(join(cursor, 'package.json'))) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

/**
 * 计算包内内置 Skills 目录的默认绝对路径（`<packageRoot>/assets/skills`）。
 *
 * @returns 内置 Skills 目录绝对路径。
 */
export function defaultBuiltinSkillsDir(): string {
  return join(findPackageRoot(), 'assets', 'skills');
}

/**
 * 计算用户自定义覆盖 Skills 目录的默认绝对路径（`$DSH_HOME/dsh-pet/skills`）。
 *
 * @param env - 环境变量映射，默认取 `process.env`。
 * @returns 用户 Skills 目录绝对路径。
 */
export function defaultUserSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim();
  const baseHome = configured || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  return join(baseHome, 'dsh-pet', 'skills');
}

/** 去掉 YAML 标量值首尾成对引号并还原常见转义。 */
function unquoteYamlScalar(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/**
 * 解析 `SKILL.md` 的 YAML frontmatter 与正文。
 *
 * @param rawContent - `SKILL.md` 原始文本。
 * @param fallbackName - frontmatter 未声明 `name` 时的兜底名称。
 * @returns 提取的标量元数据与去除 frontmatter 后的正文。
 */
export function parseSkillMarkdown(
  rawContent: string,
  fallbackName: string,
): {
  readonly name: string;
  readonly description: string;
  readonly whenToUse: string;
  readonly body: string;
  readonly frontmatter: Readonly<Record<string, string>>;
} {
  const normalized = rawContent.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    return {
      name: fallbackName,
      description: '',
      whenToUse: '',
      body: normalized.trim(),
      frontmatter: {},
    };
  }

  const frontmatterBlock = match[1];
  const body = match[2].trim();
  const frontmatter: Record<string, string> = {};
  for (const line of frontmatterBlock.split('\n')) {
    // 仅采集顶层 `key: value` 标量；缩进子块与注释行交由后续扩展，避免无依赖解析误报。
    if (!line || line.startsWith(' ') || line.startsWith('\t') || line.trimStart().startsWith('#')) {
      continue;
    }
    const colonIndex = line.indexOf(':');
    if (colonIndex <= 0) continue;
    const key = line.slice(0, colonIndex).trim();
    const value = line.slice(colonIndex + 1).trim();
    if (!key || !value) continue;
    frontmatter[key] = unquoteYamlScalar(value);
  }

  return {
    name: frontmatter.name || fallbackName,
    description: frontmatter.description ?? '',
    whenToUse: frontmatter.whenToUse ?? '',
    body,
    frontmatter,
  };
}

/** 安全读取单个 `<root>/<name>/SKILL.md` 文件；不存在、为符号链接或超限时返回 `undefined`。 */
function readSkillFile(rootDir: string, skillName: string): { filePath: string; rawContent: string } | undefined {
  if (!SKILL_NAME_PATTERN.test(skillName)) return undefined;
  const skillDir = join(rootDir, skillName);
  const filePath = join(skillDir, 'SKILL.md');
  try {
    const dirStat = lstatSync(skillDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return undefined;
    const fileStat = lstatSync(filePath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size > MAX_SKILL_BYTES) return undefined;
    return { filePath, rawContent: readFileSync(filePath, 'utf8') };
  } catch {
    return undefined;
  }
}

/** 扫描单个 Skill 根目录下的所有有效子目录。 */
function scanSkillRoot(rootDir: string, source: SkillSource): Map<string, LoadedSkill> {
  const found = new Map<string, LoadedSkill>();
  if (!existsSync(rootDir)) return found;
  let rootStat;
  try {
    rootStat = lstatSync(rootDir);
  } catch {
    return found;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return found;

  let entries: string[];
  try {
    entries = readdirSync(rootDir);
  } catch {
    return found;
  }

  for (const entryName of entries) {
    if (!SKILL_NAME_PATTERN.test(entryName)) continue;
    const loadedFile = readSkillFile(rootDir, entryName);
    if (!loadedFile) continue;
    const parsed = parseSkillMarkdown(loadedFile.rawContent, entryName);
    found.set(entryName, {
      name: entryName,
      description: parsed.description,
      whenToUse: parsed.whenToUse,
      source,
      overridesBuiltin: false,
      filePath: loadedFile.filePath,
      body: parsed.body,
      rawContent: loadedFile.rawContent,
      frontmatter: parsed.frontmatter,
    });
  }
  return found;
}

/** 合并内置目录与用户覆盖目录中的 Skill，用户同名 Skill 优先。 */
function collectMergedSkills(options: SkillLoaderOptions = {}): Map<string, LoadedSkill> {
  const builtinDir = options.builtinDir ?? defaultBuiltinSkillsDir();
  const userDir = options.userDir ?? defaultUserSkillsDir(options.env);
  const merged = scanSkillRoot(builtinDir, 'builtin');
  const userSkills = scanSkillRoot(userDir, 'user');
  for (const [name, userSkill] of userSkills) {
    merged.set(name, {
      ...userSkill,
      overridesBuiltin: merged.has(name),
    });
  }
  return merged;
}

/**
 * 列出所有可用的内置与用户自定义 Skill 摘要（按名称字母序排列）。
 *
 * @param options - 可选内置/用户目录覆盖配置。
 * @returns Skill 摘要列表。
 */
export function listSkills(options: SkillLoaderOptions = {}): SkillSummary[] {
  const merged = collectMergedSkills(options);
  return [...merged.values()]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map(({ name, description, whenToUse, source, overridesBuiltin, filePath }) => ({
      name,
      description,
      whenToUse,
      source,
      overridesBuiltin,
      filePath,
    }));
}

/**
 * 按名称加载单个 Skill（若用户覆盖目录存在同名 Skill 则优先返回用户版本）。
 *
 * @param name - Skill 目录名（仅允许小写字母、数字、`-` 与 `_`）。
 * @param options - 可选内置/用户目录覆盖配置。
 * @returns 完整 Skill 对象；名称非法或不存在时返回 `undefined`。
 */
export function loadSkill(name: string, options: SkillLoaderOptions = {}): LoadedSkill | undefined {
  if (!SKILL_NAME_PATTERN.test(name)) return undefined;
  const builtinDir = options.builtinDir ?? defaultBuiltinSkillsDir();
  const userDir = options.userDir ?? defaultUserSkillsDir(options.env);

  const userFile = readSkillFile(userDir, name);
  const builtinFile = readSkillFile(builtinDir, name);
  const chosen = userFile ?? builtinFile;
  if (!chosen) return undefined;

  const parsed = parseSkillMarkdown(chosen.rawContent, name);
  return {
    name,
    description: parsed.description,
    whenToUse: parsed.whenToUse,
    source: userFile ? 'user' : 'builtin',
    overridesBuiltin: Boolean(userFile && builtinFile),
    filePath: chosen.filePath,
    body: parsed.body,
    rawContent: chosen.rawContent,
    frontmatter: parsed.frontmatter,
  };
}

/**
 * 创建绑定固定目录配置的 Skill 加载器实例。
 *
 * @param options - 内置与用户覆盖目录配置。
 * @returns 含 `listSkills` 与 `loadSkill` 的加载器门面。
 */
export function createSkillLoader(options: SkillLoaderOptions = {}): SkillLoader {
  return {
    listSkills: () => listSkills(options),
    loadSkill: (name) => loadSkill(name, options),
  };
}
