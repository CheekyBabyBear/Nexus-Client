<#
.SYNOPSIS
  Installs NEXUS Launcher, the shortcut window you open yourself during a Whole PC stream.
.DESCRIPTION
  Builds nexus-launcher.exe from host-agent (or uses -Exe), copies it to Program Files\NEXUS, and adds
  "NEXUS Launcher" shortcuts to the desktop and the Start Menu. Open it, click "Edit shortcuts",
  pick your apps and a theme, and click Save. Your choice is kept in %APPDATA%\NEXUS\launcher.json.
.PARAMETER Exe
  Use an already built nexus-launcher.exe instead of building it.
.PARAMETER Remove
  Removes the app and its shortcuts.
#>
param([string] $Exe, [switch] $Remove)
$ErrorActionPreference = 'Stop'

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
  if ($Exe) { $argList += @('-Exe', "`"$Exe`"") }
  if ($Remove) { $argList += '-Remove' }
  Start-Process powershell -Verb RunAs -ArgumentList $argList
  return
}

$installDir = Join-Path $env:ProgramFiles 'NEXUS'
$target = Join-Path $installDir 'nexus-launcher.exe'
# Shortcuts go on the signed-in user's desktop even when this runs elevated as another admin account.
$desktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
$startMenu = Join-Path ([Environment]::GetFolderPath('CommonPrograms')) 'NEXUS'
$links = @((Join-Path $desktop 'NEXUS Launcher.lnk'), (Join-Path $startMenu 'NEXUS Launcher.lnk'))

if ($Remove) {
  Get-Process nexus-launcher -ErrorAction SilentlyContinue | Stop-Process -Force
  foreach ($l in $links) { Remove-Item -LiteralPath $l -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
  Write-Host 'NEXUS Launcher removed.' -ForegroundColor Green
  return
}

if (-not $Exe) {
  if (-not (Get-Command go -ErrorAction SilentlyContinue)) { throw 'Go is needed to build the launcher. Run setup.ps1 first, or pass -Exe with a built nexus-launcher.exe.' }
  $Exe = Join-Path $PSScriptRoot 'installer\nexus-launcher.exe'
  Push-Location (Join-Path $PSScriptRoot 'host-agent')
  try {
    $env:CGO_ENABLED = '0'; $env:GOOS = 'windows'; $env:GOARCH = 'amd64'
    # -H=windowsgui: no console window behind the launcher.
    & go build -trimpath -ldflags '-H=windowsgui -s -w' -o $Exe .\cmd\nexus-launcher
    if ($LASTEXITCODE -ne 0) { throw 'Building NEXUS Launcher failed (see the Go output above).' }
  } finally { Pop-Location }
}
if (-not (Test-Path -LiteralPath $Exe)) { throw "nexus-launcher.exe not found at $Exe" }

New-Item -ItemType Directory -Force -Path $installDir, $startMenu | Out-Null
Get-Process nexus-launcher -ErrorAction SilentlyContinue | Stop-Process -Force
Copy-Item -LiteralPath $Exe -Destination $target -Force

$shell = New-Object -ComObject WScript.Shell
foreach ($l in $links) {
  $s = $shell.CreateShortcut($l)
  $s.TargetPath = $target
  $s.WorkingDirectory = $installDir
  $s.Description = 'NEXUS Launcher: your app shortcuts for Whole PC streams'
  $edge = Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'
  if (Test-Path -LiteralPath $edge) { $s.IconLocation = "$edge,0" }
  $s.Save()
}
Write-Host "NEXUS Launcher installed: $target" -ForegroundColor Green
Write-Host '  Open "NEXUS Launcher" from the desktop or the Start Menu, click "Edit shortcuts", pick your apps, and Save.'
