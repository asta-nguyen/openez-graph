# OpenEZ Graph install script (Windows PowerShell): downloads the standalone openez.exe from the
# latest GitHub release, checks its SHA-256 and puts it in %LOCALAPPDATA%\openez\bin. No Bun or
# Node needed.
#   irm https://raw.githubusercontent.com/asta-nguyen/openez-graph/main/install.ps1 | iex
# Environment: OPENEZ_VERSION=1.8.0 (default: latest release), OPENEZ_INSTALL_DIR=<dir>.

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
Write-Host ""
$setupAgent = $null
if (Test-Path "$env:USERPROFILE\.claude") {
    $setupAgent = "claude"
} elseif (Test-Path "$env:USERPROFILE\.codex") {
    $setupAgent = "codex"
} elseif (Test-Path "$env:USERPROFILE\.config\opencode") {
    $setupAgent = "opencode"
}

if ($setupAgent) {
    Write-Host "Configuring $setupAgent..."
    & $exe setup $setupAgent
    if ($LASTEXITCODE -ne 0) { Warn "Setup for $setupAgent failed; run 'openez setup $setupAgent' later" }
} else {
    Write-Host "No agent detected. Run when ready:"
    Write-Host "  openez setup claude    # Claude Code"
    Write-Host "  openez setup codex     # Codex"
    Write-Host "  openez setup opencode  # OpenCode"
}

Write-Host ""
Info "OpenEZ Graph installed. Restart your agent to load the MCP server."
