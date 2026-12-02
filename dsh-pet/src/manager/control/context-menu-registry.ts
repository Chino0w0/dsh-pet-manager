/** 经典菜单注册表适配器；只修改 HKCU 直接静态命令上的自有 LegacyDisable 标记。 */
import { z } from 'zod';
import { REGISTRY_TRANSACTION_SCRIPT } from './control-registry-transaction.ts';
import { runPowerShellScript } from './command-runner.ts';
import type { CommandExecutor, ContextMenuCategory, ContextMenuHandlerKind, RegistryHive } from './types.ts';

/** 注册表机制与显示场景分别建模，文件夹和空白处的动态扩展均可查看。 */
export interface ContextMenuScanLocation {
  readonly category: ContextMenuCategory;
  readonly scene: 'file' | 'folder' | 'background';
  readonly handlerKind: ContextMenuHandlerKind;
  readonly hive: RegistryHive;
  readonly subKey: string;
  readonly fullPath: string;
  readonly requiresAdmin: boolean;
}

/** 覆盖经典菜单三个场景的静态命令、动态扩展及三个注册表视图。 */
export const CONTEXT_MENU_SCAN_LOCATIONS: readonly ContextMenuScanLocation[] = (
  ['file', 'folder', 'background'] as const
).flatMap((scene) =>
  (['shell', 'shellex'] as const).flatMap((handlerKind) =>
    (['HKCU', 'HKLM', 'HKCR'] as const).map((hive) => {
      const root = { file: '*', folder: 'Directory', background: 'Directory\\Background' }[scene];
      const subKey =
        (hive === 'HKCR' ? '' : 'Software\\Classes\\') +
        root +
        '\\' +
        (handlerKind === 'shell' ? 'shell' : 'shellex\\ContextMenuHandlers');
      return {
        category: handlerKind === 'shellex' ? 'shellex' : scene === 'background' ? 'desktop' : scene,
        scene,
        handlerKind,
        hive,
        subKey,
        fullPath: hive + '\\' + subKey,
        requiresAdmin: hive === 'HKLM',
      };
    }),
  ),
);

const schema = z.object({
  keyName: z
    .string()
    .min(1)
    .regex(/^[^\\/\0\r\n]+$/),
  command: z.string(),
  label: z.string(),
  icon: z.string(),
  simple: z.boolean(),
  marker: z.string().nullable(),
  clsid: z.string(),
  root: z
    .number()
    .int()
    .min(0)
    .max(CONTEXT_MENU_SCAN_LOCATIONS.length - 1),
});
/** 未展开的注册表快照；非字符串标记不会被认作本工具写入。 */
export type MenuRow = z.infer<typeof schema>;

const preamble = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$raw = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
function Read-Verb($key, $name, $kind, $index, $tx) {
  $values = @($key.GetValueNames())
  $children = @($key.GetSubKeyNames())
  $marker = $null
  if ($values -contains 'LegacyDisable') {
    $marker = 'unsupported-type'
    if ($key.GetValueKind('LegacyDisable') -eq 'String') { $marker = [string]$key.GetValue('LegacyDisable', '', $raw) }
  }
  $label = [string]$key.GetValue('MUIVerb', '', $raw)
  if (!$label) { $label = [string]$key.GetValue('', '', $raw) }
  if (!$label) { $label = $name }
  $command = ''; $simple = $false; $clsid = ''
  if ($kind -eq 'shell') {
    if ($null -eq $tx) { $cmd = $key.OpenSubKey('command') }
    else { $cmd = [PetRegistryTransaction]::Existing($tx,$true,($env:DSH_REG_SUBKEY + '\\command'),$false) }
    if ($null -ne $cmd) {
      try {
        $command = [string]$cmd.GetValue('', '', $raw)
        $simple = $children.Count -eq 1 -and @($cmd.GetValueNames()).Count -eq 1 -and $cmd.GetSubKeyNames().Length -eq 0 -and $cmd.GetValueNames() -contains '' -and $cmd.GetValueKind('') -eq 'String' -and @($values | Where-Object { $_ -notin @('', 'MUIVerb', 'Icon', 'LegacyDisable', 'Position', 'Extended') }).Count -eq 0
      } finally { $cmd.Dispose() }
    }
  } else { $clsid = [string]$key.GetValue('', '', $raw) }
  [PSCustomObject]@{ keyName=$name; label=$label; icon=[string]$key.GetValue('Icon', '', $raw); command=$command; simple=[bool]$simple; marker=$marker; clsid=$clsid; root=$index }
}
`;
const listScript =
  preamble +
  `
$roots = @([Microsoft.Win32.Registry]::CurrentUser, [Microsoft.Win32.Registry]::LocalMachine, [Microsoft.Win32.Registry]::ClassesRoot)
$locations = ConvertFrom-Json $env:DSH_MENU_LOCATIONS
$items = @(for ($i=0; $i -lt $locations.Count; $i++) {
  $loc = $locations[$i]; $hive = $roots[@('HKCU','HKLM','HKCR').IndexOf($loc.hive)]
  $root = $hive.OpenSubKey($loc.subKey)
  if ($null -eq $root) { continue }
  try { foreach ($name in $root.GetSubKeyNames()) {
    $key = $root.OpenSubKey($name)
    if ($null -eq $key) { throw 'Menu changed during scan' }
    try { Read-Verb $key $name $loc.handlerKind $i } finally { $key.Dispose() }
  } } finally { $root.Dispose() }
})
ConvertTo-Json -InputObject $items -Compress
`;

/** 任一位置读取不完整即拒绝把剩余结果伪装成完整清单。 */
export async function readMenuRows(executor: CommandExecutor): Promise<MenuRow[]> {
  const res = await runPowerShellScript(executor, listScript, {
    DSH_MENU_LOCATIONS: JSON.stringify(CONTEXT_MENU_SCAN_LOCATIONS),
  });
  if (res.exitCode !== 0) throw new Error('经典右键菜单读取不完整，请检查注册表读取权限后刷新。');
  try {
    return z.array(schema).parse(JSON.parse(res.stdout));
  } catch {
    throw new Error('经典右键菜单扫描结果不完整，请重新扫描。');
  }
}

const writeScript =
  preamble +
  REGISTRY_TRANSACTION_SCRIPT +
  `
$expected = ConvertFrom-Json $env:DSH_MENU_EXPECTED
$target = $env:DSH_REG_SUBKEY
$transaction = [PetRegistryTransaction]::Begin()
try {
$machine = [PetRegistryTransaction]::Existing($transaction,$false,$target,$false)
if ($null -ne $machine) { $machine.Dispose(); exit 12 }
$key = [PetRegistryTransaction]::Existing($transaction,$true,$target,$true)
if ($null -eq $key) { exit 12 }
try {
  $actual = Read-Verb $key $expected.keyName 'shell' $expected.root $transaction
  if (!$actual.simple -or $actual.command -cne $expected.command -or $actual.label -cne $expected.label -or $actual.icon -cne $expected.icon -or ![object]::Equals($actual.marker,$expected.marker)) { exit 12 }
  if ($env:DSH_MENU_MODE -eq 'disable') { $key.SetValue('LegacyDisable', $env:DSH_MENU_MARKER, [Microsoft.Win32.RegistryValueKind]::String) }
  else { $key.DeleteValue('LegacyDisable', $true) }
} finally { $key.Dispose() }
[PetRegistryTransaction]::Commit($transaction)
} finally { $transaction.Dispose() }
`;

/** 写入前在注册表句柄上再次核对目标；退出码 12 表示外部冲突。 */
export function changeMenuMarker(executor: CommandExecutor, row: MenuRow, marker: string, restore: boolean) {
  const root = CONTEXT_MENU_SCAN_LOCATIONS[row.root];
  if (root.hive !== 'HKCU' || root.handlerKind !== 'shell' || !row.simple) throw new Error('不支持的右键菜单写目标');
  return runPowerShellScript(executor, writeScript, {
    DSH_MENU_EXPECTED: JSON.stringify(row),
    DSH_REG_SUBKEY: root.subKey + '\\' + row.keyName,
    DSH_MENU_MARKER: marker,
    DSH_MENU_MODE: restore ? 'restore' : 'disable',
  });
}
