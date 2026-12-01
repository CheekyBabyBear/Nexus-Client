<#
.SYNOPSIS
  Makes NEXUS start by itself when you sign in to Windows, by running start.ps1 in the background.

.DESCRIPTION
      powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\startup.ps1
  Adds a scheduled task named "NEXUS Start" that runs start.ps1 -Quiet, with no window, 30 seconds
  after you sign in. Its log is C:\ProgramData\NEXUS\start.log.

  To turn it off again:
      powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\startup.ps1 -Remove

  Keep the PC signed in (locking it is fine): the host agent runs in your session so it can open games.
#>
[CmdletBinding()]
param([switch] $Remove)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
$taskName = 'NEXUS Start'

$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', "`"$PSCommandPath`"")
  if ($Remove) { $argList += '-Remove' }
  Start-Process powershell.exe -Verb RunAs -ArgumentList $argList
  return
}

if ($Remove) {
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host 'NEXUS will no longer start at sign-in.' -ForegroundColor Green
  } else { Write-Host 'NEXUS was not set to start at sign-in.' }
  return
}

$start = Join-Path $PSScriptRoot 'start.ps1'
if (-not (Test-Path -LiteralPath $start)) { throw "start.ps1 not found next to startup.ps1 ($start)." }
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$start`" -Quiet" -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$trigger.Delay = 'PT30S'
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
  -Description 'Starts the NEXUS server, public address and host agent at sign-in.' -Force | Out-Null

Write-Host "Done. NEXUS starts by itself about 30 seconds after you sign in to Windows." -ForegroundColor Green
Write-Host "Log: $(Join-Path $env:ProgramData 'NEXUS\start.log')"
Write-Host 'To turn it off: startup.ps1 -Remove'
