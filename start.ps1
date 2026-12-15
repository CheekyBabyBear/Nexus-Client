<#
.SYNOPSIS
  Starts NEXUS on this PC: Docker and the server, the public Tailscale address, Sunshine or Apollo,
  and the host agent. Safe to run any time; anything already running is left alone.

.DESCRIPTION
  Run it after setup.ps1 has been run once:
      powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\start.ps1
  To run it automatically when you sign in to Windows, run startup.ps1 once.

.PARAMETER Quiet
  No prompts and no pause at the end; output goes to C:\ProgramData\NEXUS\start.log. startup.ps1 uses this.
#>
[CmdletBinding()]
param(
  [switch] $Quiet,
  [int]    $WebPort = 8080,
  [int]    $GatewayLocalPort = 9443
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  if ($Quiet) { throw 'start.ps1 -Quiet must run as administrator (startup.ps1 sets that up).' }
  Start-Process powershell.exe -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
  return
}

$logDir = Join-Path $env:ProgramData 'NEXUS'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
if ($Quiet) { Start-Transcript -Path (Join-Path $logDir 'start.log') -Force | Out-Null }

function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "    $m" -ForegroundColor Green }
function Warn($m) { Write-Host "    $m" -ForegroundColor Yellow }
function Quiet([scriptblock] $Block) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'
  try { & $Block 2>&1 | Out-Null } catch { } finally { $ErrorActionPreference = $old }
}
function Wait-Until([scriptblock] $Test, [int] $Seconds) {
  $end = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $end) { try { if (& $Test) { return $true } } catch { }; Start-Sleep 3 }
  return $false
}

$root = $PSScriptRoot
$deploy = Join-Path $root 'deploy'
$envFile = Join-Path $deploy '.env.pc'
$problems = 0
try {
  if (-not (Test-Path -LiteralPath $envFile)) { throw "deploy\.env.pc not found. Run setup.ps1 first." }

  # ---- Docker and the server -------------------------------------------------------------------
  Step 'Docker Desktop'
  $docker = Get-Command docker -ErrorAction SilentlyContinue
  if (-not $docker) { throw 'Docker is not installed. Run setup.ps1 first.' }
  $dockerUp = { $o = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'; & docker info 2>&1 | Out-Null; $ok = ($LASTEXITCODE -eq 0); $ErrorActionPreference = $o; $ok }
  if (-not (& $dockerUp)) {
    $desktop = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
    if (Test-Path -LiteralPath $desktop) { Start-Process -FilePath $desktop }
    if (-not (Wait-Until $dockerUp 240)) { throw 'Docker did not start within 4 minutes. Open Docker Desktop and run start.ps1 again.' }
  }
  Ok 'Docker is running.'

  # Older setups only allowed the LiveKit project URL in the page's CSP, but LiveKit Cloud moves each
  # call to a regional *.livekit.cloud server, so voice failed with "Could not reach the voice server".
  try {
    $lines = Get-Content -LiteralPath $envFile
    $csp = $lines | Where-Object { $_ -match '^LIVEKIT_CSP=' } | Select-Object -First 1
    if ($csp -and $csp -match 'livekit\.(cloud|run)' -and $csp -notmatch '\*\.livekit\.cloud') {
      $fixed = $lines | ForEach-Object { if ($_ -match '^LIVEKIT_CSP=') { "$_ wss://*.livekit.cloud https://*.livekit.cloud wss://*.livekit.run https://*.livekit.run" } else { $_ } }
      Set-Content -LiteralPath $envFile -Value $fixed -Encoding ascii
      Ok 'Allowed LiveKit Cloud regional servers for voice.'
    }
  } catch { Warn "Could not update LIVEKIT_CSP in deploy\.env.pc ($($_.Exception.Message)). Run start.ps1 as administrator once." }

  # The site must know the address Tailscale Funnel serves it on; otherwise the server refuses the
  # browser's live-updates connection (and voice ringing) as coming from the wrong origin.
  try {
    $tsExe = (Get-Command tailscale -ErrorAction SilentlyContinue).Source
    if (-not $tsExe) { $tsExe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }
    if (Test-Path -LiteralPath $tsExe) {
      $dns = ((& $tsExe status --json | ConvertFrom-Json).Self.DNSName).TrimEnd('.')
      $lines = Get-Content -LiteralPath $envFile
      $cur = ($lines | Where-Object { $_ -match '^NEXUS_HOST=' } | Select-Object -First 1) -replace '^NEXUS_HOST=', ''
      if ($dns -and $cur -and $dns -ne $cur) {
        Set-Content -LiteralPath $envFile -Value ($lines | ForEach-Object { if ($_ -match '^NEXUS_HOST=') { "NEXUS_HOST=$dns" } else { $_ } }) -Encoding ascii
        Ok "Site address updated to $dns (was $cur)."
      }
    }
  } catch { Warn "Could not check the Tailscale address ($($_.Exception.Message))." }

  Step 'NEXUS server'
  $compose = @('compose', '-f', (Join-Path $deploy 'docker-compose.pc.yml'), '--env-file', $envFile)
  & docker @compose up -d
  if ($LASTEXITCODE -ne 0) { throw 'Starting the server containers failed.' }
  if (Wait-Until { (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$WebPort/api/health" -TimeoutSec 3).StatusCode -eq 200 } 180) {
    Ok "Server is up on 127.0.0.1:$WebPort."
  } else { Warn "The server is not answering yet. Check: docker $($compose -join ' ') logs server"; $problems++ }

  # ---- Public address ----------------------------------------------------------------------------
  Step 'Public address (Tailscale Funnel)'
  $ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
  if (-not (Test-Path -LiteralPath $ts)) { Warn 'Tailscale is not installed. Run setup.ps1.'; $problems++ } else {
    Quiet { Start-Service -Name Tailscale }
    $online = Wait-Until { $s = & $ts status --json | ConvertFrom-Json; $s.BackendState -eq 'Running' } 90
    if (-not $online) { Warn 'Tailscale is not signed in. Open Tailscale from the Start menu and sign in.'; $problems++ } else {
      # Funnel settings normally survive restarts; setting them again is harmless and repairs them if not.
      Quiet { & $ts funnel --bg $WebPort }
      if (Test-Path (Join-Path $env:ProgramData 'NEXUS\agent.json')) {
        Quiet { & $ts funnel --bg --set-path /nexus "http://127.0.0.1:$GatewayLocalPort/nexus" }
        Quiet { & $ts funnel --bg --set-path /stream "http://127.0.0.1:$GatewayLocalPort/stream" }
      }
      # Figure OS's Start button (remote-start.ps1) lives at /nexus-start.
      $remoteStart = Join-Path $env:ProgramData 'NEXUS\remote-start.json'
      if (Test-Path -LiteralPath $remoteStart) {
        $rsPort = 9445
        try { $p = (Get-Content -LiteralPath $remoteStart -Raw | ConvertFrom-Json).port; if ($p) { $rsPort = [int] $p } } catch { }
        Quiet { & $ts funnel --bg --set-path /nexus-start "http://127.0.0.1:$rsPort/nexus-start" }
      }
      $name = ((& $ts status --json | ConvertFrom-Json).Self.DNSName).TrimEnd('.')
      Ok "NEXUS is at https://$name"
    }
  }

  # ---- Gaming host -----------------------------------------------------------------------------
  if (Test-Path (Join-Path $env:ProgramData 'NEXUS\agent.json')) {
    Step 'Gaming host'
    foreach ($svc in 'ApolloService', 'SunshineService') {
      $s = Get-Service -Name $svc -ErrorAction SilentlyContinue
      if ($s) {
        if ($s.Status -ne 'Running') { Start-Service -Name $svc }
        Ok "$svc is running."
        break
      }
    }
    if (-not (Get-Process -Name 'nexus-host-agent' -ErrorAction SilentlyContinue)) {
      Quiet { & schtasks.exe /Run /TN 'NEXUS Host Agent' }
      if (Wait-Until { Get-Process -Name 'nexus-host-agent' -ErrorAction SilentlyContinue } 20) { Ok 'Host agent started.' }
      else { Warn 'The host agent did not start. Run installer\install.ps1 again.'; $problems++ }
    } else { Ok 'Host agent is running.' }
  }

  if ($problems -eq 0) { Write-Host "`nNEXUS is running." -ForegroundColor Green }
  else { Write-Host "`nNEXUS started with $problems problem(s); see the yellow lines above." -ForegroundColor Yellow }
} catch {
  Write-Host "`n$($_.Exception.Message)" -ForegroundColor Red
  $problems++
} finally {
  if ($Quiet) { Stop-Transcript | Out-Null } else { Read-Host "`nPress Enter to close" | Out-Null }
}
if ($problems) { exit 1 }
