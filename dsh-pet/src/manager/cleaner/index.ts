/**
 * 磁盘垃圾扫描与 AI 清理引擎的统一公开出口。
 * @module dsh-pet/src/manager/cleaner
 */

export {
  buildCleanupPromptContext,
  DEFAULT_CLEANUP_SKILL_PROMPT,
  extractJsonFromModelOutput,
  generateAiCleanupPlan,
} from './ai-cleanup.ts';
export type { GenerateAiCleanupPlanOptions } from './ai-cleanup.ts';

export { DEFAULT_CLEANUP_AGENT_MAX_STEPS, runStagedCleanupAgent } from './agent-cleanup.ts';
export type { RunStagedCleanupAgentOptions } from './agent-cleanup.ts';

export {
  buildCleanupHotspots,
  filterBucketItemsByAge,
  inspectCleanupBucket,
  listCleanupDuplicates,
} from './hotspots.ts';
export type {
  BuildCleanupHotspotsOptions,
  InspectCleanupBucketOptions,
  InspectCleanupBucketResult,
  ListCleanupDuplicatesOptions,
  ListCleanupDuplicatesResult,
} from './hotspots.ts';

export { createCleanupSession } from './executor.ts';
export { createCleanupQuarantine } from './quarantine.ts';

export { resolveDefaultJunkTargets, scanDuplicateFiles, scanJunk, scanLargeFiles } from './scanner.ts';
export type {
  BrowserRootsOverride,
  DuplicateScanResult,
  JunkScanTarget,
  ScanDuplicateFilesOptions,
  ScanJunkOptions,
  ScanLargeFilesOptions,
} from './scanner.ts';

export { JUNK_CATEGORIES } from './types.ts';
export type {
  AiCleanupPlan,
  CleanupAdviceItem,
  CleanupAgeFilter,
  CleanupAgentJobState,
  CleanupAgentJobStatus,
  CleanupAgentStep,
  CleanupAgentStepPhase,
  CleanupAgentToolTrace,
  CleanupBucketAdvice,
  CleanupBucketAgeBreakdown,
  CleanupBucketSample,
  CleanupBucketSummary,
  CleanupSelection,
  CleanupPreview,
  CleanupConfirmation,
  CleanupExecutionItem,
  CleanupExecutionResult,
  CleanupExecutionStatus,
  CleanupHotspotIndex,
  CleanupHotspotOverview,
  CleanupRisk,
  DuplicateGroup,
  JunkCategory,
  JunkCategorySummary,
  JunkItem,
  JunkScanReport,
  ModelCaller,
  MoveToRecycleBinFn,
  PathProtectionChecker,
  RecycleMoveResult,
} from './types.ts';
