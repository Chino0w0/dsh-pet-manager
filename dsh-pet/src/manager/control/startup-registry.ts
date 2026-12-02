/** Run 值的原始类型、未展开内容及写入前置条件。 */
import { z } from 'zod';
import { REGISTRY_TRANSACTION_SCRIPT } from './control-registry-transaction.ts';
import { runPowerShellScript } from './command-runner.ts';
import type { CommandExecutor, StartupItem } from './types.ts';
/** 启动项注册表相对子键路径（HKCU 与 HKLM 共用）。 */
export const STARTUP_RUN_SUBKEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
/** 注册表启动项扫描来源清单。 */
export const STARTUP_REGISTRY_SOURCES: ReadonlyArray<{
  readonly source: 'registry-hkcu' | 'registry-hklm';
  readonly hive: 'HKCU' | 'HKLM';
  readonly fullPath: string;
  readonly requiresAdmin: boolean;
}> = [
  {
    source: 'registry-hkcu',
    hive: 'HKCU',
    fullPath: `HKCU\\${STARTUP_RUN_SUBKEY}`,
    requiresAdmin: false,
  },
  {
    source: 'registry-hklm',
    hive: 'HKLM',
    fullPath: `HKLM\\${STARTUP_RUN_SUBKEY}`,
    requiresAdmin: true,
  },
];

/** 静态 PowerShell 脚本：读取 Run 注册表键下全部具名值，不展开环境变量以保证无损恢复。 */
const PS_QUERY_RUN_KEY_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "$ErrorActionPreference = 'Stop'",
  '$hive = switch ($env:DSH_REG_HIVE) {',
  "  'HKCU' { [Microsoft.Win32.Registry]::CurrentUser }",
  "  'HKLM' { [Microsoft.Win32.Registry]::LocalMachine }",
  '  default { throw "Unsupported hive: $($env:DSH_REG_HIVE)" }',
  '}',
  '$key = $hive.OpenSubKey($env:DSH_REG_SUBKEY, $false)',
  "if ($null -eq $key) { '[]'; exit 0 }",
  'try {',
  '  $items = @(foreach ($name in $key.GetValueNames()) {',
  '    if ([string]::IsNullOrEmpty($name)) { continue }',
  "    $val = $key.GetValue($name, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  '    $kind = [string]$key.GetValueKind($name)',
  '    [PSCustomObject]@{ name = [string]$name; command = [string]$val; valueType = $kind }',
  '  })',
  '  ConvertTo-Json -InputObject $items -Compress',
  '} finally {',
  '  $key.Dispose()',
  '}',
].join('\n');
/** 解析后的单条注册表 Run 值记录。 */
export interface ParsedStartupRegistryEntry {
  readonly name: string;
  readonly command: string;
  readonly valueType: string;
}

const rowSchema = z.object({ name: z.string().min(1), command: z.string(), valueType: z.string().min(1) });
/** 不能证明读取完整时抛错；未知值类型保留在列表但不允许操作。 */
export function parseStartupRegistryOutput(stdout: string): ParsedStartupRegistryEntry[] {
  try {
    return z.array(rowSchema).parse(JSON.parse(stdout));
  } catch {
    throw new Error('登录启动项注册表读取不完整，请刷新。');
  }
}

/** 读取一个物理 Run 来源，不把拒绝访问降级为空数组。 */
export async function queryRunValues(hive: 'HKLM' | 'HKCU', executor: CommandExecutor) {
  const res = await runPowerShellScript(executor, PS_QUERY_RUN_KEY_SCRIPT, {
    DSH_REG_HIVE: hive,
    DSH_REG_SUBKEY: STARTUP_RUN_SUBKEY,
  });
  if (res.exitCode !== 0) throw new Error(hive + ' 登录启动项读取不完整，请检查权限后刷新。');
  return parseStartupRegistryOutput(res.stdout);
}

const mutation =
  REGISTRY_TRANSACTION_SCRIPT +
  `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$transaction = [PetRegistryTransaction]::Begin()
try {
$key = [PetRegistryTransaction]::Existing($transaction,$true,$env:DSH_REG_SUBKEY,$true)
if ($null -eq $key) { exit 12 }
try {
  $expected = ConvertFrom-Json $env:DSH_RUN_EXPECTED
  $exists = $key.GetValueNames() -contains $expected.name
  if ($env:DSH_RUN_MODE -eq 'restore') {
    if ($exists) { exit 12 }
    $key.SetValue($expected.name, $expected.command, [Microsoft.Win32.RegistryValueKind]$expected.valueType)
  } else {
    if (!$exists -or $key.GetValueKind($expected.name).ToString() -cne $expected.valueType -or $key.GetValue($expected.name,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) -cne $expected.command) { exit 12 }
    $key.DeleteValue($expected.name,$true)
  }
} finally { $key.Dispose() }
[PetRegistryTransaction]::Commit($transaction)
} finally { $transaction.Dispose() }
`;
/** 只允许当前用户，恢复遇同名值一律保留原状，无论原值是否相同。 */
export function changeRunValue(item: StartupItem, restore: boolean, executor: CommandExecutor) {
  if (item.source !== 'registry-hkcu' || !['String', 'ExpandString'].includes(item.registryValueType ?? ''))
    throw new Error('不支持的 Run 写目标');
  return runPowerShellScript(executor, mutation, {
    DSH_RUN_MODE: restore ? 'restore' : 'disable',
    DSH_REG_SUBKEY: STARTUP_RUN_SUBKEY,
    DSH_RUN_EXPECTED: JSON.stringify({ name: item.name, command: item.command, valueType: item.registryValueType }),
  });
}
