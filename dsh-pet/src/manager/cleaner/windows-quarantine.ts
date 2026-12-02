/** Windows 专用的同目录、按文件句柄、禁止覆盖的可恢复改名；不调用删除 API。 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { FileIdentity } from '../discovery/metadata.ts';

// Win32 的路径回收接口无法比较文件身份后原子执行；此入口仅执行用户单独确认的隔离或还原。
const SCRIPT = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class PetFileMove {
  [StructLayout(LayoutKind.Sequential)] struct ByHandle { public uint Attr, BirthLo, BirthHi, AccessLo, AccessHi, WriteLo, WriteHi, Vol, SizeHi, SizeLo, Links, IndexHi, IndexLo; }
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long Created, Accessed, Written, Changed; public uint Attributes; }
  [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateFile(string p,uint access,uint share,IntPtr sa,uint disp,uint flags,IntPtr template);
  [DllImport("kernel32", SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle h,out ByHandle info);
  [DllImport("kernel32", SetLastError=true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h,int kind,out Basic info,uint len);
  [DllImport("kernel32", SetLastError=true)] static extern bool SetFileInformationByHandle(SafeFileHandle h,int kind,IntPtr info,uint len);
  static Exception Refused() {return new IOException("File identity, scope or destination unavailable: "+Marshal.GetLastWin32Error());}
  static ulong Pair(uint hi,uint lo){return ((ulong)hi<<32)|lo;}
  static string Ns(long ticks){return ((ticks-116444736000000000L)*100L).ToString();}
  static void Verify(SafeFileHandle h,string dev,string ino,string size,string mtime,string ctime,string attr) {
    ByHandle fi; Basic basic;
    if(h.IsInvalid || !GetFileInformationByHandle(h,out fi) || !GetFileInformationByHandleEx(h,0,out basic,(uint)Marshal.SizeOf(typeof(Basic)))) throw Refused();
    if((fi.Attr&0x441410)!=0 || fi.Links!=1 || fi.Vol.ToString()!=dev || Pair(fi.IndexHi,fi.IndexLo).ToString()!=ino ||
       Pair(fi.SizeHi,fi.SizeLo).ToString()!=size || Ns(basic.Written)!=mtime || (ctime!="" && Ns(basic.Changed)!=ctime) || fi.Attr.ToString()!=attr) throw Refused();
  }
  public static void Move(string src,string dest,string dev,string ino,string size,string mtime,string ctime,string attr,string keeper,string kdev,string kino,string ksize,string kmtime,string kctime,string kattr) {
    if(Path.GetDirectoryName(src)!=Path.GetDirectoryName(dest) || src.StartsWith(@"\\") || src.Substring(2).Contains(":")) throw Refused();
    var pins=new List<SafeFileHandle>();
    try {
      var dirs=new Stack<string>(); foreach(string file in new string[]{src,keeper}){if(String.IsNullOrEmpty(file))continue; for(var d=new DirectoryInfo(Path.GetDirectoryName(file));d!=null;d=d.Parent) dirs.Push(d.FullName);}
      foreach(string d in dirs) {
        var pin=CreateFile(d,0x80,1,IntPtr.Zero,3,0x02200000,IntPtr.Zero); pins.Add(pin); ByHandle di;
        if(pin.IsInvalid || !GetFileInformationByHandle(pin,out di) || (di.Attr&0x441400)!=0 || (di.Attr&16)==0) throw Refused();
      }
      if(!String.IsNullOrEmpty(keeper)) {
        var retained=CreateFile(keeper,0x80,1,IntPtr.Zero,3,0x00200000,IntPtr.Zero); pins.Add(retained);
        Verify(retained,kdev,kino,ksize,kmtime,kctime,kattr);
      }
      using(var h=CreateFile(src,0x10080,1,IntPtr.Zero,3,0x00200000,IntPtr.Zero)) {
        Verify(h,dev,ino,size,mtime,ctime,attr);
        byte[] name=Encoding.Unicode.GetBytes(dest); int rootOffset=IntPtr.Size, lengthOffset=rootOffset+IntPtr.Size, nameOffset=lengthOffset+4;
        Console.WriteLine("READY"); Console.Out.Flush(); if(Console.ReadLine()!="CONFIRM") throw Refused();
        int bytes=nameOffset+name.Length+2; IntPtr buffer=Marshal.AllocHGlobal(bytes);
        try { Marshal.Copy(new byte[bytes],0,buffer,bytes); Marshal.WriteInt32(buffer,lengthOffset,name.Length); Marshal.Copy(name,0,IntPtr.Add(buffer,nameOffset),name.Length);
          if(!SetFileInformationByHandle(h,3,buffer,(uint)bytes)) throw Refused();
        } finally {Marshal.FreeHGlobal(buffer);}
      }
    } finally {foreach(var pin in pins) pin.Dispose();}
  }
}
'@
$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())) | ConvertFrom-Json
[PetFileMove]::Move($p.src,$p.dest,$p.dev,$p.ino,$p.size,$p.mtime,$p.ctime,$p.attr,$p.keeper,$p.kdev,$p.kino,$p.ksize,$p.kmtime,$p.kctime,$p.kattr)
`;

/** 只允许同一已核对的普通文件改名；目标已存在、平台不支持、属性不明均失败。 */
export async function renameConfirmedFile(
  src: string,
  dest: string,
  expected: FileIdentity,
  restore = false,
  isCurrent: () => boolean = () => true,
  keeper?: { path: string; identity: FileIdentity },
): Promise<void> {
  if (
    process.platform !== 'win32' ||
    expected.windowsAttributes === null ||
    expected.ino === '0' ||
    path.dirname(src) !== path.dirname(dest)
  )
    throw new Error('平台不支持按身份无覆盖隔离');
  const exe = path.win32.join(
    process.env.SystemRoot ?? 'C:/Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const payload = Buffer.from(
    JSON.stringify({
      keeper: keeper?.path,
      kdev: keeper?.identity.dev,
      kino: keeper?.identity.ino,
      ksize: String(keeper?.identity.sizeBytes),
      kmtime: keeper?.identity.mtimeNs,
      kctime: keeper?.identity.ctimeNs,
      kattr: String(keeper?.identity.windowsAttributes),
      src,
      dest,
      dev: expected.dev,
      ino: expected.ino,
      size: String(expected.sizeBytes),
      mtime: expected.mtimeNs,
      ctime: restore ? '' : expected.ctimeNs,
      attr: String(expected.windowsAttributes),
    }),
  ).toString('base64');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      exe,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 20_000 },
    );
    child.once('error', reject);
    child.stdin.on('error', () => {});
    child.stdin.write(payload + '\n');
    let ready = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      ready += chunk;
      if (ready.includes('READY')) {
        child.stdin.end(isCurrent() ? 'CONFIRM\n' : 'CANCEL\n');
      }
    });
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error('身份、目录锁或目标位置已变化，未覆盖任何文件')),
    );
  });
}
