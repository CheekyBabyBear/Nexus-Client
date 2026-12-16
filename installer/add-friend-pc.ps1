<#
.SYNOPSIS
  Adds this Windows PC to a NEXUS site as a gaming host, in one go.

.DESCRIPTION
  Made for a friend's PC: the NEXUS site runs on someone else's computer, and this PC only lends its
  games. Most people start it from the one-click file in My PCs ("Download the one-click installer"),
  which has the site address built in. It:
    1. gets the NEXUS host agent (the published build, or builds it from source if that is missing),
    2. installs Apollo (the game streaming host) unless Apollo or Sunshine is already installed, and
       gives it a random login that only the agent uses,
    3. installs Tailscale and asks you to sign in with your own free account (any name works),
       names this PC "nexus-client-pc" there and publishes ONLY the stream paths (/nexus, /stream)
       with Tailscale Funnel, so people can reach this PC's stream without port forwarding,
    4. runs install.ps1 with the right options: browser streamer, agent, pairing (it asks for your
       pairing code), WebSocket streaming, start at sign-in, and the streamer's PIN (sent for you).

  Run it again any time to repair the setup. It never opens Apollo's own ports to the internet.

.EXAMPLE
  .\installer\add-friend-pc.ps1 -Server https://nexus-client.example.ts.net
#>
[CmdletBinding()]
param(
  [string] $Server,
  [ValidatePattern('^$|^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$')] [string] $Code,
  [ValidatePattern('^nexus-client[a-z0-9-]*$')] [string] $MachineName = 'nexus-client-pc',
  [int]    $GatewayLocalPort = 9443,
  [string] $AgentExe = (Join-Path $PSScriptRoot 'nexus-host-agent.exe'),
  [string] $AgentUrl = 'https://github.com/CheekyBabyBear/Nexus-Client/releases/download/nexus-client-host-agent/nexus-host-agent.exe'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "    $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "    $msg" -ForegroundColor Yellow }
function Quiet([scriptblock] $Block) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'
  try { & $Block 2>&1 | Out-Null } catch { } finally { $ErrorActionPreference = $old }
}
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Winget-Install([string] $Id) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw 'winget is missing. Install "App Installer" from the Microsoft Store, then run this again.'
  }
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & winget install --id $Id -e --silent --accept-source-agreements --accept-package-agreements } finally { $ErrorActionPreference = $old }
}

# ---- Preconditions ----------------------------------------------------------------------------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this from an elevated PowerShell (Run as administrator), or use the one-click file from My PCs.'
}
if (-not [Environment]::Is64BitOperatingSystem) { throw 'A NEXUS gaming PC needs 64-bit Windows 10 or 11.' }
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
if (-not $Server) { $Server = (Read-Host 'NEXUS site address (https://...)').Trim() }
$Server = $Server.TrimEnd('/')
if (([Uri]$Server).Scheme -ne 'https') { throw 'The NEXUS site address must start with https://' }
Write-Host "Adding this PC to $Server" -ForegroundColor White

# ---- 1. Host agent ------------------------------------------------------------------------------
Step 'NEXUS host agent'
if (Test-Path -LiteralPath $AgentExe) {
  Ok "Using $AgentExe"
} else {
  $got = $false
  try {
    $tmp = "$AgentExe.download"
    Invoke-WebRequest -UseBasicParsing -Uri $AgentUrl -OutFile $tmp
    $want = ((Invoke-WebRequest -UseBasicParsing -Uri "$AgentUrl.sha256").Content -split '\s+')[0].Trim().ToLower()
    $have = (Get-FileHash -Algorithm SHA256 -LiteralPath $tmp).Hash.ToLower()
    if ($want -ne $have) { throw "checksum mismatch ($have, expected $want)" }
    Move-Item -Force -LiteralPath $tmp -Destination $AgentExe
    $got = $true
    Ok 'Downloaded the published agent (checksum OK).'
  } catch {
    Quiet { Remove-Item -Force -LiteralPath "$AgentExe.download" }
    Warn "Could not download the agent ($($_.Exception.Message)). Building it from source instead."
  }
  if (-not $got) {
    $src = Join-Path (Split-Path $PSScriptRoot) 'host-agent'
    if (-not (Test-Path (Join-Path $src 'go.mod'))) { throw "The agent source is missing ($src)." }
    if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
      Winget-Install 'GoLang.Go'
      Refresh-Path
      if (-not (Get-Command go -ErrorAction SilentlyContinue)) { throw 'Go was installed but is not on PATH yet. Close this window and run the installer again.' }
    }
    Push-Location $src
    try {
      $env:CGO_ENABLED = '0'
      & go build -trimpath -o $AgentExe .\cmd\nexus-host-agent
      if ($LASTEXITCODE -ne 0) { throw 'Building the host agent failed (see the Go output above).' }
    } finally { Pop-Location }
    Ok 'Agent built from source.'
  }
}

# ---- 2. Apollo (streaming host) -------------------------------------------------------------------
Step 'Game streaming host (Apollo)'
$hostDir = $null; $hostService = $null
foreach ($c in @(@{ dir = (Join-Path $env:ProgramFiles 'Apollo'); svc = 'ApolloService' }, @{ dir = (Join-Path $env:ProgramFiles 'Sunshine'); svc = 'SunshineService' })) {
  if (-not $hostDir -and (Test-Path (Join-Path $c.dir 'sunshine.exe'))) { $hostDir = $c.dir; $hostService = $c.svc }
}
if ($hostDir) {
  Ok "Already installed: $hostDir"
} else {
  Winget-Install 'ClassicOldSong.Apollo'
  $hostDir = Join-Path $env:ProgramFiles 'Apollo'; $hostService = 'ApolloService'
  if (-not (Test-Path (Join-Path $hostDir 'sunshine.exe'))) {
    throw 'Apollo did not install. Get it from https://github.com/ClassicOldSong/Apollo/releases and run this again.'
  }
  Ok 'Apollo installed.'
}

# A fresh install has no login yet. Give it a random one that only the agent uses (saved in the
# agent's owner-only config). If a login already exists, install.ps1 asks for it instead.
$sunPass = $null
$state = Join-Path $hostDir 'config\sunshine_state.json'
$hasLogin = $false
if (Test-Path -LiteralPath $state) {
  try { $st = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json; $hasLogin = [bool]($st.PSObject.Properties['username'] -and $st.username) } catch { }
}
if ($hasLogin) {
  Ok 'It already has a login. You will be asked for it in a moment (the one you made at https://localhost:47990).'
} else {
  $bytes = New-Object byte[] 18
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $plain = [Convert]::ToBase64String($bytes) -replace '[+/=]', 'x'
  $p = Start-Process -FilePath (Join-Path $hostDir 'sunshine.exe') -ArgumentList @('--creds', 'nexus', $plain) `
    -WorkingDirectory $hostDir -WindowStyle Hidden -PassThru
  if (-not $p.WaitForExit(30000)) { Quiet { $p.Kill() } }
  Quiet { Restart-Service -Name $hostService }
  $sunPass = ConvertTo-SecureString $plain -AsPlainText -Force
  Ok 'Created its login for NEXUS (user "nexus").'
  Write-Host "    If you ever want Apollo's own settings page (https://localhost:47990): user nexus, password $plain"
  $plain = $null
}

# ---- 3. Tailscale Funnel (public https address for this PC's stream) ----------------------------
Step "Public stream address (Tailscale Funnel, free)"
$ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
if (-not (Test-Path $ts)) {
  Winget-Install 'Tailscale.Tailscale'
  if (-not (Test-Path $ts)) { throw 'Tailscale did not install. Get it from https://tailscale.com/download/windows and run this again.' }
}
function TsStatus { $o = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'; try { & $ts status --json 2>$null | ConvertFrom-Json } catch { $null } finally { $ErrorActionPreference = $o } }
$status = TsStatus
if (-not $status -or $status.BackendState -ne 'Running') {
  Write-Host '    Sign in to Tailscale with your own free account (Google, Microsoft or GitHub all work).'
  Write-Host '    If no browser window opens, open the link Tailscale prints below.'
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & $ts up "--hostname=$MachineName" } finally { $ErrorActionPreference = $old }
}
Quiet { & $ts set "--hostname=$MachineName" }
$status = TsStatus
if (-not $status -or $status.BackendState -ne 'Running') { throw 'Tailscale is not signed in. Run this again and finish the sign-in in the browser.' }
$hostName = ([string]$status.Self.DNSName).TrimEnd('.')
if (-not $hostName) { throw 'Tailscale did not report a name for this PC. Run this again.' }
Ok "This PC is $hostName"

# Only the agent's stream gateway goes public, under /nexus and /stream. Tailscale strips the mount
# path, so the target repeats it. The first time, Tailscale asks you to allow Funnel (one click).
$published = $false
for ($try = 1; $try -le 3 -and -not $published; $try++) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try {
    & $ts funnel --bg --set-path /nexus "http://127.0.0.1:$GatewayLocalPort/nexus"
    $a = $LASTEXITCODE
    & $ts funnel --bg --set-path /stream "http://127.0.0.1:$GatewayLocalPort/stream"
    $b = $LASTEXITCODE
  } finally { $ErrorActionPreference = $old }
  if ($a -eq 0 -and $b -eq 0) { $published = $true } elseif ($try -lt 3) {
    Warn 'Funnel is not on yet. Open the link Tailscale printed above, allow Funnel (and HTTPS), then come back.'
    Read-Host '    Press Enter to try again' | Out-Null
  }
}
if (-not $published) { throw 'Tailscale Funnel could not be turned on. Allow it in the Tailscale admin console (Access controls > Funnel) and run this again.' }
$publicUrl = "https://$hostName"
Ok "Stream published at $publicUrl/stream"

# ---- 4. Agent, browser streamer, pairing -----------------------------------------------------------
$installArgs = @{
  Server = $Server; PublicUrl = $publicUrl; BehindTlsProxy = $true; GatewayPort = $GatewayLocalPort
  WebSocketOnly = $true; AgentExe = $AgentExe; SkipSunshine = $true
}
if ($Code) { $installArgs.Code = $Code }
if ($sunPass) { $installArgs.SunshinePassword = $sunPass }
& (Join-Path $PSScriptRoot 'install.ps1') @installArgs

Write-Host @"

All set. This PC now shows up in My PCs on $Server.
  - Keep it on and signed in to Windows when people want to play. The agent and Tailscale start by themselves.
  - Choose who may play in My PCs > Access (Private, Friends Only or Public).
  - To undo: run installer\uninstall.ps1, and "tailscale funnel reset".
"@ -ForegroundColor Green
