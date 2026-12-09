/**
 * Skills 与 AI 适配层统一公开出口：内置/用户覆盖 Skill 加载器与统一模型调用封装。
 *
 * 只做显式命名再导出，不含业务逻辑。
 * @module dsh-pet/src/manager/skills
 */
export {
  createSkillLoader,
  defaultBuiltinSkillsDir,
  defaultUserSkillsDir,
  listSkills,
  loadSkill,
  parseSkillMarkdown,
} from './loader.ts';
export type { LoadedSkill, SkillLoader, SkillLoaderOptions, SkillSource, SkillSummary } from './loader.ts';

export {
  DEFAULT_MANAGER_AI_MAX_TOKENS,
  DEFAULT_MANAGER_AI_TIMEOUT_MS,
  ManagerAiError,
  createManagerAiCaller,
  invokeSkillWithAi,
} from './ai-runner.ts';
export type {
  InvokeSkillWithAiInput,
  ManagerAiCall,
  ManagerAiCallOptions,
  ManagerAiCallerOptions,
  ManagerAiErrorCode,
} from './ai-runner.ts';
