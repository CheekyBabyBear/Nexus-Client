<#
.SYNOPSIS
  Makes NEXUS start by itself when you sign in to Windows (adds start.ps1 to your Startup apps).

.DESCRIPTION
  No admin needed.
      powershell -ExecutionPolicy Bypass -File .\startup.ps1           # turn on
      powershell -ExecutionPolicy Bypass -File .\startup.ps1 -Remove   # turn off
  It shows up as "NEXUS" in Settings > Apps > Startup, where you can also switch it off.
  Also keep "Start Docker Desktop when you sign in" on in Docker Desktop's settings.
#>
[CmdletBinding()]
param([switch] $Remove)

$ErrorActionPreference = 'Stop'
$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'NEXUS.lnk'
if ($Remove) {
  Remove-Item -LiteralPath $lnk -ErrorAction SilentlyContinue
  Write-Host 'NEXUS will no longer start at sign-in.' -ForegroundColor Green
  return
}
$start = Join-Path $PSScriptRoot 'start.ps1'
if (-not (Test-Path $start)) { throw "start.ps1 not found next to this script ($start)." }
$sh = New-Object -ComObject WScript.Shell
$s = $sh.CreateShortcut($lnk)
$s.TargetPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$s.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$start`""
$s.WorkingDirectory = $PSScriptRoot
$s.Description = 'Start NEXUS'
$s.Save()
Write-Host "NEXUS will start when you sign in ($lnk)." -ForegroundColor Green
