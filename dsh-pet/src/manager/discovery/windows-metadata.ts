/**
 * Windows 只读属性与哈希适配器。固定 PowerShell 程序从标准输入接收数据，路径不参与脚本解释。
 * 属性不可得即跳过；哈希仅在禁止跟随重解析、禁止召回且拒绝并发写入的句柄上执行。
 * 空闲自动退出；超时或协议错误销毁子进程，后续请求重新建立。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';

const PROGRAM = String.raw`
$ErrorActionPreference='Stop'
# REPARSE_POINT | OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS
while ($null -ne ($line=[Console]::ReadLine())) {
 try {
  $r=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
  $p=[string]$r.path
  $drive=New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($p));if($drive.DriveType -notin @('Fixed','Removable','Ram')){throw 'non-local'}
  $chain=New-Object 'System.Collections.Generic.Stack[string]'
  for($a=$p;$a;$a=[IO.Path]::GetDirectoryName($a)){ $chain.Push($a) }
  while($chain.Count){$attr=[int][IO.File]::GetAttributes($chain.Pop()); if(($attr -band 0x441400) -ne 0){throw 'unsafe'}}
  if ($r.kind -eq 'attributes') {$value=$attr} else {
   if (-not ('DshSafeHash' -as [type])) { Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class DshSafeHash {
 [StructLayout(LayoutKind.Sequential)] struct Info { public uint Attr; public longDummy Create,Access,Write; public uint Volume,SizeHi,SizeLo,Links,IndexHi,IndexLo; }
 [StructLayout(LayoutKind.Sequential)] struct longDummy { public uint Lo,Hi; }
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFile(string name,uint access,uint share,IntPtr sa,uint disposition,uint flags,IntPtr template);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle h,out Info info);
 public static string Run(string file,string kind,ulong inode,ulong device,long size,long mtime,int limit) {
  using(var h=CreateFile(file,0x80000000,1,IntPtr.Zero,3,0x00300000,IntPtr.Zero)) {
   Info i; if(h.IsInvalid || !GetFileInformationByHandle(h,out i) || (i.Attr & 0x441410)!=0 || i.Links!=1 || (((ulong)i.IndexHi<<32)|i.IndexLo)!=inode || i.Volume!=device || (((long)i.SizeHi<<32)|i.SizeLo)!=size || (((long)i.Write.Hi<<32)|i.Write.Lo)!=mtime) throw new IOException();
   using(var s=new FileStream(h,FileAccess.Read,1,false)) using(var hash=SHA256.Create()) {
    if(kind=="prefix") {if(limit<0 || limit>524288)throw new IOException();byte[] data=new byte[(int)Math.Min(size,limit)];int off=0;while(off<data.Length){int got=s.Read(data,off,data.Length-off);if(got<=0)throw new EndOfStreamException();off+=got;}return Convert.ToBase64String(data);}
    byte[] b=new byte[65536]; long pos=0; while(pos<size){
     if(kind=="partial" && pos==4096 && size>8192){pos=size-4096;s.Position=pos;}
     int count=(int)Math.Min(kind=="partial"?4096:65536,size-pos);int n=s.Read(b,0,count);if(n<=0)throw new EndOfStreamException();
     hash.TransformBlock(b,0,n,b,0);pos+=n;
    }
    hash.TransformFinalBlock(b,0,0);return BitConverter.ToString(hash.Hash).Replace("-", "").ToLowerInvariant();
   }
  }
 }
}
'@
   }
   $value=[DshSafeHash]::Run($p,$r.kind,[uint64]$r.ino,[uint64]$r.dev,[long]$r.sizeBytes,[long]$r.filetime,[int]$r.limit)
  }
  [Console]::WriteLine((@{id=$r.id;value=$value}|ConvertTo-Json -Compress))
 } catch { [Console]::WriteLine((@{id=$r.id;error='unavailable'}|ConvertTo-Json -Compress)) }
}
`;

type Response = { id: number; value?: number | string };
let worker: ChildProcessWithoutNullStreams | undefined;
let serial = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
const pending = new Map<number, (reply?: Response) => void>();
function stop(child: ChildProcessWithoutNullStreams) {
  if (worker !== child) return;
  worker = undefined;
  clearTimeout(idle);
  child.kill();
  for (const done of [...pending.values()]) done();
}
function start() {
  if (worker) return worker;
  const exe = path.join(
    process.env.SystemRoot || 'C:/Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const child = spawn(
    exe,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PROGRAM, 'utf16le').toString('base64')],
    { windowsHide: true, shell: false },
  );
  worker = child;
  child.stderr.resume();
  child.stdin.on('error', () => stop(child));
  child.on('error', () => stop(child));
  child.on('exit', () => stop(child));
  let tail = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (part: string) => {
    tail += part;
    if (tail.length > 750000) {
      stop(child);
      return;
    }
    let end = tail.indexOf('\n');
    while (end >= 0) {
      const line = tail.slice(0, end).trim();
      tail = tail.slice(end + 1);
      try {
        const reply = JSON.parse(line) as Response;
        pending.get(reply.id)?.(reply);
      } catch {
        stop(child);
        return;
      }
      end = tail.indexOf('\n');
    }
  });
  return child;
}
/** 传递只读属性或句柄哈希请求；响应超时即终止，绝不降级为普通文件读取。 */
export async function windowsMetadataRequest(
  request: {
    path: string;
    kind: 'attributes' | 'partial' | 'full' | 'prefix';
    limit?: number;
    ino?: string;
    dev?: string;
    sizeBytes?: number;
    filetime?: string;
  },
  timeoutMs = 5000,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (pending.size >= 32) throw new Error('属性查询繁忙');
  const child = start();
  const id = ++serial;
  clearTimeout(idle);
  return new Promise<number | string>((resolve, reject) => {
    const cancel = () => stop(child);
    const timer = setTimeout(cancel, Math.max(1, timeoutMs));
    signal?.addEventListener('abort', cancel, { once: true });
    pending.set(id, (reply) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      pending.delete(id);
      if (worker === child && !pending.size) {
        idle = setTimeout(() => stop(child), 300);
        idle.unref();
      }
      if (reply?.value !== undefined) resolve(reply.value);
      else reject(new Error('无法确认只读文件身份或属性'));
    });
    child.stdin.write(Buffer.from(JSON.stringify({ ...request, id })).toString('base64') + '\n');
  });
}
