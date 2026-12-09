/**
 * 在同一短期独占写/删除句柄上校验快捷方式并改名。
 * 不重新以路径打开源文件，也不替换目标；这样外部程序无法在校验后换入另一份文件。
 * 无法验证文件标识、内容、时间或受文件系统策略限制时保持原状。
 */

/** 静态 Win32 适配器；调用方只传入白名单目录下的文件名和预览指纹。 */
export const MOVE_VERIFIED_SHORTCUT_SCRIPT = `
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Globalization;
using System.ComponentModel;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class PetShortcutMove {
  [StructLayout(LayoutKind.Sequential)] struct FileInfo {
    public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Created,Accessed,Modified;
    public uint Volume,SizeHigh,SizeLow,Links,IndexHigh,IndexLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)] static extern SafeFileHandle CreateFileW(string path,uint access,uint share,IntPtr security,uint disposition,uint flags,IntPtr template);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle file,out FileInfo info);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetFileInformationByHandle(SafeFileHandle file,int kind,byte[] buffer,uint length);
  public static bool Move(string from,string to,string expected) {
    if (!String.Equals(Path.GetDirectoryName(from),Path.GetDirectoryName(to),StringComparison.OrdinalIgnoreCase)) return false;
    using (var handle = CreateFileW(from,0x80010000,1,IntPtr.Zero,3,0x00200000,IntPtr.Zero)) {
      if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      FileInfo info; if (!GetFileInformationByHandle(handle,out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
      if ((info.Attributes & 0x410) != 0 || info.SizeHigh != 0 || info.SizeLow > 1048576) return false;
      using (var stream = new FileStream(handle,FileAccess.Read)) using (var sha=SHA256.Create()) {
        ulong index=((ulong)info.IndexHigh<<32)|info.IndexLow;
        long ticks=((long)info.Modified.dwHighDateTime<<32)|(uint)info.Modified.dwLowDateTime;
        string digest=BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
        string actual=String.Format(CultureInfo.InvariantCulture,"{0}:{1}:{2}:{3}", info.Volume,index,(ticks-116444736000000000L)*100L,digest);
        if (!String.Equals(actual,expected,StringComparison.Ordinal)) return false;
        byte[] name=Encoding.Unicode.GetBytes(Path.GetFullPath(to));
        int lengthOffset=2*IntPtr.Size, nameOffset=lengthOffset+4;
        // FILE_RENAME_INFO 的 ReplaceIfExists 和 RootDirectory 保持零：目的全路径已限定同目录，不可替换。
        byte[] buffer=new byte[nameOffset+name.Length];
        Buffer.BlockCopy(BitConverter.GetBytes(name.Length),0,buffer,lengthOffset,4);
        Buffer.BlockCopy(name,0,buffer,nameOffset,name.Length);
        if (!SetFileInformationByHandle(handle,3,buffer,(uint)buffer.Length)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return true;
      }
    }
  }
}
'@
if (![PetShortcutMove]::Move($env:DSH_MOVE_FROM,$env:DSH_MOVE_TO,$env:DSH_MOVE_EXPECTED)) { exit 12 }
`;
