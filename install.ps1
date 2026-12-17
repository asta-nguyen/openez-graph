# OpenEZ Graph install script (Windows PowerShell): downloads the standalone openez.exe from the
# latest GitHub release, checks its SHA-256 (and, when the GitHub CLI is available, its build
# provenance) and puts it in %LOCALAPPDATA%\openez\bin. No Bun or Node needed.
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
# Last release published without build provenance attestations (see "Build provenance" below).
$lastUnattestedVersion = [version]"1.8.0"
$installDir = if ($env:OPENEZ_INSTALL_DIR) { $env:OPENEZ_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "openez\bin" }

if ([System.Environment]::Is64BitOperatingSystem -ne $true -or $env:PROCESSOR_ARCHITECTURE -eq "ARM64") {
    Warn "Only Windows x64 has a build; on ARM64 it runs under emulation."
}
$archive = "openez-win32-x64.zip"
# Resolve "latest" to a version once, so the archive, SHA256SUMS and the provenance check all
# refer to the same release.
$version = if ($env:OPENEZ_VERSION) { $env:OPENEZ_VERSION.TrimStart('v') } else { $null }
if (-not $version) {
    try {
        $latest = Invoke-WebRequest -Uri "https://github.com/$repo/releases/latest" -UseBasicParsing
        # Windows PowerShell 5.1 exposes the final URL as ResponseUri, PowerShell 7 as RequestMessage.RequestUri.
        $finalUri = if ($latest.BaseResponse.ResponseUri) { $latest.BaseResponse.ResponseUri } else { $latest.BaseResponse.RequestMessage.RequestUri }
        if ("$finalUri" -match '/releases/tag/v([^/]+)$') { $version = $Matches[1] }
    } catch {
        $version = $null
    }
    if (-not $version) { Err "Could not find the latest release of $repo. Set OPENEZ_VERSION, or install with npm: npm install -g @openez-graph/cli" }
}
$base = "https://github.com/$repo/releases/download/v$version"

# Succeeds when the version is newer than $lastUnattestedVersion (a -prerelease suffix is ignored).
# A version that does not parse is treated as attested, so its build provenance is still checked.
function Test-AttestedVersion($v) {
    try { return [version](($v -split '-')[0]) -gt $lastUnattestedVersion } catch { return $true }
}

# ── Download and verify ──
$work = Join-Path ([System.IO.Path]::GetTempPath()) ("openez-" + [System.Guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
try {
    Write-Host "Downloading $archive (v$version)..."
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

    # ── Build provenance ──
    # Releases after v1.8.0 carry a GitHub build provenance attestation for every archive, signed
    # by .github/workflows/release.yml. GitHub looks attestations up by the file's digest, so a
    # tampered archive and a release that predates attestations get the same answer ("no
    # attestations found"). Skipping whenever GitHub reports none would therefore let a tampered
    # archive through; the decision goes by version instead. For versions after
    # $lastUnattestedVersion a failed check stops the install; older versions install with a
    # notice and the SHA-256 check only. The check needs a GitHub CLI with `gh attestation`, signed
    # in to github.com; without it the script says so and relies on the SHA-256.
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
        Warn "GitHub CLI (gh) not found; build provenance not checked (SHA-256 only)."
    } elseif (-not (Test-AttestedVersion $version)) {
        Warn "v$version predates build attestations; checked SHA-256 only."
    } else {
        # Native stderr must not turn into terminating errors under "Stop" (Windows PowerShell 5.1).
        $ErrorActionPreference = "Continue"
        & gh auth status --hostname github.com *> $null
        $signedIn = $LASTEXITCODE -eq 0
        if ($signedIn) {
            # gh releases before 2.68 pass `gh auth status` but lack `gh attestation` or its
            # --source-ref flag, so they cannot run the check below.
            $help = & gh attestation verify --help 2>&1 | Out-String
            $canAttest = ($LASTEXITCODE -eq 0) -and ($help -match '--source-ref')
        }
        if ($signedIn -and $canAttest) {
            $verifyOutput = & gh attestation verify (Join-Path $work $archive) --hostname github.com --repo $repo `
                --signer-workflow "$repo/.github/workflows/release.yml" "--source-ref=refs/tags/v$version" 2>&1
            $verified = $LASTEXITCODE -eq 0
        }
        $ErrorActionPreference = "Stop"
        if (-not $signedIn) {
            Warn "gh is not signed in to github.com; build provenance not checked (SHA-256 only). Run 'gh auth login' to have this script verify it."
        } elseif (-not $canAttest) {
            Warn "gh is too old to verify build provenance; checked SHA-256 only. Update the GitHub CLI to have this script verify it."
        } elseif ($verified) {
            Info "Build provenance verified (gh attestation verify)"
        } else {
            $verifyOutput | ForEach-Object { Write-Host "  $_" }
            Err "Build provenance check failed for $archive; not installing."
        }
    }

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
        Warn "Setup for $Agent failed (see above). 'openez setup --help' lists the supported agents."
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
