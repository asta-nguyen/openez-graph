# OpenEZ Graph install script (Windows PowerShell): downloads the standalone openez.exe from the
# latest GitHub release, checks its SHA-256 and puts it in %LOCALAPPDATA%\openez\bin. No Bun or
# Node needed.
#   irm https://raw.githubusercontent.com/asta-nguyen/openez-graph/main/install.ps1 | iex
#   & ([scriptblock]::Create((irm .../install.ps1))) claude   # also run `openez setup claude`
# Without an agent (argument or OPENEZ_AGENT) the script configures nothing and prints the
# `openez setup` command.
# Environment: OPENEZ_VERSION=1.8.0 (default: latest release), OPENEZ_INSTALL_DIR=<dir>,
# OPENEZ_AGENT=<agent>.

param([string]$Agent = $env:OPENEZ_AGENT)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Info($msg) { Write-Host "✓ $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "⚠ $msg" -ForegroundColor Yellow }
function Err($msg) { Write-Host "✗ $msg" -ForegroundColor Red; exit 1 }

$repo = "asta-nguyen/openez-graph"
$installDir = if ($env:OPENEZ_INSTALL_DIR) { $env:OPENEZ_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "openez\bin" }

if ([System.Environment]::Is64BitOperatingSystem -ne $true -or $env:PROCESSOR_ARCHITECTURE -eq "ARM64") {
    Warn "Only Windows x64 has a build; on ARM64 it runs under emulation."
}
$archive = "openez-win32-x64.zip"
$base = if ($env:OPENEZ_VERSION) {
    "https://github.com/$repo/releases/download/v$($env:OPENEZ_VERSION.TrimStart('v'))"
} else {
    "https://github.com/$repo/releases/latest/download"
}

# ── Download and verify ──
$work = Join-Path ([System.IO.Path]::GetTempPath()) ("openez-" + [System.Guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
try {
    Write-Host "Downloading $archive..."
    try {
        Invoke-WebRequest -Uri "$base/$archive" -OutFile (Join-Path $work $archive) -UseBasicParsing
        Invoke-WebRequest -Uri "$base/SHA256SUMS" -OutFile (Join-Path $work "SHA256SUMS") -UseBasicParsing
    } catch {
        Err "Download failed: $base/$archive. Or install with npm: npm install -g @openez-graph/cli"
    }

    $line = Get-Content (Join-Path $work "SHA256SUMS") | Where-Object { $_ -match "\s\*?$([regex]::Escape($archive))$" } | Select-Object -First 1
    $expected = if ($line) { ($line -split "\s+")[0].ToLower() } else { "" }
    $actual = (Get-FileHash (Join-Path $work $archive) -Algorithm SHA256).Hash.ToLower()
    if (-not $expected -or $expected -ne $actual) { Err "SHA-256 mismatch for $archive; not installing." }
    Info "Checksum verified"

    Expand-Archive -Path (Join-Path $work $archive) -DestinationPath $work -Force
    New-Item -ItemType Directory -Path $installDir -Force | Out-Null
    Move-Item -Path (Join-Path $work "openez.exe") -Destination (Join-Path $installDir "openez.exe") -Force
} finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

$exe = Join-Path $installDir "openez.exe"
Info "Installed $(& $exe --version) to $exe"

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not (($userPath -split ";") -contains $installDir)) {
    [Environment]::SetEnvironmentVariable("Path", "$installDir;$userPath", "User")
    $env:Path = "$installDir;$env:Path"
    Info "Added $installDir to your user PATH (new terminals pick it up)"
}

# ── Agent setup ──
# Only the agent given explicitly is configured; nothing is detected or changed otherwise.
Write-Host ""
if ($Agent) {
    Write-Host "Configuring $Agent..."
    & $exe setup $Agent
    if ($LASTEXITCODE -ne 0) {
        Warn "Setup for $Agent failed; run 'openez setup $Agent' later"
    } else {
        Write-Host ""
        Info "OpenEZ Graph installed. Restart $Agent to load the MCP server."
    }
} else {
    Info "OpenEZ Graph installed. Next, from the project you want indexed, run:"
    Write-Host "  openez setup <agent> ."
    Write-Host "  <agent>: claude, codex, opencode, gemini, devin, copilot, antigravity, cursor (Grok Build CLI), kiro"
    Write-Host "Then restart the agent to load the MCP server."
}
