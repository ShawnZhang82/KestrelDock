import path from 'node:path';
import {
  isSafeDeploymentInstallRoot,
  WINDOWS_USER_INSTALL_ROOT_PREFIX,
  type DeploymentProfileV1,
} from './deployment-profile.js';
import { ACTIVE_RELEASE_POINTER_FILE } from './release-pointer.js';
import type { NodeCapabilitySnapshotV1 } from './node-capabilities.js';

export interface PlatformArtifactMetadata {
  version: string;
  gitCommit: string;
  platform: 'linux' | 'macos' | 'windows' | 'any';
  arch: string;
  sha256: string;
}

export interface PlatformInstallPlan {
  adapter: DeploymentProfileV1['adapter'];
  serviceManager: DeploymentProfileV1['install']['service_manager'];
  serviceName: string;
  installRoot: string;
  releaseDirName: string;
  currentSymlinkPath: string;
  activePointerPath?: string;
  entrypointRelativePath: string;
  serviceUnitPath: string;
  restartMechanism: string;
}

export interface PlatformCompatibilityResult {
  compatible: boolean;
  reasonCode?:
    | 'adapter_mismatch'
    | 'platform_os_mismatch'
    | 'platform_arch_mismatch'
    | 'service_manager_mismatch'
    | 'development_deployment_disabled'
    | 'artifact_platform_mismatch'
    | 'artifact_arch_mismatch'
    | 'capability_os_mismatch'
    | 'capability_arch_mismatch';
}

export interface DeploymentPlatformAdapter {
  readonly id: DeploymentProfileV1['adapter'];
  readonly supportedOs: readonly DeploymentProfileV1['platform']['os'][];
  readonly serviceManager: DeploymentProfileV1['install']['service_manager'];
  validateCompatibility(
    profile: DeploymentProfileV1,
    options?: {
      artifact?: PlatformArtifactMetadata;
      capabilitySnapshot?: NodeCapabilitySnapshotV1 | null;
    },
  ): PlatformCompatibilityResult;
  buildInstallPlan(
    profile: DeploymentProfileV1,
    artifact: PlatformArtifactMetadata,
  ): PlatformInstallPlan;
  renderServiceDefinition(
    profile: DeploymentProfileV1,
    options: {
      nodeExecutable: string;
      host: string;
      port: number;
      allowWorkspace: string;
      serviceUser?: string;
    },
  ): string;
}

const SAFE_PATH_RE = /^[A-Za-z0-9_./:-]+$/;
const SAFE_WINDOWS_PATH_RE = /^[A-Za-z]:\\[A-Za-z0-9_. \\/-]+$/;
const SAFE_SERVICE_RE = /^[A-Za-z0-9_.@-]{1,128}$/;

function assertSafePath(label: string, value: string): void {
  if (!path.posix.isAbsolute(value) || !SAFE_PATH_RE.test(value) || value.includes('..')) {
    throw new Error(`Unsafe ${label} path`);
  }
}

function assertSafeWindowsPath(label: string, value: string): void {
  if (!SAFE_WINDOWS_PATH_RE.test(value) || value.includes('..')) {
    throw new Error(`Unsafe Windows ${label} path`);
  }
}

function assertSafeWindowsInstallRoot(value: string): void {
  if (!isSafeDeploymentInstallRoot('windows', value)) {
    throw new Error('Unsafe Windows install_root path');
  }
}

function validateCapabilitySnapshotMatch(
  profile: DeploymentProfileV1,
  snapshot?: NodeCapabilitySnapshotV1 | null,
): PlatformCompatibilityResult | null {
  if (!snapshot) return null;
  const osFact = snapshot.capabilities.find((fact) => fact.key === 'platform.os');
  if (osFact && osFact.evidence.state !== 'unknown' && osFact.evidence.state !== 'unsupported') {
    const observedOs = String(osFact.value ?? '').toLowerCase();
    const expectedOs =
      profile.platform.os === 'macos'
        ? 'darwin'
        : profile.platform.os === 'windows'
          ? 'win32'
          : profile.platform.os;
    if (observedOs && observedOs !== expectedOs && observedOs !== profile.platform.os) {
      return { compatible: false, reasonCode: 'capability_os_mismatch' };
    }
  }
  const archFact = snapshot.capabilities.find((fact) => fact.key === 'platform.arch');
  if (archFact && archFact.evidence.state !== 'unknown' && archFact.evidence.state !== 'unsupported') {
    const observedArch = String(archFact.value ?? '').toLowerCase();
    if (observedArch && observedArch !== profile.platform.architecture.toLowerCase()) {
      return { compatible: false, reasonCode: 'capability_arch_mismatch' };
    }
  }
  return null;
}

function validateArtifactMatch(
  profile: DeploymentProfileV1,
  artifact?: PlatformArtifactMetadata,
): PlatformCompatibilityResult | null {
  if (!artifact) return null;
  if (artifact.platform !== 'any' && artifact.platform !== profile.platform.os) {
    return { compatible: false, reasonCode: 'artifact_platform_mismatch' };
  }
  if (artifact.arch.toLowerCase() !== 'any' && artifact.arch.toLowerCase() !== profile.platform.architecture.toLowerCase()) {
    return { compatible: false, reasonCode: 'artifact_arch_mismatch' };
  }
  return null;
}

/** Standard Linux systemd deployment adapter selected strictly from verified platform/service capability. */
export class LinuxSystemdDeploymentAdapter implements DeploymentPlatformAdapter {
  public readonly id = 'linux_systemd' as const;
  public readonly supportedOs = ['linux'] as const;
  public readonly serviceManager = 'systemd' as const;

  public validateCompatibility(
    profile: DeploymentProfileV1,
    options?: {
      artifact?: PlatformArtifactMetadata;
      capabilitySnapshot?: NodeCapabilitySnapshotV1 | null;
    },
  ): PlatformCompatibilityResult {
    if (profile.adapter !== this.id) return { compatible: false, reasonCode: 'adapter_mismatch' };
    if (profile.platform.os !== 'linux') return { compatible: false, reasonCode: 'platform_os_mismatch' };
    if (profile.install.service_manager !== 'systemd') {
      return { compatible: false, reasonCode: 'service_manager_mismatch' };
    }
    if (profile.purpose === 'development' || !profile.deploy_enabled) {
      return { compatible: false, reasonCode: 'development_deployment_disabled' };
    }
    const capCheck = validateCapabilitySnapshotMatch(profile, options?.capabilitySnapshot);
    if (capCheck) return capCheck;
    const artCheck = validateArtifactMatch(profile, options?.artifact);
    if (artCheck) return artCheck;
    return { compatible: true };
  }

  public buildInstallPlan(
    profile: DeploymentProfileV1,
    artifact: PlatformArtifactMetadata,
  ): PlatformInstallPlan {
    assertSafePath('install_root', profile.install.install_root);
    if (!SAFE_SERVICE_RE.test(profile.install.service_name)) {
      throw new Error('Unsafe systemd service name');
    }
    const releaseDirName = `v${artifact.version}-${artifact.gitCommit.slice(0, 12)}`;
    return {
      adapter: this.id,
      serviceManager: this.serviceManager,
      serviceName: profile.install.service_name,
      installRoot: profile.install.install_root,
      releaseDirName,
      currentSymlinkPath: path.posix.join(profile.install.install_root, 'current'),
      entrypointRelativePath: 'dist/dispatcher/cli/index.js',
      serviceUnitPath: `/etc/systemd/system/${profile.install.service_name}`,
      restartMechanism: `systemctl restart ${profile.install.service_name}`,
    };
  }

  public renderServiceDefinition(
    profile: DeploymentProfileV1,
    options: {
      nodeExecutable: string;
      host: string;
      port: number;
      allowWorkspace: string;
      serviceUser?: string;
    },
  ): string {
    assertSafePath('install_root', profile.install.install_root);
    assertSafePath('nodeExecutable', options.nodeExecutable);
    assertSafePath('allowWorkspace', options.allowWorkspace);
    const user = options.serviceUser ?? 'ubuntu';
    const currentDir = path.posix.join(profile.install.install_root, 'current');
    const cli = path.posix.join(currentDir, 'dist/dispatcher/cli/index.js');
    return [
      '[Unit]',
      `Description=KestrelDock Compute Node (${profile.node_id})`,
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `User=${user}`,
      `WorkingDirectory=${currentDir}`,
      `ExecStart=${options.nodeExecutable} ${cli} serve --host ${options.host} --port ${options.port} --node-id ${profile.node_id} --allow-workspace ${options.allowWorkspace}`,
      'Restart=on-failure',
      'RestartSec=3',
      'KillMode=control-group',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      '',
    ].join('\n');
  }
}

/**
 * Standard macOS launchd (LaunchAgent / LaunchDaemon) adapter.
 * Generic for any explicitly authorized macOS node; development-purpose nodes
 * (including mac-m5 with deploy_enabled=false) always fail closed.
 */
export class MacosLaunchdDeploymentAdapter implements DeploymentPlatformAdapter {
  public readonly id = 'macos_launchd' as const;
  public readonly supportedOs = ['macos'] as const;
  public readonly serviceManager = 'launchd' as const;

  public validateCompatibility(
    profile: DeploymentProfileV1,
    options?: {
      artifact?: PlatformArtifactMetadata;
      capabilitySnapshot?: NodeCapabilitySnapshotV1 | null;
    },
  ): PlatformCompatibilityResult {
    if (profile.adapter !== this.id) return { compatible: false, reasonCode: 'adapter_mismatch' };
    if (profile.platform.os !== 'macos') return { compatible: false, reasonCode: 'platform_os_mismatch' };
    if (profile.install.service_manager !== 'launchd') {
      return { compatible: false, reasonCode: 'service_manager_mismatch' };
    }
    if (profile.purpose === 'development' || !profile.deploy_enabled) {
      return { compatible: false, reasonCode: 'development_deployment_disabled' };
    }
    const capCheck = validateCapabilitySnapshotMatch(profile, options?.capabilitySnapshot);
    if (capCheck) return capCheck;
    const artCheck = validateArtifactMatch(profile, options?.artifact);
    if (artCheck) return artCheck;
    return { compatible: true };
  }

  public buildInstallPlan(
    profile: DeploymentProfileV1,
    artifact: PlatformArtifactMetadata,
  ): PlatformInstallPlan {
    assertSafePath('install_root', profile.install.install_root);
    if (!SAFE_SERVICE_RE.test(profile.install.service_name)) {
      throw new Error('Unsafe launchd service label');
    }
    const releaseDirName = `v${artifact.version}-${artifact.gitCommit.slice(0, 12)}`;
    return {
      adapter: this.id,
      serviceManager: this.serviceManager,
      serviceName: profile.install.service_name,
      installRoot: profile.install.install_root,
      releaseDirName,
      currentSymlinkPath: path.posix.join(profile.install.install_root, 'current'),
      entrypointRelativePath: 'dist/dispatcher/cli/index.js',
      serviceUnitPath: `~/Library/LaunchAgents/${profile.install.service_name}.plist`,
      restartMechanism: `launchctl kickstart -k gui/$(id -u)/${profile.install.service_name}`,
    };
  }

  public renderServiceDefinition(
    profile: DeploymentProfileV1,
    options: {
      nodeExecutable: string;
      host: string;
      port: number;
      allowWorkspace: string;
    },
  ): string {
    assertSafePath('install_root', profile.install.install_root);
    assertSafePath('nodeExecutable', options.nodeExecutable);
    assertSafePath('allowWorkspace', options.allowWorkspace);
    const currentDir = path.posix.join(profile.install.install_root, 'current');
    const cli = path.posix.join(currentDir, 'dist/dispatcher/cli/index.js');
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      `  <string>${profile.install.service_name}</string>`,
      '  <key>WorkingDirectory</key>',
      `  <string>${currentDir}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      `    <string>${options.nodeExecutable}</string>`,
      `    <string>${cli}</string>`,
      '    <string>serve</string>',
      '    <string>--host</string>',
      `    <string>${options.host}</string>`,
      '    <string>--port</string>',
      `    <string>${options.port}</string>`,
      '    <string>--node-id</string>',
      `    <string>${profile.node_id}</string>`,
      '    <string>--allow-workspace</string>',
      `    <string>${options.allowWorkspace}</string>`,
      '  </array>',
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '  <key>KeepAlive</key>',
      '  <true/>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
  }
}

/** Standard container runtime adapter for immutable image/release deployments. */
export class ContainerRuntimeDeploymentAdapter implements DeploymentPlatformAdapter {
  public readonly id = 'container_runtime' as const;
  public readonly supportedOs = ['linux', 'macos'] as const;
  public readonly serviceManager = 'container_runtime' as const;

  public validateCompatibility(
    profile: DeploymentProfileV1,
    options?: {
      artifact?: PlatformArtifactMetadata;
      capabilitySnapshot?: NodeCapabilitySnapshotV1 | null;
    },
  ): PlatformCompatibilityResult {
    if (profile.adapter !== this.id) return { compatible: false, reasonCode: 'adapter_mismatch' };
    if (!this.supportedOs.includes(profile.platform.os as 'linux' | 'macos')) {
      return { compatible: false, reasonCode: 'platform_os_mismatch' };
    }
    if (profile.install.service_manager !== 'container_runtime') {
      return { compatible: false, reasonCode: 'service_manager_mismatch' };
    }
    if (profile.purpose === 'development' || !profile.deploy_enabled) {
      return { compatible: false, reasonCode: 'development_deployment_disabled' };
    }
    const capCheck = validateCapabilitySnapshotMatch(profile, options?.capabilitySnapshot);
    if (capCheck) return capCheck;
    const artCheck = validateArtifactMatch(profile, options?.artifact);
    if (artCheck) return artCheck;
    return { compatible: true };
  }

  public buildInstallPlan(
    profile: DeploymentProfileV1,
    artifact: PlatformArtifactMetadata,
  ): PlatformInstallPlan {
    assertSafePath('install_root', profile.install.install_root);
    const releaseDirName = `v${artifact.version}-${artifact.gitCommit.slice(0, 12)}`;
    return {
      adapter: this.id,
      serviceManager: this.serviceManager,
      serviceName: profile.install.service_name,
      installRoot: profile.install.install_root,
      releaseDirName,
      currentSymlinkPath: path.posix.join(profile.install.install_root, 'current'),
      entrypointRelativePath: 'dist/dispatcher/cli/index.js',
      serviceUnitPath: path.posix.join(profile.install.install_root, `${profile.install.service_name}.container.json`),
      restartMechanism: `container replace ${profile.install.service_name}`,
    };
  }

  public renderServiceDefinition(
    profile: DeploymentProfileV1,
    options: {
      nodeExecutable: string;
      host: string;
      port: number;
      allowWorkspace: string;
    },
  ): string {
    return JSON.stringify({
      schema_version: 1,
      service_name: profile.install.service_name,
      node_id: profile.node_id,
      install_root: profile.install.install_root,
      command: [
        options.nodeExecutable,
        'dist/dispatcher/cli/index.js',
        'serve',
        '--host',
        options.host,
        '--port',
        String(options.port),
        '--node-id',
        profile.node_id,
        '--allow-workspace',
        options.allowWorkspace,
      ],
    }, null, 2) + '\n';
  }
}

/**
 * Standard Windows Scheduled Task deployment adapter for non-admin, logon-persistent
 * background compute nodes (matches `scripts/windows/install-service.ps1`).
 */
export class WindowsScheduledTaskDeploymentAdapter implements DeploymentPlatformAdapter {
  public readonly id = 'windows_scheduled_task' as const;
  public readonly supportedOs = ['windows'] as const;
  public readonly serviceManager = 'scheduled_task' as const;

  public validateCompatibility(
    profile: DeploymentProfileV1,
    options?: {
      artifact?: PlatformArtifactMetadata;
      capabilitySnapshot?: NodeCapabilitySnapshotV1 | null;
    },
  ): PlatformCompatibilityResult {
    if (profile.adapter !== this.id) return { compatible: false, reasonCode: 'adapter_mismatch' };
    if (profile.platform.os !== 'windows') return { compatible: false, reasonCode: 'platform_os_mismatch' };
    if (profile.install.service_manager !== 'scheduled_task') {
      return { compatible: false, reasonCode: 'service_manager_mismatch' };
    }
    if (profile.purpose === 'development' || !profile.deploy_enabled) {
      return { compatible: false, reasonCode: 'development_deployment_disabled' };
    }
    const capCheck = validateCapabilitySnapshotMatch(profile, options?.capabilitySnapshot);
    if (capCheck) return capCheck;
    const artCheck = validateArtifactMatch(profile, options?.artifact);
    if (artCheck) return artCheck;
    return { compatible: true };
  }

  public buildInstallPlan(
    profile: DeploymentProfileV1,
    artifact: PlatformArtifactMetadata,
  ): PlatformInstallPlan {
    assertSafeWindowsInstallRoot(profile.install.install_root);
    if (!SAFE_SERVICE_RE.test(profile.install.service_name)) {
      throw new Error('Unsafe Windows Scheduled Task name');
    }
    const releaseDirName = `v${artifact.version}-${artifact.gitCommit.slice(0, 12)}`;
    return {
      adapter: this.id,
      serviceManager: this.serviceManager,
      serviceName: profile.install.service_name,
      installRoot: profile.install.install_root,
      releaseDirName,
      currentSymlinkPath: path.win32.join(profile.install.install_root, 'current'),
      activePointerPath: path.win32.join(profile.install.install_root, ACTIVE_RELEASE_POINTER_FILE),
      entrypointRelativePath: 'dist/dispatcher/cli/index.js',
      serviceUnitPath: path.win32.join(profile.install.install_root, 'run-kdk-serve.ps1'),
      restartMechanism: `powershell -NoProfile -ExecutionPolicy Bypass -Command "Stop-ScheduledTask -TaskName '${profile.install.service_name}' -ErrorAction SilentlyContinue; Start-ScheduledTask -TaskName '${profile.install.service_name}'"`,
    };
  }

  public renderServiceDefinition(
    profile: DeploymentProfileV1,
    options: {
      nodeExecutable: string;
      host: string;
      port: number;
      allowWorkspace: string;
    },
  ): string {
    assertSafeWindowsInstallRoot(profile.install.install_root);
    assertSafeWindowsPath('nodeExecutable', options.nodeExecutable);
    assertSafeWindowsPath('allowWorkspace', options.allowWorkspace);
    if (!SAFE_SERVICE_RE.test(profile.install.service_name)) {
      throw new Error('Unsafe Windows Scheduled Task name');
    }
    const usesLocalAppData = profile.install.install_root.startsWith(WINDOWS_USER_INSTALL_ROOT_PREFIX);
    const localAppDataSuffix = usesLocalAppData
      ? profile.install.install_root.slice(WINDOWS_USER_INSTALL_ROOT_PREFIX.length)
      : '';
    const installRootExpr = usesLocalAppData
      ? `Join-Path $env:LOCALAPPDATA '${localAppDataSuffix}'`
      : `'${profile.install.install_root}'`;
    const currentDir = path.win32.join(profile.install.install_root, 'current');
    const logsDir = path.win32.join(profile.install.install_root, 'logs');
    const stopFlag = path.win32.join(profile.install.install_root, '.stop-serve');
    const stdoutLog = path.win32.join(logsDir, 'kdk-serve.log');
    const stderrLog = path.win32.join(logsDir, 'kdk-serve.err.log');
    return [
      '# KestrelDock Windows Scheduled Task Watchdog Launcher',
      `# TaskName: ${profile.install.service_name}`,
      `# NodeId: ${profile.node_id}`,
      "$ErrorActionPreference = 'Continue'",
      `$installRoot = ${installRootExpr}`,
      `$pointerPath = Join-Path $installRoot '${ACTIVE_RELEASE_POINTER_FILE}'`,
      "$releasesDir = Join-Path $installRoot 'releases'",
      usesLocalAppData ? "$logsDir = Join-Path $installRoot 'logs'" : `$logsDir = '${logsDir}'`,
      usesLocalAppData ? "$stopFlag = Join-Path $installRoot '.stop-serve'" : `$stopFlag = '${stopFlag}'`,
      usesLocalAppData ? "$stdoutLog = Join-Path $logsDir 'kdk-serve.log'" : `$stdoutLog = '${stdoutLog}'`,
      usesLocalAppData ? "$stderrLog = Join-Path $logsDir 'kdk-serve.err.log'" : `$stderrLog = '${stderrLog}'`,
      `$port = ${options.port}`,
      'New-Item -ItemType Directory -Force -Path $logsDir | Out-Null',
      'Remove-Item -LiteralPath $stopFlag -Force -ErrorAction SilentlyContinue',
      "$env:PYTHONUTF8 = '1'",
      "$env:PYTHONIOENCODING = 'utf-8'",
      "$safeReleaseRe = '^v[0-9]+\\\\.[0-9]+\\\\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?' + [char]36",
      'function Save-ReleasePointerAtomic([object]$ptr) {',
      '  $tmpPath = "$pointerPath.$PID.tmp"',
      '  $json = ($ptr | ConvertTo-Json -Depth 6) + [char]10',
      '  [System.IO.File]::WriteAllText($tmpPath, $json, (New-Object System.Text.UTF8Encoding($false)))',
      '  Move-Item -LiteralPath $tmpPath -Destination $pointerPath -Force',
      '}',
      'function Resolve-LaunchTarget {',
      '  if (Test-Path -LiteralPath $pointerPath) {',
      '    try {',
      '      $ptr = Get-Content -LiteralPath $pointerPath -Raw -Encoding UTF8 | ConvertFrom-Json',
      '      $activeRel = [string]$ptr.active',
      '      $pendingRel = if ($null -ne $ptr.pending) { [string]$ptr.pending } else { "" }',
      '      $attempts = if ($null -ne $ptr.pending_attempts) { [int]$ptr.pending_attempts } else { 0 }',
      '      $maxAttempts = if ($null -ne $ptr.max_pending_attempts -and [int]$ptr.max_pending_attempts -ge 1) { [int]$ptr.max_pending_attempts } else { 2 }',
      '      if ($pendingRel -and ($pendingRel -match $safeReleaseRe)) {',
      '        $pendingDir = Join-Path $releasesDir $pendingRel',
      '        $pendingCli = Join-Path $pendingDir "dist\\dispatcher\\cli\\index.js"',
      '        if ($attempts -ge $maxAttempts -or -not (Test-Path -LiteralPath $pendingCli)) {',
      '          $ptr.pending = $null',
      '          $ptr.pending_attempts = 0',
      '          $ptr.last_switch_status = "rolled_back"',
      '          $ptr.last_switch_reason = "watchdog_auto_rollback:$pendingRel"',
      '          $ptr.last_switch_at = (Get-Date).ToUniversalTime().ToString("o")',
      '          $ptr.updated_at = $ptr.last_switch_at',
      '          Save-ReleasePointerAtomic $ptr',
      '          Add-Content -LiteralPath $stdoutLog -Value ("[kdk-watchdog] " + (Get-Date -Format "s") + " autonomous rollback from failed pending " + $pendingRel + " -> active " + $activeRel)',
      '        } else {',
      '          $ptr.pending_attempts = $attempts + 1',
      '          $ptr.updated_at = (Get-Date).ToUniversalTime().ToString("o")',
      '          Save-ReleasePointerAtomic $ptr',
      '          return @{ Release = $pendingRel; WorkDir = $pendingDir; CliPath = $pendingCli; IsPending = $true }',
      '        }',
      '      }',
      '      if ($activeRel -and ($activeRel -match $safeReleaseRe)) {',
      '        $activeDir = Join-Path $releasesDir $activeRel',
      '        return @{ Release = $activeRel; WorkDir = $activeDir; CliPath = (Join-Path $activeDir "dist\\dispatcher\\cli\\index.js"); IsPending = $false }',
      '      }',
      '    } catch {',
      '      Add-Content -LiteralPath $stderrLog -Value ("[kdk-watchdog] " + (Get-Date -Format "s") + " failed to parse active-release.json: " + $_.Exception.Message)',
      '    }',
      '  }',
      usesLocalAppData ? "  $fallbackDir = Join-Path $installRoot 'current'" : `  $fallbackDir = '${currentDir}'`,
      '  return @{ Release = ""; WorkDir = $fallbackDir; CliPath = (Join-Path $fallbackDir "dist\\dispatcher\\cli\\index.js"); IsPending = $false }',
      '}',
      `$serveArgs = @('serve', '--host', '${options.host}', '--port', '${options.port}', '--node-id', '${profile.node_id}', '--allow-workspace', '${options.allowWorkspace}')`,
      'function Wait-PortFree([int]$targetPort, [int]$maxWaitSeconds = 15) {',
      '  $deadline = (Get-Date).AddSeconds($maxWaitSeconds)',
      '  while ((Get-Date) -lt $deadline) {',
      '    $listening = Get-NetTCPConnection -LocalPort $targetPort -State Listen -ErrorAction SilentlyContinue',
      '    if ($null -eq $listening) { return }',
      '    Start-Sleep -Milliseconds 500',
      '  }',
      '}',
      '$rapidFailures = 0',
      'while (-not (Test-Path -LiteralPath $stopFlag)) {',
      '  Wait-PortFree -targetPort $port -maxWaitSeconds 15',
      '  $target = Resolve-LaunchTarget',
      '  $env:KDK_INSTALL_ROOT = $installRoot',
      '  $env:KDK_RELEASE_DIR = $target.Release',
      '  if (Test-Path -LiteralPath $target.WorkDir) { Set-Location -LiteralPath $target.WorkDir }',
      '  $cmdArgs = @($target.CliPath) + $serveArgs',
      '  $startedAt = Get-Date',
      `  & '${options.nodeExecutable}' @cmdArgs 1>> $stdoutLog 2>> $stderrLog`,
      '  $code = $LASTEXITCODE',
      '  $elapsedSec = ((Get-Date) - $startedAt).TotalSeconds',
      '  if (Test-Path -LiteralPath $stopFlag) { break }',
      '  if ($code -eq 0) { break }',
      '  if ($code -eq 42) {',
      '    $rapidFailures = 0',
      '    $delaySec = 1',
      '  } else {',
      '    if ($elapsedSec -lt 5) { $rapidFailures++ } else { $rapidFailures = 0 }',
      '    $delaySec = if ($rapidFailures -ge 5) { 15 } else { 2 }',
      '  }',
      "  Add-Content -LiteralPath $stdoutLog -Value ('[kdk-watchdog] ' + (Get-Date -Format 's') + ' kdk serve exited with code ' + $code + '; restarting in ' + $delaySec + 's...')",
      '  Start-Sleep -Seconds $delaySec',
      '}',
      '',
    ].join('\n');
  }
}

const STANDARD_ADAPTERS: readonly DeploymentPlatformAdapter[] = Object.freeze([
  new LinuxSystemdDeploymentAdapter(),
  new MacosLaunchdDeploymentAdapter(),
  new WindowsScheduledTaskDeploymentAdapter(),
  new ContainerRuntimeDeploymentAdapter(),
]);

export function selectDeploymentPlatformAdapter(
  profile: DeploymentProfileV1,
  options?: {
    artifact?: PlatformArtifactMetadata;
    capabilitySnapshot?: NodeCapabilitySnapshotV1 | null;
    adapters?: readonly DeploymentPlatformAdapter[];
  },
): DeploymentPlatformAdapter {
  const catalog = options?.adapters ?? STANDARD_ADAPTERS;
  const adapter = catalog.find((item) => item.id === profile.adapter);
  if (!adapter) {
    throw new Error(`Unsupported deployment platform adapter: '${profile.adapter}'`);
  }
  const compatibility = adapter.validateCompatibility(profile, {
    artifact: options?.artifact,
    capabilitySnapshot: options?.capabilitySnapshot,
  });
  if (!compatibility.compatible) {
    throw new Error(
      `Platform adapter '${adapter.id}' rejected node '${profile.node_id}': ${compatibility.reasonCode ?? 'incompatible'}`,
    );
  }
  return adapter;
}
