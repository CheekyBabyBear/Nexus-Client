<#
.SYNOPSIS
  One file that sets up NEXUS on this Windows gaming PC: the server, free public HTTPS, and the PC
  itself as the gaming host.

.DESCRIPTION
  Run it from the NEXUS folder (GitHub > Code > Download ZIP, then unzip, for example to C:\nexus-client):

      powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\setup.ps1

  It asks for administrator rights by itself. Safe to run again: finished steps are skipped, and if
  Windows needs a restart (first Docker install), restart and run the same command again.

  What it does:
    1. Installs Go (winget) if needed and builds the NEXUS host agent from this folder.
    2. Runs installer\setup-server-pc.ps1: Docker Desktop, Tailscale (this PC becomes "nexus-client"),
       LiveKit Cloud keys for voice, generated secrets, the server containers, and Tailscale Funnel.
    3. Asks for a pairing code from NEXUS and runs installer\install.ps1: Sunshine (or Apollo if it is
       installed), the browser streamer, the agent, and the streamer pairing. You type the PIN it shows
       into Sunshine.

  You need, once: a free Tailscale account and a free LiveKit Cloud project. Neither needs your real name.

.PARAMETER SkipHostPairing
  Only set up the server. Pair a gaming PC later with installer\install.ps1.
#>
[CmdletBinding()]
param(
  [switch] $SkipHostPairing
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "    $m" -ForegroundColor Green }

# ---- Administrator ------------------------------------------------------------------------------
$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'Asking for administrator rights...'
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', "`"$PSCommandPath`"")
  if ($SkipHostPairing) { $argList += '-SkipHostPairing' }
  Start-Process powershell.exe -Verb RunAs -ArgumentList $argList
  return
}

$root = $PSScriptRoot
foreach ($p in 'installer\setup-server-pc.ps1', 'installer\install.ps1', 'host-agent\go.mod', 'deploy\docker-compose.pc.yml') {
  if (-not (Test-Path (Join-Path $root $p))) { throw "Run setup.ps1 from the unzipped NEXUS folder ($p is missing)." }
}
Set-Location $root

# ---- 1. Host agent ------------------------------------------------------------------------------
Step 'Building the NEXUS host agent'
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw 'winget is missing. Install "App Installer" from the Microsoft Store and run this again.' }
  & winget install --id GoLang.Go -e --silent --scope machine --accept-source-agreements --accept-package-agreements
  Refresh-Path
  if (-not (Get-Command go -ErrorAction SilentlyContinue)) { throw 'Go was installed but is not on PATH yet. Close this window and run setup.ps1 again.' }
  Ok 'Go installed.'
}
$agentExe = Join-Path $root 'installer\nexus-host-agent.exe'
Push-Location (Join-Path $root 'host-agent')
try {
  $env:CGO_ENABLED = '0'
  & go build -trimpath -o $agentExe .\cmd\nexus-host-agent
  if ($LASTEXITCODE -ne 0) { throw 'Building the host agent failed (see the Go output above).' }
} finally { Pop-Location }
Ok "Agent built: $agentExe"

Step 'NEXUS Launcher (shortcut window for Whole PC streams)'
& (Join-Path $root 'install-launcher.ps1')

# ---- 2 and 3. Server, public address, and this PC as the gaming host -------------------------------
$serverArgs = @{}
if ($SkipHostPairing) { $serverArgs.SkipHostPairing = $true }
& (Join-Path $root 'installer\setup-server-pc.ps1') @serverArgs

Step 'Start at sign-in'
$auto = (Read-Host '    Start NEXUS by itself when you sign in to Windows? [Y/n]').Trim()
if ($auto -notmatch '^(n|no)$') { & (Join-Path $root 'startup.ps1') } else { Write-Host '    Skipped. Run startup.ps1 any time to turn it on, and start.ps1 to start NEXUS by hand.' }

Step 'All done'
Write-Host '    Share your NEXUS address with friends. They sign up there, and you give them access in My PCs > Access.'
Write-Host '    In My PCs > Launcher, pick the apps that open on the PC during Whole PC sessions.'
Write-Host '    Test the stream from another device. On this PC, the streamed mouse and your real mouse fight each other.'
