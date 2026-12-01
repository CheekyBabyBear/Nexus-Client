<#
.SYNOPSIS
  Starts NEXUS on this PC after setup.ps1 has run: Docker + server, the public address, and the host agent.

.DESCRIPTION
  No admin needed. Safe to run any time; it only starts what is not running yet.
      powershell -ExecutionPolicy Bypass -File .\start.ps1
  To run it automatically when you sign in to Windows, use startup.ps1.
#>
[CmdletBinding()]
param([int] $WebPort = 8080, [int] $GatewayLocalPort = 9443)

$ErrorActionPreference = 'Stop'
$repo = $PSScriptRoot
$deploy = Join-Path $repo 'deploy'
$envFile = Join-Path $deploy '.env.pc'
if (-not (Test-Path $envFile)) { throw "No $envFile yet. Run setup.ps1 first." }
function Step($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Healthy { try { (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$WebPort/api/health" -TimeoutSec 3).StatusCode -eq 200 } catch { $false } }
# docker writes progress to stderr; keep Windows PowerShell 5.1 from treating that as an error.
function Invoke-Docker { $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'; try { & docker.exe @args 2>&1 | Out-Null; $LASTEXITCODE } finally { $ErrorActionPreference = $old } }

Step 'Docker'
if ((Invoke-Docker info) -ne 0) {
  $dd = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
  if (-not (Test-Path $dd)) { throw 'Docker Desktop is not installed. Run setup.ps1.' }
  Start-Process $dd
  $ok = $false
  foreach ($i in 1..60) { Start-Sleep 3; if ((Invoke-Docker info) -eq 0) { $ok = $true; break } }
  if (-not $ok) { throw 'Docker Desktop did not start within 3 minutes.' }
}

Step 'NEXUS server'
if ((Invoke-Docker compose -f (Join-Path $deploy 'docker-compose.pc.yml') --env-file $envFile up -d) -ne 0) { throw 'docker compose up failed. Run it by hand to see why.' }
$ok = $false
foreach ($i in 1..40) { if (Healthy) { $ok = $true; break }; Start-Sleep 3 }
if (-not $ok) { throw "The server is not answering on http://127.0.0.1:$WebPort/api/health." }

Step 'Public address (Tailscale Funnel)'
$ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
$status = & $ts status --json | ConvertFrom-Json
if ($status.BackendState -ne 'Running') { throw 'Tailscale is not signed in. Open Tailscale from the tray and sign in.' }
& $ts funnel --bg "http://127.0.0.1:$WebPort" | Out-Null
& $ts funnel --bg --set-path /nexus "http://127.0.0.1:$GatewayLocalPort/nexus" | Out-Null
& $ts funnel --bg --set-path /stream "http://127.0.0.1:$GatewayLocalPort/stream" | Out-Null
$url = 'https://' + $status.Self.DNSName.TrimEnd('.')

Step 'Host agent'
if (Get-ScheduledTask -TaskName 'NEXUS Host Agent' -ErrorAction SilentlyContinue) {
  if (-not (Get-Process nexus-host-agent -ErrorAction SilentlyContinue)) { & schtasks.exe /Run /TN 'NEXUS Host Agent' | Out-Null }
} else { Write-Host '    No host agent on this PC (server only).' }

Write-Host "`nNEXUS is running at $url" -ForegroundColor Green
