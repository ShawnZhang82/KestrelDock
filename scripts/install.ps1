#Requires -Version 5.1
<#
.SYNOPSIS
  KestrelDock (kdk) Universal Installer for Windows (PowerShell 5.1 & 7+)
.EXAMPLE
  irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
.EXAMPLE
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1))) -Version v0.7.1 -Force
#>
[CmdletBinding()]
param(
  [string]$Version = $env:KDK_VERSION,
  [switch]$Force,
  [switch]$NoAutoNode,
  [switch]$DryRun,
  [string]$Repo = $(if ($env:KDK_REPO) { $env:KDK_REPO } else { "ShawnZhang82/KestrelDock" }),
  [string]$GhProxy = $env:KDK_GH_PROXY
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$MinNodeVersion = [Version]"22.5.0"

function Write-Log  { param([string]$Msg) Write-Host "[kdk-install] $Msg" }
function Write-Warn { param([string]$Msg) Write-Warning "[kdk-install] $Msg" }

function Refresh-SessionPath {
  $machinePath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
  $userPath    = [System.Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path    = ($machinePath, $userPath | Where-Object { $_ }) -join ";"
}

function Get-ProxyUrl {
  param([string]$Url)
  if ($GhProxy) {
    return ($GhProxy.TrimEnd("/") + "/" + $Url)
  }
  return $Url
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

# ---------------------------------------------------------------------------
# 2. Check / Auto-install Node.js >= 22.5.0 with node:sqlite
# ---------------------------------------------------------------------------
function Test-NodeReady {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  $npmCmd  = Get-Command npm  -ErrorAction SilentlyContinue
  if (-not $nodeCmd -or -not $npmCmd) { return $false }

  $verRaw = (& node -v 2>$null)
  if (-not $verRaw) { return $false }
  $verClean = ($verRaw.Trim().TrimStart("v") -split "-")[0]
  try {
    $parsed = [Version]$verClean
  } catch {
    return $false
  }
  if ($parsed -lt $MinNodeVersion) { return $false }

  & node -e "import('node:sqlite').then(() => process.exit(0)).catch(() => process.exit(1))" 2>$null
  return ($LASTEXITCODE -eq 0)
}

if (Test-NodeReady) {
  $nodeVer = (& node -v).Trim()
  $npmVer  = (& npm -v).Trim()
  Write-Log "Node.js dependency OK: $nodeVer (npm $npmVer, node:sqlite verified)"
} else {
  $curNode = if (Get-Command node -ErrorAction SilentlyContinue) { (& node -v 2>$null).Trim() } else { "not installed" }
  if ($DryRun) {
    Write-Log "[dry-run] Node.js check: $curNode (requires >= v$MinNodeVersion; auto-install=$(-not $NoAutoNode))"
  } elseif ($NoAutoNode) {
    throw "Node.js >= v$MinNodeVersion with node:sqlite is required (found: $curNode). Re-run without -NoAutoNode or install Node.js 22+ manually."
  } else {
    Write-Log "Node.js >= v$MinNodeVersion not found (current: $curNode); installing via winget..."
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) {
      throw "winget is not available. Please install Node.js 22+ manually from https://nodejs.org/ and re-run this script."
    }
    & winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
    Refresh-SessionPath
    if (-not (Test-NodeReady)) {
      Write-Warn "OpenJS.NodeJS.LTS did not satisfy >= v$MinNodeVersion; trying OpenJS.NodeJS..."
      & winget install -e --id OpenJS.NodeJS --accept-package-agreements --accept-source-agreements
      Refresh-SessionPath
    }
    if (-not (Test-NodeReady)) {
      throw "Node.js installation finished, but node >= v$MinNodeVersion with node:sqlite is still not detected. Open a new PowerShell window and re-run."
    }
    Write-Log "Node.js ready: $((& node -v).Trim()) (npm $((& npm -v).Trim()))"
  }
}

# ---------------------------------------------------------------------------
# 3. Resolve Target Release & Compare Installed Version
# ---------------------------------------------------------------------------
if ($Version) {
  $Tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
  $Ver = $Tag.TrimStart("v")
  Write-Log "Using requested release: $Tag"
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
  $Ver = $Tag.TrimStart("v")
  Write-Log "Latest release: $Tag"
}

$InstalledVer = $null
if (Get-Command npm -ErrorAction SilentlyContinue) {
  $globalRoot = (& npm root -g 2>$null)
  if ($globalRoot) {
    $pkgPath = Join-Path $globalRoot.Trim() "kestreldock\package.json"
    if (Test-Path $pkgPath) {
      try {
        $pkgObj = Get-Content -Raw -Path $pkgPath | ConvertFrom-Json
        $InstalledVer = [string]$pkgObj.version
      } catch {}
    }
  }
}

if ($InstalledVer) {
  Write-Log "Installed version: v$InstalledVer"
} else {
  Write-Log "Installed version: none"
}

if ($InstalledVer -eq $Ver -and -not $Force) {
  Write-Log "KestrelDock is already at the target version ($Tag). Use -Force to reinstall."
  return
}

if ($DryRun) {
  Write-Log "[dry-run] Would download kestreldock-$Ver.tgz from $Repo ($Tag), verify SHA-256, and install globally via npm."
  return
}

# ---------------------------------------------------------------------------
# 4. Download Tarball & Verify SHA-256
# ---------------------------------------------------------------------------
$tarballName = "kestreldock-$Ver.tgz"
$baseUrl     = "https://github.com/$Repo/releases/download/$Tag"
$tarballUrl  = Get-ProxyUrl "$baseUrl/$tarballName"
$sumsUrl     = Get-ProxyUrl "$baseUrl/SHA256SUMS.txt"

$tmpDir = Join-Path $env:TEMP ("kdk-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

try {
  $tarballPath = Join-Path $tmpDir $tarballName
  $sumsPath    = Join-Path $tmpDir "SHA256SUMS.txt"

  Write-Log "Downloading $tarballName..."
  Invoke-WebRequest -Uri $tarballUrl -OutFile $tarballPath -UseBasicParsing

  Write-Log "Downloading SHA256SUMS.txt..."
  Invoke-WebRequest -Uri $sumsUrl -OutFile $sumsPath -UseBasicParsing

  $expectedHash = $null
  foreach ($line in (Get-Content -Path $sumsPath)) {
    if ($line -match "^\s*([a-fA-F0-9]{64})\s+\*?(.+?)\s*$") {
      if ($Matches[2] -eq $tarballName) {
        $expectedHash = $Matches[1].ToLowerInvariant()
        break
      }
    }
  }
  if (-not $expectedHash) {
    throw "Entry '$tarballName' not found in SHA256SUMS.txt; aborting."
  }

  $actualHash = (Get-FileHash -Path $tarballPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) {
    throw "SHA-256 checksum mismatch for $tarballName! expected=$expectedHash actual=$actualHash"
  }
  Write-Log "SHA-256 verified: $actualHash"

  # -------------------------------------------------------------------------
  # 5. Install Global Package & Verify
  # -------------------------------------------------------------------------
  Write-Log "Installing $tarballName globally via npm..."
  & npm install -g $tarballPath
  if ($LASTEXITCODE -ne 0) {
    throw "npm install -g failed with exit code $LASTEXITCODE"
  }

  Refresh-SessionPath
  $kdkCmd = Get-Command kdk -ErrorAction SilentlyContinue
  if (-not $kdkCmd) {
    $npmPrefix = (& npm prefix -g).Trim()
    Write-Warn "kdk was installed to $npmPrefix, which may not be in PATH yet. Restart PowerShell or add '$npmPrefix' to PATH."
  } else {
    Write-Log "Installed KestrelDock $Tag at $($kdkCmd.Source)"
    Write-Log "Running post-install self-check (kdk status)..."
    & kdk status *> $null
    if ($LASTEXITCODE -eq 0) {
      Write-Log "Self-check passed: kdk status OK"
    } else {
      Write-Warn "kdk status exited with code $LASTEXITCODE (may need first-time initialization)."
    }
  }

  $execPolicy = Get-ExecutionPolicy -Scope CurrentUser
  if ($execPolicy -eq "Restricted") {
    Write-Warn "PowerShell ExecutionPolicy is 'Restricted'. If running 'kdk' is blocked, run: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned"
  }

  Write-Log "Done! Run 'kdk status' or 'kdk install mcp' to get started."
} finally {
  if (Test-Path $tmpDir) {
    Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
