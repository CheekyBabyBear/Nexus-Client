<#
.SYNOPSIS
  Hosts the whole NEXUS server on this Windows PC, for free, under the name "nexus-client".

.DESCRIPTION
  Run from the NEXUS repository folder in an elevated PowerShell:
      Set-ExecutionPolicy -Scope Process Bypass
      .\installer\setup-server-pc.ps1

  What it sets up:
    - Docker Desktop runs the API server, PostgreSQL and the web app (only on 127.0.0.1:8080).
    - Tailscale Funnel publishes it at https://nexus-client.<your-tailnet>.ts.net with a free certificate.
      No domain, no router port forwarding. The tailnet name is Tailscale's random one, not your name.
    - Voice uses LiveKit Cloud's free plan, so voice never runs on this PC.
    - Optionally pairs this same PC as the gaming host (runs install.ps1), with the stream gateway
      published on the same address under /nexus and /stream (port 443, so it works on school and
      office Wi-Fi that blocks other ports).

  You need, once: a free Tailscale account and a free LiveKit Cloud project (any username works,
  nothing has to use your real name).
#>
[CmdletBinding()]
param(
  [string] $MachineName = 'nexus-client',
  [int]    $WebPort = 8080,
  [int]    $GatewayLocalPort = 9443,
  [switch] $SkipHostPairing
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "    $m" -ForegroundColor Green }
function Warn($m) { Write-Host "    $m" -ForegroundColor Yellow }
function Quiet([scriptblock] $Block) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'
  try { & $Block 2>&1 | Out-Null } catch { } finally { $ErrorActionPreference = $old }
}
function NewSecret([int] $bytes = 36) {
  $b = New-Object byte[] $bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  ([Convert]::ToBase64String($b) -replace '[+/=]', '')
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this from an elevated PowerShell (Run as administrator).' }
$repo = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $repo 'deploy\docker-compose.pc.yml'))) { throw "Run this script from the NEXUS repository (expected $repo\deploy\docker-compose.pc.yml)." }
$deploy = Join-Path $repo 'deploy'
$envFile = Join-Path $deploy '.env.pc'
$compose = @('compose', '-f', (Join-Path $deploy 'docker-compose.pc.yml'), '--env-file', $envFile)

# ---- 1. Docker Desktop ------------------------------------------------------------------------
Step 'Docker Desktop'
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw 'Install Docker Desktop from https://www.docker.com/products/docker-desktop/ and rerun.' }
  & winget install --id Docker.DockerDesktop -e --silent --accept-source-agreements --accept-package-agreements
  Warn 'Docker Desktop was installed. Restart Windows, start Docker Desktop once (accept its terms, keep WSL 2), then rerun this script.'
  exit 0
}
$ready = $false
for ($i = 0; $i -lt 60; $i++) {
  Quiet { & docker info }
  if ($LASTEXITCODE -eq 0) { $ready = $true; break }
  if ($i -eq 0) {
    $dd = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
    if (Test-Path $dd) { Start-Process $dd; Write-Host '    Starting Docker Desktop...' }
  }
  Start-Sleep 3
}
if (-not $ready) { throw 'Docker is not running. Start Docker Desktop and rerun.' }
Ok 'Docker is running. (In Docker Desktop settings, keep "Start Docker Desktop when you sign in" on so NEXUS comes back after a reboot.)'

# ---- 2. Tailscale -------------------------------------------------------------------------------
Step "Tailscale (public https address for '$MachineName')"
$ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
if (-not (Test-Path $ts)) {
  & winget install --id Tailscale.Tailscale -e --silent --accept-source-agreements --accept-package-agreements
  if (-not (Test-Path $ts)) { throw 'Tailscale did not install. Get it from https://tailscale.com/download/windows and rerun.' }
}
$status = $null
Quiet { $script:status = & $ts status --json | ConvertFrom-Json }
if (-not $status -or $status.BackendState -ne 'Running') {
  Write-Host '    A browser window opens: sign in to Tailscale (a GitHub or Microsoft account with any name is fine).'
  & $ts up --hostname=$MachineName
}
& $ts set --hostname=$MachineName
$status = & $ts status --json | ConvertFrom-Json
$hostName = ($status.Self.DNSName).TrimEnd('.')
if (-not $hostName -or -not $hostName.StartsWith($MachineName)) {
  Warn "Tailscale calls this PC '$hostName'. If another device already uses '$MachineName', rename or remove it in the Tailscale admin console (Machines) and rerun."
}
Ok "This PC is $hostName"
Write-Host '    If Funnel is not enabled for your tailnet yet, the next step prints a link to turn it on (one click).'

# ---- 3. LiveKit Cloud (voice) ----------------------------------------------------------------------
Step 'Voice: LiveKit Cloud (free plan)'
$existing = @{}
if (Test-Path $envFile) { Get-Content $envFile | Where-Object { $_ -match '^\s*([A-Z_]+)=(.*)$' } | ForEach-Object { $existing[$Matches[1]] = $Matches[2] } }
if ($existing['LIVEKIT_URL'] -and $existing['LIVEKIT_API_KEY'] -and $existing['LIVEKIT_API_SECRET']) {
  Ok "Using the saved LiveKit project $($existing['LIVEKIT_URL'])"
  $lkUrl = $existing['LIVEKIT_URL']; $lkKey = $existing['LIVEKIT_API_KEY']; $lkSecret = $existing['LIVEKIT_API_SECRET']
} else {
  Write-Host '    1. Sign up at https://cloud.livekit.io (free). Name the project nexus-client.'
  Write-Host '    2. Settings > Keys > Create key. Copy the WebSocket URL, API key and API secret.'
  $lkUrl = (Read-Host '    LiveKit WebSocket URL (wss://....livekit.cloud)').Trim()
  if ($lkUrl -notmatch '^wss://[A-Za-z0-9.-]+$') { throw 'That does not look like a LiveKit URL (wss://<project>.livekit.cloud).' }
  $lkKey = (Read-Host '    API key').Trim()
  $sec = Read-Host '    API secret' -AsSecureString
  $lkSecret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
# A cut-off paste into the hidden prompt leaves a 1-character secret, and every voice login then fails with 401.
if ($lkKey -notmatch '^API[A-Za-z0-9]{8,}$') { throw 'That does not look like a LiveKit API key (it starts with API). Run setup again and paste the key from LiveKit Cloud > Settings > API Keys.' }
if ($lkSecret.Length -lt 20) { throw "The LiveKit API secret is only $($lkSecret.Length) characters long, so the paste was probably cut off. Run setup again and paste the full secret (right-click or Ctrl+V once)." }
$lkHost = ([Uri]($lkUrl -replace '^wss://', 'https://')).Host
# LiveKit Cloud moves each call to a regional server (wss://<project>.<region>.production.livekit.cloud),
# so the page must be allowed to connect to every livekit.cloud subdomain, not just the project URL.
$lkCsp = if ($lkHost -match '\.livekit\.(cloud|run)$') { "wss://$lkHost https://$lkHost wss://*.livekit.cloud https://*.livekit.cloud wss://*.livekit.run https://*.livekit.run" } else { "wss://$lkHost https://$lkHost" }

# ---- 4. Secrets and settings ----------------------------------------------------------------------
Step 'Secrets'
$values = [ordered]@{
  NEXUS_HOST                 = $hostName
  POSTGRES_PASSWORD          = $(if ($existing['POSTGRES_PASSWORD']) { $existing['POSTGRES_PASSWORD'] } else { NewSecret })
  JWT_SECRET                 = $(if ($existing['JWT_SECRET']) { $existing['JWT_SECRET'] } else { NewSecret 48 })
  LIVEKIT_URL                = $lkUrl
  LIVEKIT_API_KEY            = $lkKey
  LIVEKIT_API_SECRET         = $lkSecret
  LIVEKIT_CSP                = $lkCsp
  SMTP_URL                   = $(if ($existing['SMTP_URL']) { $existing['SMTP_URL'] } else { '' })
  MAIL_FROM                  = $(if ($existing['MAIL_FROM']) { $existing['MAIL_FROM'] } else { 'NEXUS <no-reply@localhost>' })
}
Set-Content -LiteralPath $envFile -Value ($values.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -Encoding ascii
& icacls.exe $envFile /inheritance:r /grant:r "*S-1-5-32-544:F" "$($env:USERNAME):F" | Out-Null
$keyFile = Join-Path $deploy 'secrets\stream_ticket_key.pem'
if (-not (Test-Path $keyFile)) {
  # Ed25519 key for stream tickets, generated inside a throwaway container (no OpenSSL needed on Windows).
  $pem = & docker run --rm node:22-bookworm-slim node -e "process.stdout.write(require('crypto').generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'}))"
  if ($LASTEXITCODE -ne 0 -or -not ($pem -join "`n").Contains('PRIVATE KEY')) { throw 'Could not generate the stream ticket key.' }
  Set-Content -LiteralPath $keyFile -Value ($pem -join "`n") -Encoding ascii
  & icacls.exe $keyFile /inheritance:r /grant:r "*S-1-5-32-544:F" "$($env:USERNAME):F" | Out-Null
}
Ok "Saved to $envFile (never commit this file)."

# ---- 5. Start the server ---------------------------------------------------------------------------
Step 'Building and starting the NEXUS server (first run takes a few minutes)'
& docker @compose up -d --build
if ($LASTEXITCODE -ne 0) { throw 'docker compose failed. See the output above.' }
$up = $false
for ($i = 0; $i -lt 60; $i++) {
  try { if ((Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$WebPort/api/health" -TimeoutSec 3).StatusCode -eq 200) { $up = $true; break } } catch { }
  Start-Sleep 3
}
if (-not $up) { throw "The server did not answer on http://127.0.0.1:$WebPort/api/health. Run: docker $($compose -join ' ') logs server" }
Ok 'Server is up.'

# ---- 6. Publish it --------------------------------------------------------------------------------
Step 'Publishing with Tailscale Funnel'
& $ts funnel --bg $WebPort
if ($LASTEXITCODE -ne 0) { throw 'Tailscale Funnel failed. Open the link it printed to enable Funnel for your tailnet, then rerun.' }
if (-not $SkipHostPairing) {
  # The stream gateway shares port 443 under two paths. Tailscale strips the mount path, so the target repeats it.
  & $ts funnel --bg --set-path /nexus "http://127.0.0.1:$GatewayLocalPort/nexus"
  & $ts funnel --bg --set-path /stream "http://127.0.0.1:$GatewayLocalPort/stream"
}
$publicUrl = "https://$hostName"
Ok "NEXUS is live at $publicUrl"

Write-Host @"

    In LiveKit Cloud > Settings > Webhooks, add:
        $publicUrl/api/voice/webhook   (signing key: the API key above)
    so NEXUS knows who is in each voice room.
"@

# ---- 7. Pair this PC as the gaming host ---------------------------------------------------------
if (-not $SkipHostPairing) {
  Step 'Pair this PC as the gaming host'
  Write-Host "    1. Open $publicUrl and create your account (use any username)."
  Write-Host '    2. My PCs > Add a PC (name it nexus-client) > Create pairing code.'
  $code = (Read-Host '    Pairing code (or press Enter to skip for now)').Trim()
  if ($code) {
    & (Join-Path $PSScriptRoot 'install.ps1') -Server "http://127.0.0.1:$WebPort" -Code $code `
      -PublicUrl "https://$hostName" -BehindTlsProxy -GatewayPort $GatewayLocalPort -WebSocketOnly
  } else {
    Write-Host "    Later: .\installer\install.ps1 -Server http://127.0.0.1:$WebPort -Code XXXX-XXXX -PublicUrl https://$hostName -BehindTlsProxy -GatewayPort $GatewayLocalPort -WebSocketOnly"
  }
}

Write-Host @"

Done. Share $publicUrl with friends.
  - Restart the server:  docker $($compose -join ' ') restart
  - See logs:            docker $($compose -join ' ') logs -f server
  - Stop publishing:     tailscale funnel reset
Keep this PC on and signed in while friends use NEXUS.
"@ -ForegroundColor Green
