<#
.SYNOPSIS
  A tiny always-on helper that lets Figure OS start NEXUS on this PC when it is off.

.DESCRIPTION
  remote-start.ps1 sets this up; you don't run it by hand. It runs at sign-in as the scheduled task
  "NEXUS Remote Start" and listens only on 127.0.0.1. Tailscale Funnel publishes it at
  https://<your NEXUS address>/nexus-start, so it answers even while Docker and the NEXUS server are off.

    GET  /nexus-start/status   {"nexusStarter":1,"server":"up"|"down","starting":true|false,...}
    POST /nexus-start/start    header X-Nexus-Key: <key>  ->  runs start.ps1 -Quiet once

  The only thing it can do is run start.ps1, which is safe to run any time. Starting needs the key that
  remote-start.ps1 made; the key is kept in C:\ProgramData\NEXUS\remote-start.json.
#>
[CmdletBinding()]
param(
  [string] $ConfigPath = (Join-Path $env:ProgramData 'NEXUS\remote-start.json'),
  [string] $StartScript = '',
  [string] $LogPath = (Join-Path $env:ProgramData 'NEXUS\remote-start.log'),
  [int]    $Port = 0,
  [int]    $WebPort = 8080
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
# Windows PowerShell 5.1 leaves $PSScriptRoot empty in param() defaults.
if (-not $StartScript) { $StartScript = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'start.ps1' }

function Log($m) {
  try {
    if ((Test-Path -LiteralPath $LogPath) -and (Get-Item -LiteralPath $LogPath).Length -gt 1MB) {
      Move-Item -LiteralPath $LogPath -Destination "$LogPath.old" -Force
    }
    Add-Content -LiteralPath $LogPath -Value ("{0:yyyy-MM-dd HH:mm:ss}  {1}" -f (Get-Date), $m) -Encoding utf8
  } catch { }
}

$cfg = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$key = [string] $cfg.key
if ($key.Length -lt 32) { throw "No usable key in $ConfigPath. Run remote-start.ps1 again." }
if ($Port -le 0) { $Port = if ($cfg.PSObject.Properties['port']) { [int] $cfg.port } else { 9445 } }
if (-not (Test-Path -LiteralPath $StartScript)) { throw "start.ps1 not found ($StartScript)." }

$sha = [Security.Cryptography.SHA256]::Create()
$keyHash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($key))
function Test-Key([string] $given) {
  if (-not $given) { return $false }
  $h = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($given.Trim()))
  $diff = 0
  for ($i = 0; $i -lt $h.Length; $i++) { $diff = $diff -bor ($h[$i] -bxor $keyHash[$i]) }
  return ($diff -eq 0)
}

$script:proc = $null
$script:lastStart = $null
$script:lastResult = $null
$script:healthAt = [datetime]::MinValue
$script:healthUp = $false
$script:badTries = New-Object System.Collections.Generic.List[datetime]

function Test-ServerUp {
  if (((Get-Date) - $script:healthAt).TotalSeconds -lt 3) { return $script:healthUp }
  $up = $false
  try {
    $r = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$WebPort/api/health" -TimeoutSec 2
    $up = ($r.StatusCode -eq 200)
  } catch { $up = $false }
  $script:healthUp = $up; $script:healthAt = Get-Date
  return $up
}

function Test-Starting {
  if (-not $script:proc) { return $false }
  if (-not $script:proc.HasExited) { return $true }
  if ($null -eq $script:lastResult) {
    $script:lastResult = if ($script:proc.ExitCode -eq 0) { 'ok' } else { 'failed' }
    Log "start.ps1 finished: $($script:lastResult) (exit $($script:proc.ExitCode))"
    $script:healthAt = [datetime]::MinValue
  }
  return $false
}

function Get-State {
  $starting = Test-Starting
  [ordered]@{
    nexusStarter = 1
    server       = $(if (Test-ServerUp) { 'up' } else { 'down' })
    starting     = $starting
    lastStart    = $(if ($script:lastStart) { $script:lastStart.ToUniversalTime().ToString('o') } else { $null })
    lastResult   = $script:lastResult
  }
}

function Send([IO.Stream] $stream, [int] $code, [string] $reason, $body) {
  $json = if ($null -eq $body) { '' } else { $body | ConvertTo-Json -Compress }
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  $head = "HTTP/1.1 $code $reason`r`n" +
    "Content-Type: application/json; charset=utf-8`r`n" +
    "Content-Length: $($bytes.Length)`r`n" +
    "Cache-Control: no-store`r`n" +
    "Access-Control-Allow-Origin: *`r`n" +
    "Access-Control-Allow-Methods: GET, POST, OPTIONS`r`n" +
    "Access-Control-Allow-Headers: X-Nexus-Key, Content-Type`r`n" +
    "Access-Control-Max-Age: 600`r`n" +
    "X-Content-Type-Options: nosniff`r`n" +
    "Connection: close`r`n`r`n"
  $hb = [Text.Encoding]::ASCII.GetBytes($head)
  $stream.Write($hb, 0, $hb.Length)
  if ($bytes.Length) { $stream.Write($bytes, 0, $bytes.Length) }
  $stream.Flush()
}

function Handle([Net.Sockets.TcpClient] $client) {
  $client.ReceiveTimeout = 5000; $client.SendTimeout = 5000
  $stream = $client.GetStream()
  $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::ASCII, $false, 4096, $true)
  $first = $reader.ReadLine()
  if (-not $first) { return }
  $parts = $first.Split(' ')
  if ($parts.Length -lt 2) { Send $stream 400 'Bad Request' @{ error = 'bad request' }; return }
  $method = $parts[0].ToUpperInvariant()
  $path = ($parts[1] -split '\?', 2)[0].TrimEnd('/')
  $headers = @{}
  for ($n = 0; $n -lt 100; $n++) {
    $line = $reader.ReadLine()
    if ($null -eq $line -or $line -eq '') { break }
    $i = $line.IndexOf(':')
    if ($i -gt 0) { $headers[$line.Substring(0, $i).Trim().ToLowerInvariant()] = $line.Substring($i + 1).Trim() }
  }
  $action = ($path -split '/')[-1]
  if ($action -eq '' -or $action -eq 'nexus-start') { $action = 'status' }

  if ($method -eq 'OPTIONS') { Send $stream 204 'No Content' $null; return }
  if ($action -eq 'status' -and ($method -eq 'GET' -or $method -eq 'HEAD')) { Send $stream 200 'OK' (Get-State); return }
  if ($action -ne 'start') { Send $stream 404 'Not Found' @{ error = 'not found' }; return }
  if ($method -ne 'POST') { Send $stream 405 'Method Not Allowed' @{ error = 'use POST' }; return }

  $now = Get-Date
  $script:badTries.RemoveAll({ param($t) ($now - $t).TotalSeconds -gt 60 }) | Out-Null
  if ($script:badTries.Count -ge 10) { Send $stream 429 'Too Many Requests' @{ error = 'too many wrong keys, wait a minute' }; return }
  if (-not (Test-Key $headers['x-nexus-key'])) {
    $script:badTries.Add($now)
    Log 'Start refused: wrong key.'
    Send $stream 401 'Unauthorized' @{ error = 'wrong key' }
    return
  }

  if (Test-Starting) { $s = Get-State; $s['started'] = $false; Send $stream 202 'Accepted' $s; return }
  $script:healthAt = [datetime]::MinValue
  if (Test-ServerUp) { $s = Get-State; $s['started'] = $false; Send $stream 200 'OK' $s; return }

  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$StartScript`"", '-Quiet')
  $script:proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -WindowStyle Hidden -PassThru
  $script:lastStart = Get-Date
  $script:lastResult = $null
  Log "Starting NEXUS (start.ps1, pid $($script:proc.Id)) at Figure OS's request."
  $s = Get-State; $s['started'] = $true
  Send $stream 202 'Accepted' $s
}

$listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, $Port)
$listener.Start()
Log "Listening on 127.0.0.1:$Port."
try {
  while ($true) {
    $client = $listener.AcceptTcpClient()
    try { Handle $client } catch { Log "Request failed: $($_.Exception.Message)" } finally { $client.Close() }
  }
} finally {
  $listener.Stop()
  Log 'Stopped.'
}
