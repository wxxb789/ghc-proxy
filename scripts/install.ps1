#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Install the standalone Windows AOT binary of ghc-proxy from GitHub Releases.

.DESCRIPTION
  Downloads ghc-proxy-windows-x64.exe (no Bun or Node.js required), verifies its
  SHA-256 checksum against the release asset, installs it to
  $env:LOCALAPPDATA\Programs\ghc-proxy\bin (or $InstallDir), and adds that
  directory to the user PATH.

.EXAMPLE
  irm https://raw.githubusercontent.com/wxxb789/ghc-proxy/main/scripts/install.ps1 | iex

.EXAMPLE
  $env:GHC_PROXY_VERSION = 'v0.13.5'; irm https://raw.githubusercontent.com/wxxb789/ghc-proxy/main/scripts/install.ps1 | iex

.EXAMPLE
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/wxxb789/ghc-proxy/main/scripts/install.ps1))) -Version v0.13.5
#>
[CmdletBinding()]
param(
  [string]$Version = $(if ($env:GHC_PROXY_VERSION) { $env:GHC_PROXY_VERSION } else { 'latest' }),
  [string]$InstallDir = $(if ($env:GHC_PROXY_INSTALL_DIR) { $env:GHC_PROXY_INSTALL_DIR } else { '' }),
  [string]$Repo = $(if ($env:GHC_PROXY_REPO) { $env:GHC_PROXY_REPO } else { 'wxxb789/ghc-proxy' }),
  [string]$ReleaseBaseUrl = $(if ($env:GHC_PROXY_RELEASE_BASE_URL) { $env:GHC_PROXY_RELEASE_BASE_URL } else { '' }),
  [switch]$NoPathUpdate
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Ensure TLS 1.2+ on Windows PowerShell 5.1.
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}
catch {
  # Ignore on runtimes that manage TLS protocol negotiation natively.
}

function Get-HostArchitecture {
  $arch = $null
  try {
    $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
  }
  catch {
    $arch = $null
  }
  if (-not $arch) {
    $arch = $env:PROCESSOR_ARCHITEW6432
    if (-not $arch) {
      $arch = $env:PROCESSOR_ARCHITECTURE
    }
  }
  switch -Regex ($arch) {
    '^(AMD64|X64|x64)$' { return 'x64' }
    '^(ARM64|Arm64|arm64)$' { return 'arm64' }
    default { return $arch }
  }
}

function Resolve-ReleaseDownloadBase {
  param(
    [string]$BaseUrl,
    [string]$Repository,
    [string]$RequestedVersion
  )

  if ($BaseUrl) {
    return $BaseUrl.TrimEnd('/')
  }

  $trimmed = $RequestedVersion.Trim()
  if (-not $trimmed -or $trimmed -eq 'latest') {
    return "https://github.com/$Repository/releases/latest/download"
  }

  $tag = if ($trimmed.StartsWith('v')) { $trimmed } else { "v$trimmed" }
  return "https://github.com/$Repository/releases/download/$tag"
}

function Get-ExpectedSha256 {
  param(
    [string]$ChecksumContent,
    [string]$AssetName
  )

  foreach ($line in ($ChecksumContent -split "\r?\n")) {
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }
    if ($trimmed -match '^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$') {
      $hash = $Matches[1].ToLowerInvariant()
      $file = if ($Matches[2]) { $Matches[2].Trim() } else { '' }
      if (-not $file -or $file -eq $AssetName) {
        return $hash
      }
    }
  }
  throw "Could not parse a valid SHA-256 entry for $AssetName from the checksum file."
}

function Add-DirectoryToUserPath {
  param([string]$Directory)

  $normalizedTarget = $Directory.TrimEnd('\')
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $existingEntries = @()
  if ($userPath) {
    $existingEntries = $userPath -split ';' | Where-Object { $_ -and $_.Trim() -ne '' }
  }

  $alreadyInUserPath = $false
  foreach ($entry in $existingEntries) {
    if ($entry.TrimEnd('\') -ieq $normalizedTarget) {
      $alreadyInUserPath = $true
      break
    }
  }

  if (-not $alreadyInUserPath) {
    $newUserPath = if ($existingEntries.Count -gt 0) {
      ($existingEntries + $Directory) -join ';'
    }
    else {
      $Directory
    }
    [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
  }

  $processEntries = @()
  if ($env:Path) {
    $processEntries = $env:Path -split ';' | Where-Object { $_ -and $_.Trim() -ne '' }
  }
  $alreadyInProcessPath = $false
  foreach ($entry in $processEntries) {
    if ($entry.TrimEnd('\') -ieq $normalizedTarget) {
      $alreadyInProcessPath = $true
      break
    }
  }
  if (-not $alreadyInProcessPath) {
    $env:Path = if ($env:Path) { "$Directory;$env:Path" } else { $Directory }
  }

  return (-not $alreadyInUserPath)
}

if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
  throw 'This installer only supports Windows. On macOS or Linux, run: bunx --bun ghc-proxy@latest start'
}

$arch = Get-HostArchitecture
if ($arch -ne 'x64') {
  throw "Prebuilt Windows AOT binaries are currently published for Windows x64 only (detected: $arch). Run ghc-proxy with Bun or Node.js instead: bunx --bun ghc-proxy@latest start"
}

$assetName = "ghc-proxy-windows-$arch.exe"
$checksumName = "$assetName.sha256"

if (-not $InstallDir) {
  $localAppData = $env:LOCALAPPDATA
  if (-not $localAppData) {
    $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
  }
  if (-not $localAppData) {
    throw 'Could not determine LOCALAPPDATA. Pass -InstallDir or set GHC_PROXY_INSTALL_DIR.'
  }
  $InstallDir = Join-Path (Join-Path $localAppData 'Programs') (Join-Path 'ghc-proxy' 'bin')
}

$downloadBase = Resolve-ReleaseDownloadBase -BaseUrl $ReleaseBaseUrl -Repository $Repo -RequestedVersion $Version
$binaryUrl = "$downloadBase/$assetName"
$checksumUrl = "$downloadBase/$checksumName"

$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("ghc-proxy-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null

try {
  $downloadedBinary = Join-Path $tempRoot $assetName
  $downloadedChecksum = Join-Path $tempRoot $checksumName

  Write-Host "Downloading $assetName ($Version)..."
  try {
    Invoke-WebRequest -Uri $binaryUrl -OutFile $downloadedBinary -UseBasicParsing
  }
  catch {
    throw "Failed to download $binaryUrl. Verify that version '$Version' exists and publishes $assetName. Details: $($_.Exception.Message)"
  }

  Write-Host 'Verifying SHA-256 checksum...'
  try {
    Invoke-WebRequest -Uri $checksumUrl -OutFile $downloadedChecksum -UseBasicParsing
  }
  catch {
    throw "Failed to download checksum $checksumUrl. Details: $($_.Exception.Message)"
  }

  $checksumText = Get-Content -Path $downloadedChecksum -Raw -Encoding UTF8
  $expectedHash = Get-ExpectedSha256 -ChecksumContent $checksumText -AssetName $assetName
  $actualHash = (Get-FileHash -Path $downloadedBinary -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) {
    throw "SHA-256 mismatch for $assetName. Expected $expectedHash, got $actualHash."
  }

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $targetExe = Join-Path $InstallDir 'ghc-proxy.exe'
  $stagedExe = Join-Path $InstallDir ("ghc-proxy.exe.new." + [Guid]::NewGuid().ToString('N'))

  Copy-Item -Path $downloadedBinary -Destination $stagedExe -Force
  try {
    Move-Item -Path $stagedExe -Destination $targetExe -Force
  }
  catch {
    Remove-Item -Path $stagedExe -Force -ErrorAction SilentlyContinue
    throw "Failed to replace $targetExe. Stop any running ghc-proxy process and retry. Details: $($_.Exception.Message)"
  }

  $pathUpdated = $false
  if (-not $NoPathUpdate) {
    $pathUpdated = Add-DirectoryToUserPath -Directory $InstallDir
  }

  $installedVersion = ''
  try {
    $debugJson = & $targetExe debug --json 2>$null
    if ($LASTEXITCODE -eq 0 -and $debugJson) {
      $parsed = $debugJson | ConvertFrom-Json
      if ($parsed.version) {
        $installedVersion = "v$($parsed.version)"
      }
    }
  }
  catch {
    $installedVersion = ''
  }

  $label = if ($installedVersion) { "ghc-proxy $installedVersion" } else { 'ghc-proxy' }
  Write-Host "Installed $label to $targetExe"
  if ($pathUpdated) {
    Write-Host "Added $InstallDir to your user PATH. Open a new terminal (or run in this session) and run: ghc-proxy start"
  }
  else {
    Write-Host 'Run: ghc-proxy start'
  }
}
finally {
  Remove-Item -Path $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
