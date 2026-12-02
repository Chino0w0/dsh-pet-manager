/**
 * Everything 文件检索接入与 AI 文件整理引擎的统一公开出口。
 * @module dsh-pet/src/manager/organizer
 */

export {
  extractDocxTextFromBuffer,
  inspectDocument,
  inspectDocuments,
  isSensitiveDocumentPath,
  parseUrlShortcutContent,
} from './doc-inspector.ts';
export type { DocumentKind, InspectDocumentOptions, InspectedDocument } from './doc-inspector.ts';

export {
  detectEverythingCliPath,
  EverythingClient,
  parseCsvRow,
  parseEverythingCsvOutput,
  parseEverythingTimestamp,
} from './everything.ts';
export type {
  CliExecResult,
  DirectorySummary,
  EverythingBackend,
  EverythingCliExecutor,
  EverythingClientOptions,
  EverythingEntry,
  EverythingMode,
  EverythingSearchOptions,
  EverythingSearchResult,
  EverythingSortBy,
  EverythingStatus,
  ExtensionBucket,
  SubdirectorySummary,
  SummarizeDirectoryOptions,
} from './everything.ts';

export { executeOrganizePlan } from './executor.ts';
export type {
  ExecuteOrganizePlanOptions,
  OrganizeExecutionItem,
  OrganizeExecutionResult,
  OrganizeExecutionStatus,
  UndoAction,
} from './executor.ts';

export {
  DEFAULT_ORGANIZE_SKILL_PROMPT,
  generateOrganizePlan,
  isWithinSandbox,
  validateAndAnnotateOrganizePlan,
} from './planner.ts';
export type {
  GenerateOrganizePlanOptions,
  OrganizeConflictStatus,
  OrganizeModelCaller,
  OrganizeOperation,
  OrganizeOpType,
  OrganizePathProtectionChecker,
  OrganizePlan,
  OrganizeRejectionReason,
  RejectedOrganizeOperation,
} from './planner.ts';
