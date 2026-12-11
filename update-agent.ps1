<#
.SYNOPSIS
  Updates the NEXUS host agent on this PC from this folder, and puts it on PATH.

.DESCRIPTION
  Run it after you download a newer copy of NEXUS (or git pull), from the NEXUS folder:

      powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\update-agent.ps1

  It asks for administrator rights by itself, builds the agent from host-agent\, stops the running
  agent, replaces C:\Program Files\NEXUS\nexus-host-agent.exe, adds that folder to PATH and starts the
  agent again. Pairing and settings in C:\ProgramData\NEXUS\agent.json are kept.

  Afterwards, in a terminal opened as administrator:
      nexus-host-agent games add undertale "E:\Games\Undertale\UNDERTALE.exe" Undertale
      nexus-host-agent games list
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "    $m" -ForegroundColor Green }

$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'Asking for administrator rights...'
  Start-Process powershell.exe -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', "`"$PSCommandPath`"")
  return
}

$root = $PSScriptRoot
if (-not (Test-Path (Join-Path $root 'host-agent\go.mod'))) { throw 'Run update-agent.ps1 from the NEXUS folder (host-agent\go.mod is missing).' }
if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (Get-Command go -ErrorAction SilentlyContinue)) { throw 'Go is not installed. Run setup.ps1 once first, or install Go from https://go.dev/dl/.' }
}

Step 'Building the NEXUS host agent'
$built = Join-Path $root 'installer\nexus-host-agent.exe'
Push-Location (Join-Path $root 'host-agent')
try {
  $env:CGO_ENABLED = '0'
  & go build -trimpath -o $built .\cmd\nexus-host-agent
  if ($LASTEXITCODE -ne 0) { throw 'Building the host agent failed (see the Go output above).' }
} finally { Pop-Location }
Ok "Built $built"

Step 'Installing it'
$installDir = Join-Path $env:ProgramFiles 'NEXUS'
$agent = Join-Path $installDir 'nexus-host-agent.exe'
$configPath = Join-Path $env:ProgramData 'NEXUS\agent.json'
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$old = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'
& schtasks.exe /End /TN 'NEXUS Host Agent' 2>&1 | Out-Null
$ErrorActionPreference = $old
Get-Process -Name 'nexus-host-agent' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1
Copy-Item -LiteralPath $built -Destination $agent -Force
Ok "Agent $(& $agent version) at $agent"

$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
if (-not (($machinePath -split ';') -contains $installDir)) {
  [Environment]::SetEnvironmentVariable('Path', ($machinePath.TrimEnd(';') + ';' + $installDir), 'Machine')
  Ok "Added $installDir to PATH."
}

if (Test-Path -LiteralPath $configPath) {
  & $agent autostart --config $configPath install | Out-Null
  & schtasks.exe /Run /TN 'NEXUS Host Agent' | Out-Null
  Ok 'Agent started again.'
} else {
  Write-Host '    This PC is not paired yet. Run setup.ps1 (or installer\install.ps1) to pair it.' -ForegroundColor Yellow
}

Step 'Done'
Write-Host '    Open a new terminal as administrator and add your games, for example:'
Write-Host '      nexus-host-agent games add undertale "E:\Games\Undertale\UNDERTALE.exe" Undertale'
