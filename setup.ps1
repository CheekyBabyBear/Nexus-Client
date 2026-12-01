<#
.SYNOPSIS
  One command to set up (or update) NEXUS on a Windows PC: the server, the public address and the gaming host.

.DESCRIPTION
  Run from the repository folder in an elevated PowerShell (Run as administrator):

      powershell -ExecutionPolicy Bypass -File .\setup.ps1

  It:
    1. builds the host agent (installs Go with winget if needed),
    2. runs installer\setup-server-pc.ps1: Docker Desktop, Tailscale Funnel, LiveKit Cloud keys, secrets,
       the server containers, and the public https address (with /nexus and /stream on port 443),
    3. which then runs installer\install.ps1: Sunshine (or Apollo, if installed), the browser streamer,
       the agent, NEXUS pairing and the streamer's one-time PIN pairing, in WebSocket mode so it works
       on school and office Wi-Fi.

  Safe to run again: it keeps your secrets, database and pairings, and rebuilds/updates what changed.
  To update only the server, press Enter at the pairing-code prompt.

  Things only you can do, and the script asks for them: sign in to Tailscale, paste LiveKit keys,
  create your NEXUS account and a pairing code, type your Sunshine/Apollo login, and enter one PIN.

.PARAMETER SkipHostPairing
  Only set up the server (no gaming host on this PC).
#>
[CmdletBinding()]
param(
  [string] $MachineName = 'nexus-client',
  [switch] $SkipHostPairing
)

$ErrorActionPreference = 'Stop'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this from an elevated PowerShell (right-click Start > Terminal (Admin)).'
}
$repo = $PSScriptRoot
if (-not (Test-Path (Join-Path $repo 'installer\setup-server-pc.ps1'))) { throw "Run setup.ps1 from the NEXUS repository folder ($repo looks incomplete)." }

# ---- 1. Host agent ---------------------------------------------------------------------------------
if (-not $SkipHostPairing) {
  Write-Host "`n==> Building the host agent" -ForegroundColor Cyan
  $go = Get-Command go -ErrorAction SilentlyContinue
  $goExe = if ($go) { $go.Source } else { Join-Path $env:ProgramFiles 'Go\bin\go.exe' }
  if (-not (Test-Path $goExe)) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw 'Install Go from https://go.dev/dl/ (or "App Installer" for winget) and rerun.' }
    & winget install --id GoLang.Go -e --silent --accept-source-agreements --accept-package-agreements
    if (-not (Test-Path $goExe)) { throw 'Go did not install. Get it from https://go.dev/dl/ and rerun.' }
  }
  Push-Location (Join-Path $repo 'host-agent')
  try {
    & $goExe build -o ..\installer\nexus-host-agent.exe .\cmd\nexus-host-agent
    if ($LASTEXITCODE -ne 0) { throw 'Building the host agent failed (see the Go output above).' }
  } finally { Pop-Location }
  Write-Host "    Built installer\nexus-host-agent.exe" -ForegroundColor Green
}

# ---- 2 and 3. Server, public address and gaming host ---------------------------------------------------
& (Join-Path $repo 'installer\setup-server-pc.ps1') -MachineName $MachineName -SkipHostPairing:$SkipHostPairing
