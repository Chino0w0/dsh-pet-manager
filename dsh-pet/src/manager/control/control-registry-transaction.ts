/**
 * 将注册表最终比较和修改关联到同一个 Windows 内核事务。
 * 与非事务写方发生冲突时不能无条件重试，事务不可用时也不能降级普通写入。
 * 本模块只提供静态脚本，调用方仍负责物理键白名单和变化前后的精确比较。
 */

/** 仅打开现有物理键，传回随事务一起提交或回滚的句柄。 */
export const REGISTRY_TRANSACTION_SCRIPT = `
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;
public static class PetRegistryTransaction {
  [DllImport("KtmW32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern SafeFileHandle CreateTransaction(IntPtr security, IntPtr guid, uint options, uint level, uint flags, uint timeout, string description);
  [DllImport("KtmW32.dll", SetLastError=true)]
  static extern bool CommitTransaction(SafeFileHandle transaction);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, EntryPoint="RegOpenKeyTransactedW", ExactSpelling=true)]
  static extern int OpenKey(IntPtr hive, string path, uint options, int access, out SafeRegistryHandle key, SafeFileHandle transaction, IntPtr reserved);
  public static SafeFileHandle Begin() {
    SafeFileHandle handle = CreateTransaction(IntPtr.Zero, IntPtr.Zero, 0, 0, 0, 10000, "DSH control");
    if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
    return handle;
  }
  public static RegistryKey Existing(SafeFileHandle transaction, bool user, string path, bool write) {
    SafeRegistryHandle key;
    int status = OpenKey(new IntPtr(user ? unchecked((int)0x80000001) : unchecked((int)0x80000002)), path, 0, write ? 0x2001b : 0x20019, out key, transaction, IntPtr.Zero);
    if (status == 2 || status == 3) return null;
    if (status != 0) throw new Win32Exception(status);
    return RegistryKey.FromHandle(key);
  }
  public static void Commit(SafeFileHandle transaction) {
    if (!CommitTransaction(transaction)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }
}
'@
`;
