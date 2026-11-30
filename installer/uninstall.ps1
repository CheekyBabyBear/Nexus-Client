<#
.SYNOPSIS
  Removes the NEXUS host agent from this PC. Sunshine and the streamer are left installed
  (remove them from Settings > Apps if you no longer want them). Also unpair the PC in NEXUS > My PCs.
#>
[CmdletBinding()] param([switch] $KeepConfig)
$ErrorActionPreference = 'Stop'
$installDir = Join-Path $env:ProgramFiles 'NEXUS'
$agent = Join-Path $installDir 'nexus-host-agent.exe'
$ErrorActionPreference = 'SilentlyContinue'
& schtasks.exe /End /TN 'NEXUS Host Agent' 2>&1 | Out-Null
if (Test-Path $agent) { & $agent autostart remove 2>&1 | Out-Null }
$ErrorActionPreference = 'Stop'
Get-Process -Name 'nexus-host-agent' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-NetFirewallRule -DisplayName 'NEXUS stream gateway', 'NEXUS browser streamer (WebRTC)' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
Remove-Item -LiteralPath $agent -Force -ErrorAction SilentlyContinue
if (-not $KeepConfig) { Remove-Item -LiteralPath (Join-Path $env:ProgramData 'NEXUS') -Recurse -Force -ErrorAction SilentlyContinue }
Write-Host 'NEXUS host agent removed. Unpair this PC in NEXUS > My PCs as well.' -ForegroundColor Green
