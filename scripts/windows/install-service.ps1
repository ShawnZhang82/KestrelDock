<#
.SYNOPSIS
  Install, migrate, start, stop, inspect, or uninstall KestrelDock (`kdk serve`)
  as a background Windows Scheduled Task with optional Tailscale-scoped Windows
  Firewall rule management.

.DESCRIPTION
  By default (`-Action install`), converges onto the P26 managed Watchdog
  layout under `%LOCALAPPDATA%\KestrelDock` (`active-release.json` +
  `releases\<TAG>` + `run-kdk-serve.ps1` self-healing rollback). If an existing
  `active-release.json` is already present it is reused; otherwise a global npm
  `kestreldock` installation is auto-migrated to `releases\v<ver>-migrated`.
  Pass `-LegacyGlobal` to preserve legacy `~/.kestreldock\run-kdk-serve.ps1`
  global-npm execution.

  Pass `-ConfigureFirewall` (from an elevated PowerShell prompt) to create or
  update an inbound Windows Firewall rule restricted strictly to the Tailscale
  CGNAT range (`100.64.0.0/10`) for `-Port`.

.EXAMPLE
  # Install and start using auto-detected Tailscale IPv4 address (managed layout)
  .\scripts\windows\install-service.ps1 -Action install -NodeId allen-winpad -AllowWorkspace C:\Users\allen\workspace

.EXAMPLE
  # Migrate an existing global-npm Scheduled Task to managed Watchdog layout
  .\scripts\windows\install-service.ps1 -Action migrate-managed -NodeId allen-laptop

.EXAMPLE
  # Check status / stop / uninstall
  .\scripts\windows\install-service.ps1 -Action status
  .\scripts\windows\install-service.ps1 -Action stop
  .\scripts\windows\install-service.ps1 -Action uninstall
#>

[CmdletBinding()]
param(
  [ValidateSet('install', 'migrate-managed', 'start', 'stop', 'status', 'uninstall')]
  [string]$Action = 'install',

  [string]$BindHost = '',

  [ValidateRange(1, 65535)]
  [int]$Port = 8790,

  [string]$NodeId = '',

  [string[]]$AllowWorkspace = @(),

  [string]$Profile = '',

  [string]$InstallRoot = '',

  [string]$TaskName = 'KestrelDockServe',

  [string]$FirewallRuleName = 'KestrelDock Gateway (Tailscale Only)',

  [switch]$LegacyGlobal,

  [switch]$ConfigureFirewall,

  [switch]$RemoveFirewall,

  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$SafeReleaseRe = '^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?$'

function Test-IsAdministrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-TailscaleIPv4 {
  $tsCmd = Get-Command tailscale -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $tsCmd) {
    try {
      $ip = (& $tsCmd.Source ip -4 2>$null | Select-Object -First 1)
      if ($ip -and $ip.Trim() -match '^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.\d{1,3}\.\d{1,3}$') {
        return $ip.Trim()
      }
    } catch {
      # fall back to adapter scan
    }
  }
  try {
    $addrs = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
      Where-Object { $_.IPAddress -match '^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.' }
    $first = $addrs | Select-Object -First 1
    if ($null -ne $first) { return $first.IPAddress }
  } catch {
    # ignore
  }
  return $null
}

function Resolve-KdkCommand {
  foreach ($name in @('kdk', 'kestreldock')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $cmd -and $cmd.Source) {
      return $cmd.Source
    }
  }
  throw "Neither 'kdk' nor 'kestreldock' was found on PATH. Install KestrelDock first (irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex)."
}

function Resolve-ManagedRoot {
  if (-not [string]::IsNullOrWhiteSpace($InstallRoot)) {
    return $InstallRoot.Trim()
  }
  if (-not [string]::IsNullOrWhiteSpace($env:KDK_INSTALL_ROOT)) {
    return $env:KDK_INSTALL_ROOT.Trim()
  }
  return (Join-Path $env:LOCALAPPDATA 'KestrelDock')
}

function Write-Utf8NoBomAtomic {
  param(
    [string]$DestinationPath,
    [string]$Content
  )
  $parent = Split-Path -Parent $DestinationPath
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
  }
  $tmpPath = "$DestinationPath.$PID.tmp"
  [System.IO.File]::WriteAllText($tmpPath, $Content, (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmpPath -Destination $DestinationPath -Force
}

function Set-TailscaleFirewallRule {
  param([string]$RuleName, [int]$ListenPort)
  if (-not (Test-IsAdministrator)) {
    Write-Warning "Skipping firewall rule '$RuleName': Administrator privileges are required to modify Windows Firewall. Re-run this command from an elevated PowerShell prompt with -ConfigureFirewall."
    return
  }
  if ($DryRun) {
    Write-Host "[dry-run] Would configure inbound firewall rule '$RuleName' on TCP port $ListenPort restricted to RemoteAddress 100.64.0.0/10"
    return
  }
  $existing = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
  if ($null -ne $existing) {
    Remove-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
  }
  New-NetFirewallRule `
    -DisplayName $RuleName `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalPort $ListenPort `
    -RemoteAddress '100.64.0.0/10' `
    -Profile Any `
    -Description 'Allow KestrelDock federation gateway traffic exclusively from Tailscale CGNAT (100.64.0.0/10).' | Out-Null
  Write-Host "[ok] Configured Tailscale-only firewall rule '$RuleName' (TCP $ListenPort, remote 100.64.0.0/10)."
}

function Remove-TailscaleFirewallRule {
  param([string]$RuleName)
  if (-not (Test-IsAdministrator)) {
    Write-Warning "Cannot remove firewall rule '$RuleName' without Administrator privileges."
    return
  }
  if ($DryRun) {
    Write-Host "[dry-run] Would remove firewall rule '$RuleName'"
    return
  }
  Remove-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
  Write-Host "[ok] Removed firewall rule '$RuleName' (if present)."
}

function Resolve-KdkLaunchTarget {
  $kdkBin = Resolve-KdkCommand
  $kdkDir = Split-Path -Parent $kdkBin
  $directCli = Join-Path $kdkDir 'node_modules\kestreldock\dist\dispatcher\cli\index.js'
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ((Test-Path -LiteralPath $directCli) -and $null -ne $nodeCmd -and $nodeCmd.Source) {
    return @{
      Executable = $nodeCmd.Source
      EntryArgs  = @($directCli)
      Display    = "$($nodeCmd.Source) $directCli"
    }
  }
  return @{
    Executable = $kdkBin
    EntryArgs  = @()
    Display    = $kdkBin
  }
}

function Resolve-GlobalNpmPackageRoot {
  $candidates = @()
  try {
    $kdkBin = Resolve-KdkCommand
    $kdkDir = Split-Path -Parent $kdkBin
    $candidates += (Join-Path $kdkDir 'node_modules\kestreldock')
  } catch {}
  $npmCmd = Get-Command npm -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $npmCmd) {
    try {
      $npmRoot = (& $npmCmd.Source root -g 2>$null | Select-Object -First 1)
      if ($npmRoot) { $candidates += (Join-Path $npmRoot.Trim() 'kestreldock') }
    } catch {}
  }
  if ($env:APPDATA) {
    $candidates += (Join-Path $env:APPDATA 'npm\node_modules\kestreldock')
  }
  foreach ($cand in $candidates) {
    if ($cand -and (Test-Path -LiteralPath (Join-Path $cand 'package.json')) -and (Test-Path -LiteralPath (Join-Path $cand 'dist\dispatcher\cli\index.js'))) {
      return $cand
    }
  }
  return $null
}

function Build-ServeArgs {
  $argsList = @('serve', '--host', $BindHost, '--port', "$Port")
  if (-not [string]::IsNullOrWhiteSpace($NodeId)) {
    $argsList += @('--node-id', $NodeId.Trim())
  }
  if (-not [string]::IsNullOrWhiteSpace($Profile)) {
    $argsList += @('--profile', $Profile.Trim())
  }
  foreach ($ws in $AllowWorkspace) {
    if (-not [string]::IsNullOrWhiteSpace($ws)) {
      $argsList += @('--allow-workspace', $ws.Trim())
    }
  }
  return $argsList
}

function Register-HeadlessScheduledTask {
  param(
    [string]$LauncherFilePath,
    [string]$Description,
    [string[]]$StopFlagsToTouch = @()
  )
  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (-not (Test-Path -LiteralPath $psExe)) { $psExe = 'powershell.exe' }

  $taskAction = New-ScheduledTaskAction `
    -Execute $psExe `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$LauncherFilePath`""
  $taskUser = if ($env:USERDOMAIN) { "$env:USERDOMAIN\$env:USERNAME" } else { $env:USERNAME }
  $taskPrincipal = New-ScheduledTaskPrincipal `
    -UserId $taskUser `
    -LogonType S4U `
    -RunLevel Limited
  $taskTrigger = New-ScheduledTaskTrigger -AtLogOn -User $taskUser
  $taskSettings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

  $existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -ne $existingTask) {
    foreach ($sf in $StopFlagsToTouch) {
      $sfParent = Split-Path -Parent $sf
      if ($sfParent -and (Test-Path -LiteralPath $sfParent)) {
        Set-Content -LiteralPath $sf -Value (Get-Date -Format 'o') -Encoding UTF8
      }
    }
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }

  Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $taskAction `
    -Trigger $taskTrigger `
    -Principal $taskPrincipal `
    -Settings $taskSettings `
    -Description $Description | Out-Null

  Start-ScheduledTask -TaskName $TaskName
}

function New-ManagedWatchdogLauncher {
  param(
    [string]$ManagedRoot,
    [string]$NodeExePath,
    [string[]]$ServeArgs,
    [string]$LegacyStopFlag
  )
  $managedLogsDir  = Join-Path $ManagedRoot 'logs'
  $managedLauncher = Join-Path $ManagedRoot 'run-kdk-serve.ps1'
  $managedStopFlag = Join-Path $ManagedRoot '.stop-serve'
  $managedStdout   = Join-Path $managedLogsDir 'kdk-serve.log'

  $quotedServeArgs = ($ServeArgs | ForEach-Object { "'" + ($_ -replace "'", "''") + "'" }) -join ', '
  $escapedRoot     = $ManagedRoot -replace "'", "''"
  $escapedNodeExe  = $NodeExePath -replace "'", "''"

  $managedLauncherContent = @"
`$ErrorActionPreference = 'Continue'
`$installRoot = '$escapedRoot'
`$pointerPath = Join-Path `$installRoot 'active-release.json'
`$releasesDir = Join-Path `$installRoot 'releases'
`$logsDir = Join-Path `$installRoot 'logs'
`$stopFlag = Join-Path `$installRoot '.stop-serve'
`$stdoutLog = Join-Path `$logsDir 'kdk-serve.log'
`$stderrLog = Join-Path `$logsDir 'kdk-serve.err.log'
`$port = $Port

New-Item -ItemType Directory -Force -Path `$logsDir | Out-Null
Remove-Item -LiteralPath `$stopFlag -Force -ErrorAction SilentlyContinue
`$env:PYTHONUTF8 = '1'
`$env:PYTHONIOENCODING = 'utf-8'
`$safeReleaseRe = '^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?' + [char]36

function Save-ReleasePointerAtomic([object]`$ptr) {
  `$tmpPath = "`$pointerPath.`$PID.tmp"
  `$json = (`$ptr | ConvertTo-Json -Depth 6) + [char]10
  [System.IO.File]::WriteAllText(`$tmpPath, `$json, (New-Object System.Text.UTF8Encoding(`$false)))
  Move-Item -LiteralPath `$tmpPath -Destination `$pointerPath -Force
}

function Resolve-LaunchTarget {
  if (Test-Path -LiteralPath `$pointerPath) {
    try {
      `$raw = [System.IO.File]::ReadAllText(`$pointerPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
      `$ptr = `$raw | ConvertFrom-Json
      `$activeRel = [string]`$ptr.active
      `$pendingRel = if (`$null -ne `$ptr.pending) { [string]`$ptr.pending } else { '' }
      `$attempts = if (`$null -ne `$ptr.pending_attempts) { [int]`$ptr.pending_attempts } else { 0 }
      `$maxAttempts = if (`$null -ne `$ptr.max_pending_attempts -and [int]`$ptr.max_pending_attempts -ge 1) { [int]`$ptr.max_pending_attempts } else { 2 }
      if (`$pendingRel -and (`$pendingRel -match `$safeReleaseRe)) {
        `$pendingDir = Join-Path `$releasesDir `$pendingRel
        `$pendingCli = Join-Path `$pendingDir 'dist\dispatcher\cli\index.js'
        if (`$attempts -ge `$maxAttempts -or -not (Test-Path -LiteralPath `$pendingCli)) {
          `$ptr.pending = `$null
          `$ptr.pending_attempts = 0
          `$ptr.last_switch_status = 'rolled_back'
          `$ptr.last_switch_reason = "watchdog_auto_rollback:`$pendingRel"
          `$ptr.last_switch_at = (Get-Date).ToUniversalTime().ToString('o')
          `$ptr.updated_at = `$ptr.last_switch_at
          Save-ReleasePointerAtomic `$ptr
          Add-Content -LiteralPath `$stdoutLog -Value ('[kdk-watchdog] ' + (Get-Date -Format 's') + ' autonomous rollback from failed pending ' + `$pendingRel + ' -> active ' + `$activeRel)
        } else {
          `$ptr.pending_attempts = `$attempts + 1
          `$ptr.updated_at = (Get-Date).ToUniversalTime().ToString('o')
          Save-ReleasePointerAtomic `$ptr
          return @{ Release = `$pendingRel; WorkDir = `$pendingDir; CliPath = `$pendingCli; IsPending = `$true }
        }
      }
      if (`$activeRel -and (`$activeRel -match `$safeReleaseRe)) {
        `$activeDir = Join-Path `$releasesDir `$activeRel
        return @{ Release = `$activeRel; WorkDir = `$activeDir; CliPath = (Join-Path `$activeDir 'dist\dispatcher\cli\index.js'); IsPending = `$false }
      }
    } catch {
      Add-Content -LiteralPath `$stderrLog -Value ('[kdk-watchdog] ' + (Get-Date -Format 's') + ' failed to parse active-release.json: ' + `$_.Exception.Message)
    }
  }
  throw "No valid release found in `$pointerPath"
}

function Wait-PortFree([int]`$targetPort, [int]`$maxWaitSeconds = 15) {
  `$deadline = (Get-Date).AddSeconds(`$maxWaitSeconds)
  while ((Get-Date) -lt `$deadline) {
    `$listening = Get-NetTCPConnection -LocalPort `$targetPort -State Listen -ErrorAction SilentlyContinue
    if (`$null -eq `$listening) { return }
    Start-Sleep -Milliseconds 500
  }
}

`$serveArgs = @($quotedServeArgs)
`$rapidFailures = 0
while (-not (Test-Path -LiteralPath `$stopFlag)) {
  Wait-PortFree -targetPort `$port -maxWaitSeconds 15
  `$target = Resolve-LaunchTarget
  `$env:KDK_INSTALL_ROOT = `$installRoot
  `$env:KDK_RELEASE_DIR = `$target.Release
  if (Test-Path -LiteralPath `$target.WorkDir) { Set-Location -LiteralPath `$target.WorkDir }
  `$cmdArgs = @(`$target.CliPath) + `$serveArgs
  `$startedAt = Get-Date
  & '$escapedNodeExe' @cmdArgs 1>> `$stdoutLog 2>> `$stderrLog
  `$code = `$LASTEXITCODE
  `$elapsedSec = ((Get-Date) - `$startedAt).TotalSeconds
  if (Test-Path -LiteralPath `$stopFlag) { break }
  if (`$code -eq 0) { break }
  if (`$code -eq 42) {
    `$rapidFailures = 0
    `$delaySec = 1
  } else {
    if (`$elapsedSec -lt 5) { `$rapidFailures++ } else { `$rapidFailures = 0 }
    `$delaySec = if (`$rapidFailures -ge 5) { 15 } else { 2 }
  }
  Add-Content -LiteralPath `$stdoutLog -Value ('[kdk-watchdog] ' + (Get-Date -Format 's') + ' kdk serve exited with code ' + `$code + '; restarting in ' + `$delaySec + 's...')
  Start-Sleep -Seconds `$delaySec
}
"@

  if ($DryRun) {
    Write-Host "[dry-run] Would write Watchdog launcher: $managedLauncher"
    Write-Host "[dry-run] Arguments:                     $($ServeArgs -join ' ')"
    Write-Host "[dry-run] Would register Scheduled Task: $TaskName (AtLogOn, S4U Session 0 headless, managed Watchdog)"
    return @{ LauncherPath = $managedLauncher; StdoutLog = $managedStdout }
  }

  New-Item -ItemType Directory -Force -Path $managedLogsDir | Out-Null
  Remove-Item -LiteralPath $managedStopFlag -Force -ErrorAction SilentlyContinue
  Write-Utf8NoBomAtomic -DestinationPath $managedLauncher -Content ($managedLauncherContent + "`r`n")

  Register-HeadlessScheduledTask `
    -LauncherFilePath $managedLauncher `
    -Description 'KestrelDock managed compute node gateway (active-release.json Watchdog)' `
    -StopFlagsToTouch @($LegacyStopFlag, $managedStopFlag)

  return @{ LauncherPath = $managedLauncher; StdoutLog = $managedStdout }
}

function Ensure-ManagedReleaseInitialized {
  param(
    [string]$ManagedRoot,
    [switch]$ForceMigrate
  )
  $managedPointer = Join-Path $ManagedRoot 'active-release.json'
  if (-not $ForceMigrate -and (Test-Path -LiteralPath $managedPointer)) {
    try {
      $raw = [System.IO.File]::ReadAllText($managedPointer, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
      $ptr = $raw | ConvertFrom-Json
      if ($ptr -and $ptr.active -and ([string]$ptr.active -match $SafeReleaseRe)) {
        $entry = Join-Path (Join-Path (Join-Path $ManagedRoot 'releases') ([string]$ptr.active)) 'dist\dispatcher\cli\index.js'
        if (Test-Path -LiteralPath $entry) {
          return @{ Reused = $true; ActiveRelease = [string]$ptr.active }
        }
      }
    } catch {}
  }

  $pkgRoot = Resolve-GlobalNpmPackageRoot
  if (-not $pkgRoot) {
    throw "No existing active-release.json found in '$ManagedRoot' and no global npm kestreldock package found to migrate. Run scripts/install.ps1 first."
  }
  $pkgJsonPath = Join-Path $pkgRoot 'package.json'
  $pkgVersion = [string](Get-Content -LiteralPath $pkgJsonPath -Raw | ConvertFrom-Json).version
  if ($pkgVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+') {
    throw "Invalid kestreldock package version '$pkgVersion'."
  }
  $releaseDirName = "v$pkgVersion-migrated"
  $releasesDir = Join-Path $ManagedRoot 'releases'
  $targetReleaseDir = Join-Path $releasesDir $releaseDirName

  if ($DryRun) {
    Write-Host "[dry-run] Would migrate global package '$pkgRoot' (v$pkgVersion) -> '$targetReleaseDir'"
    Write-Host "[dry-run] Would write atomic pointer: $managedPointer (active=$releaseDirName)"
    return @{ Reused = $false; ActiveRelease = $releaseDirName }
  }

  New-Item -ItemType Directory -Force -Path $releasesDir | Out-Null
  if (-not (Test-Path -LiteralPath $targetReleaseDir)) {
    Copy-Item -LiteralPath $pkgRoot -Destination $targetReleaseDir -Recurse -Force
  }
  $nowIso = (Get-Date).ToUniversalTime().ToString('o')
  $ptrObj = [ordered]@{
    schema_version       = 1
    active               = $releaseDirName
    pending              = $null
    pending_attempts     = 0
    max_pending_attempts = 2
    previous             = $null
    updated_at           = $nowIso
    last_switch_status   = 'none'
    last_switch_reason   = $null
    last_switch_at       = $null
  }
  $ptrJson = ($ptrObj | ConvertTo-Json -Depth 6) + "`n"
  Write-Utf8NoBomAtomic -DestinationPath $managedPointer -Content $ptrJson
  return @{ Reused = $false; ActiveRelease = $releaseDirName }
}

$dataDir      = if ($env:KESTRELDOCK_DATA_DIR) { $env:KESTRELDOCK_DATA_DIR } else { Join-Path $env:USERPROFILE '.kestreldock' }
$logsDir      = Join-Path $dataDir 'logs'
$launcherPath = Join-Path $dataDir 'run-kdk-serve.ps1'
$stopFlagPath = Join-Path $dataDir '.stop-serve'
$stdoutLog    = Join-Path $logsDir 'kdk-serve.log'
$stderrLog    = Join-Path $logsDir 'kdk-serve.err.log'

$managedRoot         = Resolve-ManagedRoot
$managedLauncherPath = Join-Path $managedRoot 'run-kdk-serve.ps1'
$managedStopFlagPath = Join-Path $managedRoot '.stop-serve'
$managedPointerPath  = Join-Path $managedRoot 'active-release.json'

if ([string]::IsNullOrWhiteSpace($BindHost)) {
  $tsIp = Get-TailscaleIPv4
  if ($tsIp) {
    $BindHost = $tsIp
  } else {
    $BindHost = '127.0.0.1'
  }
}

switch ($Action) {
  'install' {
    $serveArgs = Build-ServeArgs

    if (-not $LegacyGlobal) {
      $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($null -eq $nodeCmd -or -not $nodeCmd.Source) {
        throw "node.exe was not found on PATH; cannot install managed release service."
      }
      $init = Ensure-ManagedReleaseInitialized -ManagedRoot $managedRoot
      $res = New-ManagedWatchdogLauncher `
        -ManagedRoot $managedRoot `
        -NodeExePath $nodeCmd.Source `
        -ServeArgs $serveArgs `
        -LegacyStopFlag $stopFlagPath
      if (-not $DryRun) {
        $modeNote = if ($init.Reused) { "reused active=$($init.ActiveRelease)" } else { "auto-migrated active=$($init.ActiveRelease)" }
        Write-Host "[ok] Installed and started managed Scheduled Task '$TaskName' ($modeNote) bound to http://${BindHost}:${Port}"
        Write-Host "[ok] Logs: $($res.StdoutLog)"
      }
      if ($ConfigureFirewall) {
        Set-TailscaleFirewallRule -RuleName $FirewallRuleName -ListenPort $Port
      }
      break
    }

    # Legacy global npm opt-out (-LegacyGlobal)
    $launchTarget = Resolve-KdkLaunchTarget
    $fullArgs = @($launchTarget.EntryArgs) + $serveArgs
    $quotedArgs = ($fullArgs | ForEach-Object { "'" + ($_ -replace "'", "''") + "'" }) -join ', '
    $escapedLogsDir = $logsDir -replace "'", "''"
    $escapedStopFlag = $stopFlagPath -replace "'", "''"
    $escapedStdoutLog = $stdoutLog -replace "'", "''"
    $escapedStderrLog = $stderrLog -replace "'", "''"
    $escapedLaunchExe = $launchTarget.Executable -replace "'", "''"

    $launcherContent = @"
`$ErrorActionPreference = 'Continue'
`$logsDir = '$escapedLogsDir'
`$stopFlag = '$escapedStopFlag'
`$stdoutLog = '$escapedStdoutLog'
`$stderrLog = '$escapedStderrLog'
`$port = $Port

New-Item -ItemType Directory -Force -Path `$logsDir | Out-Null
Remove-Item -LiteralPath `$stopFlag -Force -ErrorAction SilentlyContinue

`$env:PYTHONUTF8 = '1'
`$env:PYTHONIOENCODING = 'utf-8'

`$launchExe = '$escapedLaunchExe'
`$cmdArgs = @($quotedArgs)

function Wait-PortFree([int]`$targetPort, [int]`$maxWaitSeconds = 15) {
  `$deadline = (Get-Date).AddSeconds(`$maxWaitSeconds)
  while ((Get-Date) -lt `$deadline) {
    `$listening = Get-NetTCPConnection -LocalPort `$targetPort -State Listen -ErrorAction SilentlyContinue
    if (`$null -eq `$listening) { return }
    Start-Sleep -Milliseconds 500
  }
}

`$rapidFailures = 0
while (-not (Test-Path -LiteralPath `$stopFlag)) {
  Wait-PortFree -targetPort `$port -maxWaitSeconds 15
  `$startedAt = Get-Date
  & `$launchExe @cmdArgs 1>> `$stdoutLog 2>> `$stderrLog
  `$code = `$LASTEXITCODE
  `$elapsedSec = ((Get-Date) - `$startedAt).TotalSeconds

  if (Test-Path -LiteralPath `$stopFlag) {
    Add-Content -LiteralPath `$stdoutLog -Value ('[kdk-watchdog] ' + (Get-Date -Format 's') + ' stop flag detected; exiting launcher.')
    break
  }
  if (`$code -eq 0) {
    Add-Content -LiteralPath `$stdoutLog -Value ('[kdk-watchdog] ' + (Get-Date -Format 's') + ' kdk serve exited cleanly (0); exiting launcher.')
    break
  }

  if (`$code -eq 42) {
    `$rapidFailures = 0
    `$delaySec = 1
  } else {
    if (`$elapsedSec -lt 5) { `$rapidFailures++ } else { `$rapidFailures = 0 }
    `$delaySec = if (`$rapidFailures -ge 5) { 15 } else { 2 }
  }
  Add-Content -LiteralPath `$stdoutLog -Value ('[kdk-watchdog] ' + (Get-Date -Format 's') + ' kdk serve exited with code ' + `$code + '; restarting in ' + `$delaySec + 's...')
  Start-Sleep -Seconds `$delaySec
}
"@

    if ($DryRun) {
      Write-Host "[dry-run] KestrelDock target:   $($launchTarget.Display) (legacy global)"
      Write-Host "[dry-run] Launcher script:      $launcherPath"
      Write-Host "[dry-run] Arguments:            $($serveArgs -join ' ')"
      Write-Host "[dry-run] Scheduled Task:       $TaskName (AtLogOn, S4U Session 0 headless, legacy watchdog)"
      Write-Host "[dry-run] Logs:                 $stdoutLog | $stderrLog"
    } else {
      New-Item -ItemType Directory -Force -Path $dataDir, $logsDir | Out-Null
      Remove-Item -LiteralPath $stopFlagPath -Force -ErrorAction SilentlyContinue
      Write-Utf8NoBomAtomic -DestinationPath $launcherPath -Content ($launcherContent + "`r`n")

      Register-HeadlessScheduledTask `
        -LauncherFilePath $launcherPath `
        -Description 'KestrelDock background compute node gateway (kdk serve, legacy global)' `
        -StopFlagsToTouch @($stopFlagPath, $managedStopFlagPath)

      Write-Host "[ok] Installed and started legacy Scheduled Task '$TaskName' bound to http://${BindHost}:${Port}"
      Write-Host "[ok] Logs: $stdoutLog"
    }

    if ($ConfigureFirewall) {
      Set-TailscaleFirewallRule -RuleName $FirewallRuleName -ListenPort $Port
    }
  }

  'migrate-managed' {
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $nodeCmd -or -not $nodeCmd.Source) {
      throw "node.exe was not found on PATH; cannot migrate to managed release layout."
    }
    $serveArgs = Build-ServeArgs
    $init = Ensure-ManagedReleaseInitialized -ManagedRoot $managedRoot -ForceMigrate
    $res = New-ManagedWatchdogLauncher `
      -ManagedRoot $managedRoot `
      -NodeExePath $nodeCmd.Source `
      -ServeArgs $serveArgs `
      -LegacyStopFlag $stopFlagPath
    if (-not $DryRun) {
      Write-Host "[ok] Migrated '$TaskName' to managed release root '$managedRoot' (active=$($init.ActiveRelease))"
      Write-Host "[ok] Logs: $($res.StdoutLog)"
    }
    if ($ConfigureFirewall) {
      Set-TailscaleFirewallRule -RuleName $FirewallRuleName -ListenPort $Port
    }
  }

  'start' {
    if ($DryRun) {
      Write-Host "[dry-run] Would clear .stop-serve flags and start Scheduled Task '$TaskName'"
    } else {
      Remove-Item -LiteralPath $stopFlagPath -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $managedStopFlagPath -Force -ErrorAction SilentlyContinue
      Start-ScheduledTask -TaskName $TaskName
      Write-Host "[ok] Started Scheduled Task '$TaskName'."
    }
  }

  'stop' {
    if ($DryRun) {
      Write-Host "[dry-run] Would create .stop-serve flags and stop Scheduled Task '$TaskName'"
    } else {
      if (Test-Path -LiteralPath $dataDir) {
        Set-Content -LiteralPath $stopFlagPath -Value (Get-Date -Format 'o') -Encoding UTF8
      }
      if (Test-Path -LiteralPath $managedRoot) {
        Set-Content -LiteralPath $managedStopFlagPath -Value (Get-Date -Format 'o') -Encoding UTF8
      }
      Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
      Write-Host "[ok] Stopped Scheduled Task '$TaskName'."
    }
  }

  'status' {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -eq $task) {
      Write-Host "Scheduled Task '$TaskName': NOT INSTALLED"
    } else {
      $info = Get-ScheduledTaskInfo -TaskName $TaskName
      Write-Host "Scheduled Task '$TaskName': $($task.State) (LastRun=$($info.LastRunTime), LastResult=$($info.LastTaskResult))"
    }
    if (Test-Path -LiteralPath $managedPointerPath) {
      try {
        $rawPtr = [System.IO.File]::ReadAllText($managedPointerPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
        $ptr = $rawPtr | ConvertFrom-Json
        Write-Host "Managed Pointer ($managedPointerPath): active=$($ptr.active), pending=$($ptr.pending), last_switch_status=$($ptr.last_switch_status)"
      } catch {
        Write-Host "Managed Pointer ($managedPointerPath): UNREADABLE ($($_.Exception.Message))"
      }
    }
    if ((Test-Path -LiteralPath $managedStopFlagPath) -or (Test-Path -LiteralPath $stopFlagPath)) {
      Write-Host "Stop Flag (.stop-serve): PRESENT"
    }
    try {
      $healthUrl = "http://${BindHost}:${Port}/health"
      $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3
      $dr = $resp.deployment_runtime
      $drText = if ($null -ne $dr) {
        "managed=$($dr.managed), active_release=$($dr.active_release), last_switch_status=$($dr.last_switch_status)"
      } else {
        "managed=False"
      }
      Write-Host "Gateway Health ($healthUrl): OK (version=$($resp.version), node_id=$($resp.node_id), deployment_runtime: $drText)"
    } catch {
      Write-Host "Gateway Health (http://${BindHost}:${Port}/health): UNREACHABLE ($($_.Exception.Message))"
    }
    $fw = Get-NetFirewallRule -DisplayName $FirewallRuleName -ErrorAction SilentlyContinue
    if ($null -ne $fw) {
      Write-Host "Firewall Rule '$FirewallRuleName': Enabled=$($fw.Enabled)"
    }
  }

  'uninstall' {
    if ($DryRun) {
      Write-Host "[dry-run] Would stop and unregister Scheduled Task '$TaskName' and clean launcher / .stop-serve files"
    } else {
      if (Test-Path -LiteralPath $dataDir) {
        Set-Content -LiteralPath $stopFlagPath -Value (Get-Date -Format 'o') -Encoding UTF8
      }
      if (Test-Path -LiteralPath $managedRoot) {
        Set-Content -LiteralPath $managedStopFlagPath -Value (Get-Date -Format 'o') -Encoding UTF8
      }
      $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
      if ($null -ne $task) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "[ok] Unregistered Scheduled Task '$TaskName'."
      } else {
        Write-Host "[info] Scheduled Task '$TaskName' was not installed."
      }
      foreach ($file in @($launcherPath, $stopFlagPath, $managedLauncherPath, $managedStopFlagPath)) {
        if (Test-Path -LiteralPath $file) {
          Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
        }
      }
    }
    if ($RemoveFirewall) {
      Remove-TailscaleFirewallRule -RuleName $FirewallRuleName
    }
  }
}
