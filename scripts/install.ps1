#Requires -Version 5.1
<#
.SYNOPSIS
  KestrelDock (kdk) Universal Installer for Windows (PowerShell 5.1 & 7+)
.DESCRIPTION
  Defaults to the P26.8 managed release layout under `%LOCALAPPDATA%\KestrelDock`
  with `releases\<TAG>`, UTF-8 BOM-free atomic `active-release.json`, CLI shims
  in `bin\`, and optional `-InstallService` Watchdog Scheduled Task setup (no
  Administrator elevation or in-place `npm install -g` required).
  Pass `-LegacyGlobal` to use the legacy global npm installation path.
.EXAMPLE
  irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
.EXAMPLE
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1))) -Version v0.9.3 -InstallService
#>
[CmdletBinding()]
param(
  [string]$Version = $env:KDK_VERSION,
  [string]$InstallRoot = $(if ($env:KDK_INSTALL_ROOT) { $env:KDK_INSTALL_ROOT } else { Join-Path $env:LOCALAPPDATA "KestrelDock" }),
  [switch]$InstallService,
  [string]$FromDir = "",
  [switch]$LegacyGlobal,
  [switch]$Force,
  [switch]$Restart,
  [switch]$NoAutoNode,
  [switch]$DryRun,
  [string]$BindHost = "",
  [ValidateRange(1, 65535)]
  [int]$Port = 8790,
  [string]$NodeId = "",
  [string]$Profile = "",
  [string[]]$AllowWorkspace = @(),
  [switch]$ConfigureFirewall,
  [string]$Repo = $(if ($env:KDK_REPO) { $env:KDK_REPO } else { "ShawnZhang82/KestrelDock" }),
  [string]$GhProxy = $env:KDK_GH_PROXY
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -ge 7) {
  $PSNativeCommandUseErrorActionPreference = $false
}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$MinNodeVersion = [Version]"22.5.0"
$SafeReleaseRe  = '^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?$'

function Write-Log  { param([string]$Msg) Write-Host "[kdk-install] $Msg" }
function Write-Warn { param([string]$Msg) Write-Warning "[kdk-install] $Msg" }

function Invoke-NativeQuiet {
  param(
    [string]$FilePath,
    [string[]]$Arguments = @()
  )
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = & $FilePath @Arguments 2>$null
    $code = $LASTEXITCODE
    return @{
      ExitCode = $code
      Output   = ($out | Out-String).Trim()
    }
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Invoke-Native {
  param(
    [string]$FilePath,
    [string[]]$Arguments = @()
  )
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $FilePath @Arguments | Out-Host
    return [int]$LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Refresh-SessionPath {
  $machinePath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
  $userPath    = [System.Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path    = ($machinePath, $userPath | Where-Object { $_ }) -join ";"
}

function Add-UserPathEntryIdempotent {
  param([string]$Entry)
  $normalized = $Entry.TrimEnd("\")
  $current = [System.Environment]::GetEnvironmentVariable("Path", "User")
  $parts = @()
  if ($current) {
    $parts = $current -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
  }
  $already = $false
  foreach ($p in $parts) {
    if ($p.TrimEnd("\").Equals($normalized, [System.StringComparison]::OrdinalIgnoreCase)) {
      $already = $true
      break
    }
  }
  if (-not $already) {
    $nextPath = (@($normalized) + $parts) -join ";"
    [System.Environment]::SetEnvironmentVariable("Path", $nextPath, "User")
    Write-Log "Added '$normalized' to User PATH."
  }
  Refresh-SessionPath
  if (-not (($env:Path -split ";") | Where-Object { $_.TrimEnd("\").Equals($normalized, [System.StringComparison]::OrdinalIgnoreCase) })) {
    $env:Path = "$normalized;$env:Path"
  }
}

function Write-Utf8NoBomAtomic {
  param(
    [string]$DestinationPath,
    [string]$Content
  )
  $parent = Split-Path -Parent $DestinationPath
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  $tmpPath = "$DestinationPath.$PID.$([Guid]::NewGuid().ToString('N').Substring(0,8)).tmp"
  try {
    [System.IO.File]::WriteAllText($tmpPath, $Content, (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmpPath -Destination $DestinationPath -Force
  } catch {
    if (Test-Path -LiteralPath $tmpPath) {
      Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue
    }
    throw
  }
}

function Assert-NoReparsePointsInTree {
  param([string]$RootDir)
  $rootItem = Get-Item -LiteralPath $RootDir -Force
  if (($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Reparse point / symlink rejected at release root: $RootDir"
  }
  $items = Get-ChildItem -LiteralPath $RootDir -Recurse -Force
  foreach ($item in $items) {
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "Symlink or NTFS reparse point rejected in release tree: $($item.FullName)"
    }
  }
}

function Assert-ArchiveSafe {
  param([string]$ArchivePath)
  $tarCmd = Get-Command tar.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $tarCmd) {
    throw "tar.exe is required on Windows to extract managed release archives."
  }
  $verboseRes = Invoke-NativeQuiet $tarCmd.Source @("-tvzf", $ArchivePath)
  if ($verboseRes.ExitCode -ne 0) {
    throw "Failed to inspect archive entries for $ArchivePath"
  }
  foreach ($line in ($verboseRes.Output -split "`r?`n")) {
    if ($line -match '^[lh]') {
      throw "Archive rejected: contains symlink or hardlink entry ($line)"
    }
  }
  $listRes = Invoke-NativeQuiet $tarCmd.Source @("-tzf", $ArchivePath)
  if ($listRes.ExitCode -ne 0) {
    throw "Failed to list archive paths for $ArchivePath"
  }
  foreach ($entry in ($listRes.Output -split "`r?`n")) {
    $trimmed = $entry.Trim()
    if (-not $trimmed) { continue }
    if ($trimmed.StartsWith("/") -or $trimmed.StartsWith("\") -or $trimmed -match '^[A-Za-z]:' -or $trimmed -match '(^|[\\/])\.\.([\\/]|$)') {
      throw "Archive rejected: contains unsafe absolute or traversal path '$trimmed'"
    }
  }
}

function Get-ProxyUrl {
  param([string]$Url)
  if ($GhProxy) {
    return ($GhProxy.TrimEnd("/") + "/" + $Url)
  }
  return $Url
}

function Write-ManagedCliShims {
  param(
    [string]$ManagedRoot,
    [string]$NodeExePath
  )
  $binDir = Join-Path $ManagedRoot "bin"
  New-Item -ItemType Directory -Path $binDir -Force | Out-Null

  $cmdBody = @"
@echo off
setlocal
if defined KDK_INSTALL_ROOT (
  set "KDK_ROOT=%KDK_INSTALL_ROOT%"
) else (
  set "KDK_ROOT=$ManagedRoot"
)
if defined KDK_NODE_BIN (
  set "NODE_EXE=%KDK_NODE_BIN%"
) else (
  set "NODE_EXE=$NodeExePath"
)
if not exist "%NODE_EXE%" set "NODE_EXE=node.exe"
for /f "usebackq delims=" %%R in (`"%NODE_EXE%" -e "const fs=require('fs'),p=require('path');const r=process.argv[1];const j=JSON.parse(fs.readFileSync(p.join(r,'active-release.json'),'utf8').replace(/^\uFEFF/,''));if(typeof j.active!=='string'||!/^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?$/.test(j.active)||j.active.includes('..'))process.exit(1);process.stdout.write(j.active);" "%KDK_ROOT%"`) do set "KDK_REL=%%R"
if "%KDK_REL%"=="" (
  echo [kdk] ERROR: failed to resolve active release from %KDK_ROOT%\active-release.json 1>&2
  exit /b 1
)
set "KDK_INSTALL_ROOT=%KDK_ROOT%"
set "KDK_RELEASE_DIR=%KDK_REL%"
"%NODE_EXE%" "%KDK_ROOT%\releases\%KDK_REL%\dist\dispatcher\cli\index.js" %*
exit /b %ERRORLEVEL%
"@

  $escapedRoot = $ManagedRoot -replace "'", "''"
  $escapedNode = $NodeExePath -replace "'", "''"
  $ps1Body = @"
`$ErrorActionPreference = 'Stop'
`$kdkRoot = if (`$env:KDK_INSTALL_ROOT) { `$env:KDK_INSTALL_ROOT } else { '$escapedRoot' }
`$nodeExe = if (`$env:KDK_NODE_BIN -and (Test-Path -LiteralPath `$env:KDK_NODE_BIN)) { `$env:KDK_NODE_BIN } elseif (Test-Path -LiteralPath '$escapedNode') { '$escapedNode' } else { 'node.exe' }
`$ptrPath = Join-Path `$kdkRoot 'active-release.json'
`$raw = [System.IO.File]::ReadAllText(`$ptrPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
`$ptr = `$raw | ConvertFrom-Json
`$rel = [string]`$ptr.active
if (-not `$rel -or `$rel -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?$' -or `$rel.Contains('..')) {
  throw "Invalid active release in `$ptrPath"
}
`$entry = Join-Path (Join-Path (Join-Path `$kdkRoot 'releases') `$rel) 'dist\dispatcher\cli\index.js'
if (-not (Test-Path -LiteralPath `$entry)) {
  throw "Release entrypoint missing: `$entry"
}
`$env:KDK_INSTALL_ROOT = `$kdkRoot
`$env:KDK_RELEASE_DIR = `$rel
& `$nodeExe `$entry @args
exit `$LASTEXITCODE
"@

  foreach ($name in @("kdk", "kestreldock")) {
    Write-Utf8NoBomAtomic -DestinationPath (Join-Path $binDir "$name.cmd") -Content ($cmdBody + "`r`n")
    Write-Utf8NoBomAtomic -DestinationPath (Join-Path $binDir "$name.ps1") -Content ($ps1Body + "`r`n")
  }
  return $binDir
}

# ---------------------------------------------------------------------------
# 1. Detect Windows OS & Architecture
# ---------------------------------------------------------------------------
$rawArch = $env:PROCESSOR_ARCHITECTURE
switch ($rawArch.ToUpperInvariant()) {
  "AMD64" { $Arch = "x64" }
  "ARM64" { $Arch = "arm64" }
  default { throw "Unsupported Windows architecture: $rawArch (only x64 and arm64 are supported)." }
}
$osCaption = [System.Environment]::OSVersion.VersionString
Write-Log "Detected platform: windows-$Arch ($osCaption)"
if (-not $LegacyGlobal) {
  Write-Log "Managed install root: $InstallRoot"
} else {
  Write-Log "Install mode: legacy global npm (-LegacyGlobal)"
}

# ---------------------------------------------------------------------------
# 2. Check / Auto-install Node.js >= 22.5.0 with node:sqlite
# ---------------------------------------------------------------------------
function Test-NodeReady {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { return $false }
  if ($LegacyGlobal) {
    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    if (-not $npmCmd) { return $false }
  }

  $verRes = Invoke-NativeQuiet "node" @("-v")
  if ($verRes.ExitCode -ne 0 -or -not $verRes.Output) { return $false }
  $verClean = ($verRes.Output.TrimStart("v") -split "-")[0]
  try {
    $parsed = [Version]$verClean
  } catch {
    return $false
  }
  if ($parsed -lt $MinNodeVersion) { return $false }

  $sqliteRes = Invoke-NativeQuiet "node" @("--no-warnings", "-e", "import('node:sqlite').then(() => process.exit(0)).catch(() => process.exit(1))")
  return ($sqliteRes.ExitCode -eq 0)
}

if (Test-NodeReady) {
  $nodeVer = (Invoke-NativeQuiet "node" @("-v")).Output
  $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $nodeExe) { $nodeExe = (Get-Command node | Select-Object -First 1).Source }
  Write-Log "Node.js dependency OK: $nodeVer ($nodeExe, node:sqlite verified)"
} else {
  $curNode = if (Get-Command node -ErrorAction SilentlyContinue) { (Invoke-NativeQuiet "node" @("-v")).Output } else { "not installed" }
  if ($DryRun) {
    $nodeExe = "node.exe"
    Write-Log "[dry-run] Node.js check: $curNode (requires >= v$MinNodeVersion; auto-install=$(-not $NoAutoNode))"
  } elseif ($NoAutoNode) {
    throw "Node.js >= v$MinNodeVersion with node:sqlite is required (found: $curNode). Re-run without -NoAutoNode or install Node.js 22+ manually."
  } else {
    Write-Log "Node.js >= v$MinNodeVersion not found (current: $curNode); installing via winget..."
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) {
      throw "winget is not available. Please install Node.js 22+ manually from https://nodejs.org/ and re-run this script."
    }
    [void](Invoke-Native "winget" @("install", "-e", "--id", "OpenJS.NodeJS.LTS", "--accept-package-agreements", "--accept-source-agreements"))
    Refresh-SessionPath
    if (-not (Test-NodeReady)) {
      Write-Warn "OpenJS.NodeJS.LTS did not satisfy >= v$MinNodeVersion; trying OpenJS.NodeJS..."
      [void](Invoke-Native "winget" @("install", "-e", "--id", "OpenJS.NodeJS", "--accept-package-agreements", "--accept-source-agreements"))
      Refresh-SessionPath
    }
    if (-not (Test-NodeReady)) {
      throw "Node.js installation finished, but node >= v$MinNodeVersion with node:sqlite is still not detected. Open a new PowerShell window and re-run."
    }
    $nodeVer = (Invoke-NativeQuiet "node" @("-v")).Output
    $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $nodeExe) { $nodeExe = (Get-Command node | Select-Object -First 1).Source }
    Write-Log "Node.js ready: $nodeVer ($nodeExe)"
  }
}

# ---------------------------------------------------------------------------
# 3. Resolve Target Release & Compare Installed Version
# ---------------------------------------------------------------------------
if ($Version) {
  $Tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
  if ($Tag -notmatch $SafeReleaseRe) {
    throw "Invalid release version/tag: '$Version'"
  }
  $Ver = $Tag.TrimStart("v")
  Write-Log "Using requested release: $Tag"
} elseif ($FromDir) {
  if (-not (Test-Path -LiteralPath $FromDir)) {
    throw "-FromDir directory does not exist: $FromDir"
  }
  $Tag = $null
  if (-not $LegacyGlobal) {
    $matchFile = Get-ChildItem -LiteralPath $FromDir -File -Filter "kestreldock-v*-universal.tar.gz" | Sort-Object Name | Select-Object -Last 1
    if ($null -ne $matchFile -and $matchFile.Name -match '^kestreldock-(v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?)-universal\.tar\.gz$') {
      $Tag = $Matches[1]
    }
  } else {
    $matchFile = Get-ChildItem -LiteralPath $FromDir -File -Filter "kestreldock-*.tgz" | Sort-Object Name | Select-Object -Last 1
    if ($null -ne $matchFile -and $matchFile.Name -match '^kestreldock-([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?)\.tgz$') {
      $Tag = "v$($Matches[1])"
    }
  }
  if (-not $Tag) {
    throw "Could not infer release version from -FromDir '$FromDir'. Pass -Version vX.Y.Z."
  }
  $Ver = $Tag.TrimStart("v")
  Write-Log "Resolved release from -FromDir: $Tag"
} else {
  Write-Log "Checking latest release for $Repo..."
  $Tag = $null
  try {
    $headers = @{ "Accept" = "application/vnd.github+json"; "User-Agent" = "kdk-installer" }
    $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $headers -TimeoutSec 15
    if ($rel -and $rel.tag_name) {
      $Tag = [string]$rel.tag_name
    }
  } catch {
    Write-Warn "GitHub API lookup failed ($($_.Exception.Message)); falling back to redirect probe..."
  }

  if (-not $Tag) {
    $req = [System.Net.HttpWebRequest]::Create("https://github.com/$Repo/releases/latest")
    $req.AllowAutoRedirect = $true
    $req.Timeout = 15000
    $resp = $req.GetResponse()
    $finalUri = $resp.ResponseUri.AbsoluteUri
    $resp.Close()
    if ($finalUri -match "/releases/tag/(v?[0-9]+\.[0-9]+\.[0-9]+[^/?#]*)") {
      $Tag = $Matches[1]
    }
  }

  if (-not $Tag) {
    throw "Unable to determine latest release tag from GitHub. Pass -Version vX.Y.Z or check network connectivity."
  }
  if (-not $Tag.StartsWith("v")) { $Tag = "v$Tag" }
  $Ver = $Tag.TrimStart("v")
  Write-Log "Latest release: $Tag"
}

$InstalledVer = $null
$InstalledActiveRel = $null
if (-not $LegacyGlobal) {
  $ptrFile = Join-Path $InstallRoot "active-release.json"
  if (Test-Path -LiteralPath $ptrFile) {
    try {
      $rawPtr = [System.IO.File]::ReadAllText($ptrFile, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
      $ptrObj = $rawPtr | ConvertFrom-Json
      if ($ptrObj -and $ptrObj.active) {
        $InstalledActiveRel = [string]$ptrObj.active
        $relPkg = Join-Path (Join-Path (Join-Path $InstallRoot "releases") $InstalledActiveRel) "package.json"
        if (Test-Path -LiteralPath $relPkg) {
          $InstalledVer = [string](Get-Content -Raw -LiteralPath $relPkg | ConvertFrom-Json).version
        } else {
          $InstalledVer = $InstalledActiveRel.TrimStart("v")
        }
      }
    } catch {}
  }
} elseif (Get-Command npm -ErrorAction SilentlyContinue) {
  $rootRes = Invoke-NativeQuiet "npm" @("root", "-g")
  if ($rootRes.ExitCode -eq 0 -and $rootRes.Output) {
    $pkgPath = Join-Path $rootRes.Output "kestreldock\package.json"
    if (Test-Path $pkgPath) {
      try {
        $pkgObj = Get-Content -Raw -Path $pkgPath | ConvertFrom-Json
        $InstalledVer = [string]$pkgObj.version
      } catch {}
    }
  }
}

if ($InstalledVer) {
  $extra = if ($InstalledActiveRel) { " (active=$InstalledActiveRel)" } else { "" }
  Write-Log "Installed version: v$InstalledVer$extra"
} else {
  Write-Log "Installed version: none"
}

if ((-not $LegacyGlobal -and ($InstalledActiveRel -eq $Tag -or $InstalledVer -eq $Ver) -and -not $Force) -or ($LegacyGlobal -and $InstalledVer -eq $Ver -and -not $Force)) {
  Write-Log "KestrelDock is already at the target version ($Tag). Use -Force to reinstall."
  return
}

if ($DryRun) {
  if (-not $LegacyGlobal) {
    Write-Log "[dry-run] Would install kestreldock-$Tag-universal.tar.gz into managed root '$InstallRoot\releases\$Tag', verify SHA-256, write UTF-8 BOM-free active-release.json, install bin shims, and add '$InstallRoot\bin' to User PATH (InstallService=$InstallService)."
  } else {
    Write-Log "[dry-run] Would download kestreldock-$Ver.tgz from $Repo ($Tag), verify SHA-256, and install globally via npm."
  }
  return
}

# ---------------------------------------------------------------------------
# 4. Acquire Artifact & Verify SHA-256 (+ optional .manifest.json)
# ---------------------------------------------------------------------------
$artifactName = if (-not $LegacyGlobal) { "kestreldock-$Tag-universal.tar.gz" } else { "kestreldock-$Ver.tgz" }
$tmpDir = Join-Path $env:TEMP ("kdk-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

try {
  $tarballPath  = Join-Path $tmpDir $artifactName
  $sumsPath     = Join-Path $tmpDir "SHA256SUMS.txt"
  $manifestPath = Join-Path $tmpDir "$artifactName.manifest.json"
  $haveManifest = $false

  if ($FromDir) {
    $srcTar  = Join-Path $FromDir $artifactName
    $srcSums = Join-Path $FromDir "SHA256SUMS.txt"
    $srcMan  = Join-Path $FromDir "$artifactName.manifest.json"
    if (-not (Test-Path -LiteralPath $srcTar))  { throw "Artifact not found in -FromDir: $srcTar" }
    if (-not (Test-Path -LiteralPath $srcSums)) { throw "SHA256SUMS.txt not found in -FromDir: $srcSums" }
    Copy-Item -LiteralPath $srcTar -Destination $tarballPath -Force
    Copy-Item -LiteralPath $srcSums -Destination $sumsPath -Force
    if (Test-Path -LiteralPath $srcMan) {
      Copy-Item -LiteralPath $srcMan -Destination $manifestPath -Force
      $haveManifest = $true
    }
    Write-Log "Loaded $artifactName and SHA256SUMS.txt from $FromDir"
  } else {
    $baseUrl     = "https://github.com/$Repo/releases/download/$Tag"
    $tarballUrl  = Get-ProxyUrl "$baseUrl/$artifactName"
    $sumsUrl     = Get-ProxyUrl "$baseUrl/SHA256SUMS.txt"
    $manifestUrl = Get-ProxyUrl "$baseUrl/$artifactName.manifest.json"

    Write-Log "Downloading $artifactName..."
    Invoke-WebRequest -Uri $tarballUrl -OutFile $tarballPath -UseBasicParsing

    Write-Log "Downloading SHA256SUMS.txt..."
    Invoke-WebRequest -Uri $sumsUrl -OutFile $sumsPath -UseBasicParsing

    if (-not $LegacyGlobal) {
      try {
        Invoke-WebRequest -Uri $manifestUrl -OutFile $manifestPath -UseBasicParsing -TimeoutSec 15
        $haveManifest = $true
      } catch {
        $haveManifest = $false
      }
    }
  }

  $expectedHash = $null
  foreach ($line in (Get-Content -Path $sumsPath)) {
    if ($line -match "^\s*([a-fA-F0-9]{64})\s+\*?(.+?)\s*$") {
      if ($Matches[2] -eq $artifactName) {
        $expectedHash = $Matches[1].ToLowerInvariant()
        break
      }
    }
  }
  if (-not $expectedHash) {
    throw "Entry '$artifactName' not found in SHA256SUMS.txt; aborting."
  }

  $actualHash = (Get-FileHash -Path $tarballPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) {
    throw "SHA-256 checksum mismatch for $artifactName! expected=$expectedHash actual=$actualHash"
  }
  Write-Log "SHA-256 verified: $actualHash"

  if ($haveManifest) {
    $manObj = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF) | ConvertFrom-Json
    if ($manObj.package -ne "kestreldock") {
      throw "Unexpected manifest package '$($manObj.package)'"
    }
    if ($manObj.sha256 -and ([string]$manObj.sha256).ToLowerInvariant() -ne $actualHash) {
      throw "Manifest sha256 mismatch: $($manObj.sha256) != $actualHash"
    }
    Write-Log "Release manifest verified: $artifactName.manifest.json"
  }

  # -------------------------------------------------------------------------
  # 5a. Managed Release Layout (Default)
  # -------------------------------------------------------------------------
  if (-not $LegacyGlobal) {
    Assert-ArchiveSafe -ArchivePath $tarballPath

    $stageDir = Join-Path $tmpDir "stage-$Tag"
    New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
    $extractCode = Invoke-Native "tar.exe" @("-xzf", $tarballPath, "-C", $stageDir)
    if ($extractCode -ne 0) {
      throw "tar.exe extraction failed with exit code $extractCode"
    }

    $extractedRoot = $stageDir
    $topEntries = @(Get-ChildItem -LiteralPath $stageDir -Force)
    if ($topEntries.Count -eq 1 -and $topEntries[0].Name -eq "package" -and $topEntries[0].PSIsContainer) {
      $extractedRoot = $topEntries[0].FullName
    }

    Assert-NoReparsePointsInTree -RootDir $extractedRoot

    $stagedCli = Join-Path $extractedRoot "dist\dispatcher\cli\index.js"
    if (-not (Test-Path -LiteralPath $stagedCli)) {
      throw "Release archive missing required entrypoint dist\dispatcher\cli\index.js"
    }

    $releasesDir = Join-Path $InstallRoot "releases"
    $logsDir     = Join-Path $InstallRoot "logs"
    New-Item -ItemType Directory -Path $releasesDir, $logsDir -Force | Out-Null

    $targetReleaseDir = Join-Path $releasesDir $Tag
    $tmpDest = Join-Path $releasesDir (".staging-" + $Tag + "-" + $PID)
    if (Test-Path -LiteralPath $tmpDest) {
      Remove-Item -LiteralPath $tmpDest -Recurse -Force
    }
    Copy-Item -LiteralPath $extractedRoot -Destination $tmpDest -Recurse -Force
    if (Test-Path -LiteralPath $targetReleaseDir) {
      Remove-Item -LiteralPath $targetReleaseDir -Recurse -Force
    }
    Move-Item -LiteralPath $tmpDest -Destination $targetReleaseDir -Force

    # Atomically write UTF-8 BOM-free active-release.json (retaining previous on upgrade)
    $ptrPath = Join-Path $InstallRoot "active-release.json"
    $nowIso = (Get-Date).ToUniversalTime().ToString("o")
    $previousRel = $null
    $switchStatus = "none"
    $switchReason = $null
    $switchAt = $null

    if (Test-Path -LiteralPath $ptrPath) {
      try {
        $oldRaw = [System.IO.File]::ReadAllText($ptrPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
        $oldPtr = $oldRaw | ConvertFrom-Json
        if ($oldPtr -and $oldPtr.active -and ([string]$oldPtr.active -match $SafeReleaseRe)) {
          if ([string]$oldPtr.active -ne $Tag) {
            $previousRel = [string]$oldPtr.active
            $switchStatus = "promoted"
            $switchReason = "installer_upgrade:$Tag"
            $switchAt = $nowIso
          } else {
            if ($oldPtr.previous -and ([string]$oldPtr.previous -match $SafeReleaseRe)) {
              $previousRel = [string]$oldPtr.previous
            }
            if ($oldPtr.last_switch_status) { $switchStatus = [string]$oldPtr.last_switch_status }
            $switchReason = $oldPtr.last_switch_reason
            $switchAt = $oldPtr.last_switch_at
          }
        }
      } catch {}
    }

    $nextPtr = [ordered]@{
      schema_version       = 1
      active               = $Tag
      pending              = $null
      pending_attempts     = 0
      max_pending_attempts = 2
      previous             = $previousRel
      updated_at           = $nowIso
      last_switch_status   = $switchStatus
      last_switch_reason   = $switchReason
      last_switch_at       = $switchAt
    }
    $ptrJson = ($nextPtr | ConvertTo-Json -Depth 6) + "`n"
    Write-Utf8NoBomAtomic -DestinationPath $ptrPath -Content $ptrJson

    $binDir = Write-ManagedCliShims -ManagedRoot $InstallRoot -NodeExePath $nodeExe
    Add-UserPathEntryIdempotent -Entry $binDir

    $verRes = Invoke-NativeQuiet (Join-Path $binDir "kdk.cmd") @("--version")
    Write-Log "Installed KestrelDock $Tag ($($verRes.Output)) into $targetReleaseDir"
    Write-Log "Pointer updated: $ptrPath (active=$Tag)"
    Write-Log "CLI shims installed: $binDir\kdk.{cmd,ps1}, $binDir\kestreldock.{cmd,ps1}"

    if ($InstallService) {
      $svcScript = Join-Path $targetReleaseDir "scripts\windows\install-service.ps1"
      if (-not (Test-Path -LiteralPath $svcScript)) {
        throw "Managed service helper not found at $svcScript"
      }
      $svcParams = @{
        Action      = "install"
        InstallRoot = $InstallRoot
        Port        = $Port
      }
      if ($BindHost) { $svcParams["BindHost"] = $BindHost }
      if ($NodeId) { $svcParams["NodeId"] = $NodeId }
      if ($Profile) { $svcParams["Profile"] = $Profile }
      if ($AllowWorkspace.Count -gt 0) { $svcParams["AllowWorkspace"] = $AllowWorkspace }
      if ($ConfigureFirewall) { $svcParams["ConfigureFirewall"] = $true }
      Write-Log "Configuring managed Windows Scheduled Task via $svcScript..."
      & $svcScript @svcParams
    } elseif ($Restart) {
      $task = Get-ScheduledTask -TaskName "KestrelDockServe" -ErrorAction SilentlyContinue
      if ($null -ne $task) {
        Write-Log "Restarting Scheduled Task 'KestrelDockServe'..."
        $svcScript = Join-Path $targetReleaseDir "scripts\windows\install-service.ps1"
        if (Test-Path -LiteralPath $svcScript) {
          & $svcScript -Action stop -InstallRoot $InstallRoot
          Start-Sleep -Seconds 2
          & $svcScript -Action start -InstallRoot $InstallRoot
        } else {
          Stop-ScheduledTask -TaskName "KestrelDockServe" -ErrorAction SilentlyContinue
          Start-Sleep -Seconds 2
          Start-ScheduledTask -TaskName "KestrelDockServe" -ErrorAction SilentlyContinue
        }
      }
    }

    if (-not $InstallService) {
      Write-Log "Done! Gateway service was NOT started (port 8790 closed). Next steps: run 'kdk web --open' (Web Dashboard + setup wizard), 'kdk setup' (terminal wizard), 'kdk install mcp', or 'kdk doctor'. (Optional: '& `"$targetReleaseDir\scripts\windows\install-service.ps1`" -Action install')"
    } else {
      Write-Log "Done! Next steps: run 'kdk web --open' (Web Dashboard), 'kdk setup' (terminal wizard), or 'kdk doctor' (health check)."
    }
    return
  }

  # -------------------------------------------------------------------------
  # 5b. Legacy Global npm Install Path (-LegacyGlobal opt-out)
  # -------------------------------------------------------------------------
  $restartedTasks = @()
  if ($Restart) {
    foreach ($taskName in @("KestrelDockServe", "KestrelDock Tailscale Gateway")) {
      $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
      if ($null -ne $task) {
        Write-Log "Stopping Scheduled Task '$taskName' before upgrade..."
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        $restartedTasks += $taskName
      }
    }
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -eq "node.exe" -and $_.CommandLine -match "kestreldock.*serve" } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if ($restartedTasks.Count -gt 0) { Start-Sleep -Seconds 2 }
  }

  Write-Log "Installing $artifactName globally via npm..."
  $installCode = Invoke-Native "npm" @("install", "-g", $tarballPath)
  if ($installCode -ne 0) {
    throw "npm install -g failed with exit code $installCode"
  }

  if ($Restart -and $restartedTasks.Count -gt 0) {
    foreach ($taskName in $restartedTasks) {
      Write-Log "Starting Scheduled Task '$taskName'..."
      Start-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    }
  }

  Refresh-SessionPath
  $kdkCmd = Get-Command kdk -ErrorAction SilentlyContinue
  if (-not $kdkCmd) {
    $npmPrefix = (Invoke-NativeQuiet "npm" @("prefix", "-g")).Output
    Write-Warn "kdk was installed to $npmPrefix, which may not be in PATH yet. Restart PowerShell or add '$npmPrefix' to PATH."
  } else {
    $verOut = (Invoke-NativeQuiet $kdkCmd.Source @("--version")).Output
    Write-Log "Installed KestrelDock $Tag ($verOut) at $($kdkCmd.Source)"
    Write-Log "Running post-install self-check (kdk status)..."
    $statusRes = Invoke-NativeQuiet "kdk" @("status")
    if ($statusRes.ExitCode -eq 0) {
      Write-Log "Self-check passed: kdk status OK"
    } else {
      Write-Warn "kdk status exited with code $($statusRes.ExitCode) (may need first-time initialization)."
    }
  }

  $execPolicy = Get-ExecutionPolicy -Scope CurrentUser
  if ($execPolicy -eq "Restricted") {
    Write-Warn "PowerShell ExecutionPolicy is 'Restricted'. If running 'kdk' is blocked, run: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned"
  }

  Write-Log "Done! Next steps: run 'kdk web --open' (Web Dashboard), 'kdk setup' (terminal wizard), or 'kdk doctor' (health check)."
} finally {
  if (Test-Path $tmpDir) {
    Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
