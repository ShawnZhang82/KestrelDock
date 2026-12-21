import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  PlatformProvider,
  SandboxProvider,
  SandboxWrapOptions,
  SandboxWrappedCommand,
} from '../core/types.js';
import {
  GenericResourceMonitor,
  GitWorktreeWorkspaceProvider,
  NoopSandboxProvider,
  sanitizeWorkerEnv,
} from './generic.js';
import { canonicalizeSandboxPaths } from './sandbox-paths.js';

export const DEFAULT_WINDOWS_SANDBOX_MAX_PROCESSES = 64;
export const DEFAULT_WINDOWS_SANDBOX_MAX_MEMORY_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB

export interface WindowsRestrictedSandboxOptions {
  powershellBin?: string;
  platform?: NodeJS.Platform;
  maxActiveProcesses?: number;
  maxJobMemoryBytes?: number;
}

export interface WindowsJobWrapperSpec {
  command: string;
  args: string[];
  workdir: string;
  runDir: string;
  sandboxTmpDir: string;
  profile: SandboxWrapOptions['profile'];
  maxActiveProcesses: number;
  maxJobMemoryBytes: number;
}

export function resolveDefaultPowershellBin(): string {
  const sysRoot = process.env['SystemRoot'] ?? process.env['WINDIR'] ?? 'C:\\Windows';
  const candidate = path.win32.join(
    sysRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  try {
    if (process.platform === 'win32' && fs.existsSync(candidate)) {
      return candidate;
    }
  } catch {
    // fallback to PATH lookup
  }
  return 'powershell.exe';
}

/**
 * Generates the self-contained PowerShell + Win32 Job Object runner script.
 *
 * Security & lifecycle properties:
 * - Reads command/args from a UTF-8 JSON spec file (avoids CLI quoting injection).
 * - Creates a Win32 Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`,
 *   `JOB_OBJECT_LIMIT_ACTIVE_PROCESS`, and optional `JOB_OBJECT_LIMIT_JOB_MEMORY`.
 * - Starts the target process suspended via `CreateProcessW` (`CREATE_SUSPENDED`),
 *   assigns it to the Job Object BEFORE resuming, and closes the Job handle on exit
 *   so no orphaned grandchild processes survive normal exit, timeout, or cancellation.
 * - For `readonly_local_only`, snapshots `workdir` before and after execution and
 *   exits with code 126 if unauthorized writes/deletions occurred.
 * - Never claims network isolation: `sandboxType` explicitly reports
 *   `windows_job_restricted_host_net:<profile>`.
 */
export function buildWindowsJobWrapperScript(specPath: string): string {
  const escapedSpecPath = specPath.replace(/'/g, "''");
  return `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)

$specPath = '${escapedSpecPath}'
$specRaw = [System.IO.File]::ReadAllText($specPath, [System.Text.UTF8Encoding]::new($false))
$spec = $specRaw | ConvertFrom-Json

function Get-WorkdirFingerprint {
  param([string]$RootPath, [int]$MaxEntries = 4000)
  $map = @{}
  $items = Get-ChildItem -LiteralPath $RootPath -Recurse -Force -ErrorAction SilentlyContinue |
    Sort-Object FullName |
    Select-Object -First $MaxEntries
  foreach ($item in $items) {
    if ($item.PSIsContainer) {
      $map[$item.FullName] = 'DIR'
    } else {
      $map[$item.FullName] = ('FILE:' + $item.Length + ':' + $item.LastWriteTimeUtc.Ticks)
    }
  }
  return $map
}

function Test-WorkdirMutated {
  param([hashtable]$Before, [hashtable]$After)
  if ($Before.Count -ne $After.Count) { return $true }
  foreach ($k in $Before.Keys) {
    if (-not $After.ContainsKey($k)) { return $true }
    if ($Before[$k] -ne $After[$k]) { return $true }
  }
  return $false
}

$csSource = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class KdkWin32JobRunner {
  private const uint CREATE_SUSPENDED = 0x00000004;
  private const uint CREATE_NO_WINDOW = 0x08000000;
  private const int STARTF_USESTDHANDLES = 0x00000100;
  private const int STD_INPUT_HANDLE = -10;
  private const int STD_OUTPUT_HANDLE = -11;
  private const int STD_ERROR_HANDLE = -12;
  private const uint INFINITE = 0xFFFFFFFF;
  private const int JobObjectExtendedLimitInformation = 9;
  private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
  private const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(
    IntPtr hJob,
    int infoClass,
    ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo,
    uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateProcessW(
    string lpApplicationName,
    StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr GetStdHandle(int nStdHandle);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  public static string QuoteArg(string arg) {
    if (arg == null) return "\\"\\"";
    if (arg.Length == 0) return "\\"\\"";
    bool needsQuotes = false;
    for (int i = 0; i < arg.Length; i++) {
      char c = arg[i];
      if (c == ' ' || c == '\\t' || c == '"') {
        needsQuotes = true;
        break;
      }
    }
    if (!needsQuotes) return arg;
    StringBuilder sb = new StringBuilder();
    sb.Append('"');
    int backslashes = 0;
    for (int i = 0; i < arg.Length; i++) {
      char c = arg[i];
      if (c == '\\\\') {
        backslashes++;
      } else if (c == '"') {
        sb.Append('\\\\', backslashes * 2 + 1);
        sb.Append('"');
        backslashes = 0;
      } else {
        if (backslashes > 0) {
          sb.Append('\\\\', backslashes);
          backslashes = 0;
        }
        sb.Append(c);
      }
    }
    if (backslashes > 0) {
      sb.Append('\\\\', backslashes * 2);
    }
    sb.Append('"');
    return sb.ToString();
  }

  public static int RunInJob(
    string command,
    string[] args,
    string workdir,
    uint maxProcesses,
    ulong maxMemoryBytes) {

    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
    if (hJob == IntPtr.Zero) {
      throw new InvalidOperationException("CreateJobObjectW failed: " + Marshal.GetLastWin32Error());
    }

    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    bool processCreated = false;
    try {
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      uint baseFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      if (maxProcesses > 0) {
        baseFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        info.BasicLimitInformation.ActiveProcessLimit = maxProcesses;
      }
      uint flagsWithMem = baseFlags;
      if (maxMemoryBytes > 0) {
        flagsWithMem |= JOB_OBJECT_LIMIT_JOB_MEMORY;
        info.JobMemoryLimit = new UIntPtr(maxMemoryBytes);
      }
      info.BasicLimitInformation.LimitFlags = flagsWithMem;
      uint size = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));

      if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref info, size)) {
        // Fallback: retry without JobMemoryLimit if nested-job memory limits are stricter on host
        info.BasicLimitInformation.LimitFlags = baseFlags;
        info.JobMemoryLimit = UIntPtr.Zero;
        if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref info, size)) {
          throw new InvalidOperationException("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
        }
      }

      List<string> parts = new List<string>();
      parts.Add(QuoteArg(command));
      if (args != null) {
        for (int i = 0; i < args.Length; i++) {
          parts.Add(QuoteArg(args[i]));
        }
      }
      StringBuilder cmdLine = new StringBuilder(string.Join(" ", parts.ToArray()));

      STARTUPINFO si = new STARTUPINFO();
      si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      si.dwFlags = STARTF_USESTDHANDLES;
      si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
      si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
      si.hStdError = GetStdHandle(STD_ERROR_HANDLE);

      processCreated = CreateProcessW(
        null,
        cmdLine,
        IntPtr.Zero,
        IntPtr.Zero,
        true,
        CREATE_SUSPENDED | CREATE_NO_WINDOW,
        IntPtr.Zero,
        workdir,
        ref si,
        out pi);

      if (!processCreated) {
        throw new InvalidOperationException("CreateProcessW failed: " + Marshal.GetLastWin32Error());
      }

      if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
        int assignErr = Marshal.GetLastWin32Error();
        TerminateProcess(pi.hProcess, 1);
        throw new InvalidOperationException("AssignProcessToJobObject failed: " + assignErr);
      }

      if (ResumeThread(pi.hThread) == 0xFFFFFFFF) {
        int resumeErr = Marshal.GetLastWin32Error();
        TerminateProcess(pi.hProcess, 1);
        throw new InvalidOperationException("ResumeThread failed: " + resumeErr);
      }

      WaitForSingleObject(pi.hProcess, INFINITE);
      uint exitCode = 1;
      GetExitCodeProcess(pi.hProcess, out exitCode);
      return unchecked((int)exitCode);
    } finally {
      if (processCreated) {
        if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
        if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      }
      if (hJob != IntPtr.Zero) CloseHandle(hJob);
    }
  }
}
'@

Add-Type -TypeDefinition $csSource -Language CSharp

$targetCmd = [string]$spec.command
$targetArgs = @()
if ($null -ne $spec.args) {
  foreach ($a in $spec.args) { $targetArgs += [string]$a }
}

# Resolve .cmd/.bat wrappers explicitly via cmd.exe since CreateProcessW does not execute batch scripts directly
$resolvedCmdInfo = Get-Command -Name $targetCmd -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -ne $resolvedCmdInfo -and $resolvedCmdInfo.Source) {
  $ext = [System.IO.Path]::GetExtension($resolvedCmdInfo.Source).ToLowerInvariant()
  if ($ext -eq '.cmd' -or $ext -eq '.bat') {
    $comspec = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }
    $targetArgs = @('/d', '/c', $resolvedCmdInfo.Source) + $targetArgs
    $targetCmd = $comspec
  } else {
    $targetCmd = $resolvedCmdInfo.Source
  }
}

$isReadonly = ($spec.profile -eq 'readonly_local_only')
$beforeFingerprint = $null
if ($isReadonly) {
  $beforeFingerprint = Get-WorkdirFingerprint -RootPath $spec.workdir
}

$exitCode = [KdkWin32JobRunner]::RunInJob(
  $targetCmd,
  [string[]]$targetArgs,
  [string]$spec.workdir,
  [uint32]$spec.maxActiveProcesses,
  [uint64]$spec.maxJobMemoryBytes
)

if ($isReadonly) {
  $afterFingerprint = Get-WorkdirFingerprint -RootPath $spec.workdir
  if (Test-WorkdirMutated -Before $beforeFingerprint -After $afterFingerprint) {
    [Console]::Error.WriteLine("[kdk-windows-sandbox] readonly_workdir_violation: unauthorized mutation detected in $($spec.workdir)")
    exit 126
  }
}

exit $exitCode
`;
}

async function rmDirWithRetry(dirPath: string): Promise<void> {
  const delays = [50, 150, 300];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      await fsp.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY';
      if (!retryable || attempt === delays.length) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/**
 * Native zero-dependency Windows SandboxProvider (`windows_restricted`).
 *
 * Isolation boundary:
 * - Canonical disjoint `workdir`/`runDir` + NTFS symlink/junction rejection
 * - Per-run isolated temp directory (`TMP`/`TEMP`/`TMPDIR`) with guaranteed cleanup
 * - Credential-sanitized environment via `sanitizeWorkerEnv`
 * - Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + process/memory caps)
 * - Post-run read-only workdir mutation guard for `readonly_local_only`
 * - Host network (honestly declared via `windows_job_restricted_host_net:<profile>`)
 */
export class WindowsRestrictedSandboxProvider implements SandboxProvider {
  public readonly name = 'windows_restricted';
  private readonly powershellBin: string;
  private readonly platform: NodeJS.Platform;
  private readonly maxActiveProcesses: number;
  private readonly maxJobMemoryBytes: number;

  constructor(opts: WindowsRestrictedSandboxOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.powershellBin = opts.powershellBin ?? resolveDefaultPowershellBin();
    this.maxActiveProcesses = opts.maxActiveProcesses ?? DEFAULT_WINDOWS_SANDBOX_MAX_PROCESSES;
    this.maxJobMemoryBytes = opts.maxJobMemoryBytes ?? DEFAULT_WINDOWS_SANDBOX_MAX_MEMORY_BYTES;
  }

  public async isAvailable(): Promise<boolean> {
    if (this.platform !== 'win32') return false;
    if (path.win32.isAbsolute(this.powershellBin) || path.isAbsolute(this.powershellBin)) {
      try {
        await fsp.access(this.powershellBin, fs.constants.F_OK);
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }

  public async wrapCommand(
    command: string,
    args: string[],
    options: SandboxWrapOptions,
  ): Promise<SandboxWrappedCommand> {
    if (!(await this.isAvailable())) {
      throw new Error(
        `Windows restricted sandbox ('${this.powershellBin}') is unavailable on platform '${this.platform}'; refusing to silently downgrade sandbox`,
      );
    }

    const { workdir: workdirReal, runDir: runDirReal } = canonicalizeSandboxPaths(
      options.workdir,
      options.runDir,
    );

    const sandboxTmpDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), `kestreldock-sandbox-${path.basename(runDirReal)}-`),
    );

    const specPath = path.join(sandboxTmpDir, 'kdk-job-spec.json');
    const wrapperPath = path.join(sandboxTmpDir, 'kdk-job-wrapper.ps1');
    const spec: WindowsJobWrapperSpec = {
      command,
      args,
      workdir: workdirReal,
      runDir: runDirReal,
      sandboxTmpDir,
      profile: options.profile,
      maxActiveProcesses: this.maxActiveProcesses,
      maxJobMemoryBytes: this.maxJobMemoryBytes,
    };

    try {
      await fsp.writeFile(specPath, JSON.stringify(spec, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await fsp.writeFile(wrapperPath, buildWindowsJobWrapperScript(specPath), {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch (error) {
      await rmDirWithRetry(sandboxTmpDir).catch(() => {});
      throw error;
    }

    return {
      command: this.powershellBin,
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        wrapperPath,
      ],
      env: sanitizeWorkerEnv({
        ...options.env,
        TMPDIR: sandboxTmpDir,
        TMP: sandboxTmpDir,
        TEMP: sandboxTmpDir,
        ...(options.profile === 'readonly_local_only'
          ? { KDK_SANDBOX_READONLY_WORKDIR: '1' }
          : {}),
      }),
      sandboxed: true,
      sandboxType: `windows_job_restricted_host_net:${options.profile}`,
      cleanup: async () => {
        await rmDirWithRetry(sandboxTmpDir);
      },
    };
  }
}

export function createWindowsPlatformProvider(useRestrictedSandbox: boolean): PlatformProvider {
  return {
    os: 'windows',
    sandbox: useRestrictedSandbox
      ? new WindowsRestrictedSandboxProvider()
      : new NoopSandboxProvider(),
    workspace: new GitWorktreeWorkspaceProvider('git_worktree_generic'),
    resources: new GenericResourceMonitor(),
  };
}
