<#
.SYNOPSIS
  Lets Figure OS start NEXUS on this PC, for days you forget to start it yourself. Run it once.

.DESCRIPTION
      powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\remote-start.ps1

  It asks for administrator rights by itself, then:
  - makes a secret start key (kept in C:\ProgramData\NEXUS\remote-start.json),
  - adds a scheduled task "NEXUS Remote Start" that runs nexus-starter.ps1 at sign-in and keeps it running,
  - publishes it at https://<your NEXUS address>/nexus-start with Tailscale Funnel,
  - shows the key and copies it, so you can paste it into Figure OS the first time you press Start.

  The starter can only run start.ps1, and only with the key. Keep the PC on and signed in (locking it
  is fine), the same as for NEXUS itself.

      remote-start.ps1 -ShowKey    shows the key again
      remote-start.ps1 -NewKey     makes a new key (the old one stops working)
      remote-start.ps1 -Remove     turns it off
#>
[CmdletBinding()]
param(
  [switch] $Remove,
  [switch] $ShowKey,
  [switch] $NewKey,
  [int]    $Port = 9445
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "    $m" -ForegroundColor Green }
function Warn($m) { Write-Host "    $m" -ForegroundColor Yellow }

$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'Asking for administrator rights...'
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', "`"$PSCommandPath`"", '-Port', $Port)
  if ($Remove)  { $argList += '-Remove' }
  if ($ShowKey) { $argList += '-ShowKey' }
  if ($NewKey)  { $argList += '-NewKey' }
  Start-Process powershell.exe -Verb RunAs -ArgumentList $argList
  return
}

$taskName = 'NEXUS Remote Start'
$dataDir = Join-Path $env:ProgramData 'NEXUS'
$cfgPath = Join-Path $dataDir 'remote-start.json'
$starter = Join-Path $PSScriptRoot 'nexus-starter.ps1'
$ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
if (-not (Test-Path -LiteralPath $ts)) { $c = Get-Command tailscale -ErrorAction SilentlyContinue; if ($c) { $ts = $c.Source } }

function Invoke-Tailscale {
  # Tailscale writes notes to stderr; with ErrorAction Stop, Windows PowerShell would treat those as errors.
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & $ts @args 2>&1 | Out-Null; return ($LASTEXITCODE -eq 0) } catch { return $false } finally { $ErrorActionPreference = $old }
}

function Stop-Starter {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'nexus-starter\.ps1' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Remove) {
  Step 'Turning off remote start'
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false }
  Stop-Starter
  if (Test-Path -LiteralPath $ts) { [void] (Invoke-Tailscale funnel --set-path /nexus-start off) }
  if (Test-Path -LiteralPath $cfgPath) { Remove-Item -LiteralPath $cfgPath -Force }
  Ok 'Figure OS can no longer start NEXUS on this PC.'
  return
}

if (-not (Test-Path -LiteralPath $starter)) { throw "nexus-starter.ps1 not found next to remote-start.ps1 ($starter)." }
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'start.ps1'))) { throw 'start.ps1 not found. Run remote-start.ps1 from the NEXUS folder.' }
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

# ---- Key ------------------------------------------------------------------------------------------
$key = $null
if ((Test-Path -LiteralPath $cfgPath) -and -not $NewKey) {
  try { $key = [string] (Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json).key } catch { $key = $null }
}
if (-not $key -or $key.Length -lt 32) {
  $bytes = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($bytes); $rng.Dispose()
  $key = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  Ok 'Made a new start key.'
}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
@{ key = $key; port = $Port } | ConvertTo-Json | Set-Content -LiteralPath $cfgPath -Encoding ascii
# Only administrators, SYSTEM and you can read the key.
& icacls.exe $cfgPath /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' "${user}:F" | Out-Null

function Show-Key {
  $addr = $null
  if (Test-Path -LiteralPath $ts) { try { $addr = ((& $ts status --json | ConvertFrom-Json).Self.DNSName).TrimEnd('.') } catch { } }
  Write-Host "`nYour start key:" -ForegroundColor Cyan
  Write-Host "    $key" -ForegroundColor White
  try { Set-Clipboard -Value $key; Ok 'It is copied, so you can paste it into Figure OS.' } catch { }
  Write-Host "`nIn Figure OS, open any Nexus cloud app and press Start PC (top bar). Paste the key the first time."
  if ($addr) { Write-Host "The starter answers at https://$addr/nexus-start/status" }
  Write-Host 'Keep the key private. remote-start.ps1 -NewKey makes a new one.'
}

if ($ShowKey) { Show-Key; return }

# ---- Scheduled task -----------------------------------------------------------------------------
Step 'Starter task'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$starter`"" -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
  -Description 'Lets Figure OS start NEXUS on this PC (runs nexus-starter.ps1).' -Force | Out-Null
Stop-Starter
Start-ScheduledTask -TaskName $taskName
$up = $false
$end = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $end) {
  try { $r = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/nexus-start/status" -TimeoutSec 2; if ($r.StatusCode -eq 200) { $up = $true; break } } catch { }
  Start-Sleep 1
}
if ($up) { Ok "Starter is running on 127.0.0.1:$Port and starts by itself when you sign in." }
else { Warn "The starter did not answer yet. Its log is $(Join-Path $dataDir 'remote-start.log')." }

# ---- Public path ----------------------------------------------------------------------------------
Step 'Public address (Tailscale Funnel)'
if (-not (Test-Path -LiteralPath $ts)) { Warn 'Tailscale is not installed. Run setup.ps1 first.' }
else {
  if (Invoke-Tailscale funnel --bg --set-path /nexus-start "http://127.0.0.1:$Port/nexus-start") { Ok 'Published at /nexus-start on your NEXUS address.' }
  else { Warn 'Tailscale could not publish /nexus-start. Make sure Tailscale is signed in, then run this again.' }
}

Show-Key
