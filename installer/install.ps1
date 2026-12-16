<#
.SYNOPSIS
  Sets up a Windows gaming PC as a NEXUS host.

.DESCRIPTION
  Run once in an elevated PowerShell on the gaming PC. It:
    1. installs Sunshine (winget, LizardByte.Sunshine) and locks its web UI to this PC
       (if Apollo, a Sunshine fork, is already installed, it uses Apollo instead),
    2. installs the moonlight-web-stream browser streamer (GitHub release, or -StreamerZip) on
       127.0.0.1:8090 under /stream, accepting only users signed in by the NEXUS gateway,
    3. installs nexus-host-agent.exe to Program Files,
    4. stores your Sunshine web UI credentials in the agent's owner-only config (never sent anywhere),
    5. pairs the agent with your NEXUS PC using the one-time code from My PCs,
    6. configures the stream gateway (public https URL, certificate or TLS tunnel),
    7. opens ONE inbound firewall rule for the gateway port, scoped to the agent program,
    8. registers the agent to start at sign-in and starts it,
    9. pairs the streamer with Sunshine: it shows a PIN that you type into Sunshine's web UI.

  -WebSocketOnly makes the stream skip WebRTC and use WebSockets over HTTPS. Use it when the PC
  can't receive UDP (no port forwarding, school or office Wi-Fi); it loads faster there.

  It never opens Sunshine's own ports to the internet, never stores your Windows password,
  and the agent only accepts the fixed, lease-checked commands described in docs/WINDOWS-HOST.md.

.EXAMPLE
  .\install.ps1 -Server https://nexus.example.com -Code ABCD-EFGH -PublicUrl https://pc.example.net:8443 -CertFile C:\certs\pc.pem -KeyFile C:\certs\pc.key

.EXAMPLE
  # A friend's PC on someone else's NEXUS site: use installer\add-friend-pc.ps1 (or the one-click
  # download in My PCs), which sets up Apollo, Tailscale Funnel and the agent, then runs this script.

.EXAMPLE
  # TLS terminated by a tunnel (e.g. Cloudflare Tunnel) in front of the gateway on :8443
  .\install.ps1 -Server https://nexus.example.com -Code ABCD-EFGH -PublicUrl https://pc.example.net -BehindTlsProxy
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $Server,
  # Leave out to be asked for it at the pairing step (codes expire after 10 minutes, so this is safer for slow installs).
  [ValidatePattern('^$|^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$')] [string] $Code,
  [string] $PublicUrl,
  [string] $CertFile,
  [string] $KeyFile,
  [switch] $BehindTlsProxy,
  [int]    $GatewayPort = 8443,
  [int]    $StreamerPort = 8090,
  [switch] $WebSocketOnly,
  [string] $AgentExe = (Join-Path $PSScriptRoot 'nexus-host-agent.exe'),
  [string] $StreamerZip,
  [string] $SunshineUser = 'nexus',
  # Given by add-friend-pc.ps1 after it set fresh Sunshine/Apollo credentials; otherwise you are asked.
  [System.Security.SecureString] $SunshinePassword,
  [switch] $SkipSunshine,
  [switch] $SkipStreamer,
  [switch] $NoStart
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "    $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "    $msg" -ForegroundColor Yellow }
# Windows PowerShell 5.1 turns native stderr into terminating errors under 'Stop'; run best-effort commands here.
function Quiet([scriptblock] $Block) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'SilentlyContinue'
  try { & $Block 2>&1 | Out-Null } catch { } finally { $ErrorActionPreference = $old }
}

function Set-Prop($Obj, [string] $Name, $Value) {
  if ($Obj.PSObject.Properties[$Name]) { $Obj.$Name = $Value } else { $Obj | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}
function Read-Json([string] $Path) { Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json }
# The streamer is written in Rust and its JSON reader does not accept a byte-order mark.
function Write-Json([string] $Path, $Obj) { [IO.File]::WriteAllText($Path, ($Obj | ConvertTo-Json -Depth 32), (New-Object Text.UTF8Encoding $false)) }

# The streamer listens on 127.0.0.1 only, under /stream, and trusts only the user name the agent's
# gateway puts in X-Forwarded-User (the gateway strips that header from browser requests).
function Set-StreamerConfig {
  $dir = Split-Path $streamerExe
  $cfgFile = Join-Path $dir 'server\config.json'
  if (-not (Test-Path -LiteralPath $cfgFile)) {
    Push-Location $dir; try { Quiet { & $streamerExe config generate } } finally { Pop-Location }
  }
  if (Test-Path -LiteralPath $cfgFile) { $cfg = Read-Json $cfgFile } else {
    New-Item -ItemType Directory -Force -Path (Split-Path $cfgFile) | Out-Null
    $cfg = New-Object PSObject
  }
  if (-not $cfg.PSObject.Properties['web_server']) { Set-Prop $cfg 'web_server' (New-Object PSObject) }
  Set-Prop $cfg.web_server 'bind_address' "127.0.0.1:$StreamerPort"
  Set-Prop $cfg.web_server 'url_path_prefix' '/stream'
  Set-Prop $cfg.web_server 'forwarded_header' ([pscustomobject]@{ username_header = 'X-Forwarded-User'; auto_create_missing_user = $true; ignore_case = $false })
  Write-Json $cfgFile $cfg
  Ok "Streamer set to 127.0.0.1:$StreamerPort/stream, gateway sign-in only."
}

# After the streamer has run once: the saved host must use 127.0.0.1 (localhost may resolve to ::1),
# and with -WebSocketOnly the normal user role may not use WebRTC.
function Set-StreamerData {
  $dataFile = Join-Path (Split-Path $streamerExe) 'server\data.json'
  if (-not (Test-Path -LiteralPath $dataFile)) { return }
  Quiet { & schtasks.exe /End /TN 'NEXUS Host Agent' }
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $streamerExe } | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep 2
  $data = Read-Json $dataFile
  if ($data.PSObject.Properties['hosts']) { foreach ($h in @($data.hosts)) { if ($h.PSObject.Properties['address'] -and $h.address -eq 'localhost') { $h.address = '127.0.0.1' } } }
  if ($WebSocketOnly -and $data.PSObject.Properties['roles']) {
    foreach ($r in @($data.roles)) { if ($r.PSObject.Properties['ty'] -and $r.ty -eq 'User' -and $r.PSObject.Properties['permissions']) { Set-Prop $r.permissions 'allow_transport_webrtc' $false } }
    Ok 'Stream set to WebSockets over HTTPS (works without UDP or port forwarding).'
  }
  Write-Json $dataFile $data
  if (-not $NoStart) { Quiet { & schtasks.exe /Run /TN 'NEXUS Host Agent' } }
}

# Moonlight pairing between the streamer and Sunshine, done as the gateway's user so NEXUS sessions see it.
function Pair-Streamer {
  $base = "http://127.0.0.1:$StreamerPort/stream"
  $hdr = @{ 'X-Forwarded-User' = 'nexus-player' }
  $up = $false
  for ($i = 0; $i -lt 30; $i++) { try { Invoke-WebRequest -UseBasicParsing "$base/" -Headers $hdr -TimeoutSec 3 | Out-Null; $up = $true; break } catch { Start-Sleep 2 } }
  if (-not $up) { throw "the streamer did not answer on $base" }
  $r = Invoke-RestMethod -Method Post "$base/api/host" -Headers $hdr -ContentType 'application/json' -Body '{"address":"127.0.0.1","http_port":null}'
  $id = $null
  foreach ($c in @($r, $(if ($r.PSObject.Properties['host']) { $r.host }))) {
    if ($null -eq $c) { continue }
    foreach ($k in 'host_id', 'id') { if ($null -eq $id -and $c.PSObject.Properties[$k]) { $id = $c.$k } }
  }
  if ($null -eq $id) { throw 'the streamer did not return a host id' }
  Add-Type -AssemblyName System.Net.Http
  $client = New-Object System.Net.Http.HttpClient
  $client.Timeout = [TimeSpan]::FromMinutes(5)
  $req = New-Object System.Net.Http.HttpRequestMessage ([System.Net.Http.HttpMethod]::Post), "$base/api/pair"
  $req.Headers.Add('X-Forwarded-User', 'nexus-player')
  $req.Content = New-Object System.Net.Http.StringContent ((@{ host_id = $id } | ConvertTo-Json -Compress)), ([Text.Encoding]::UTF8), 'application/json'
  $res = $client.SendAsync($req, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).Result
  $reader = New-Object IO.StreamReader ($res.Content.ReadAsStreamAsync().Result)
  $pin = ($reader.ReadLine() | ConvertFrom-Json).Pin
  if (-not $pin) { throw 'the streamer did not return a PIN' }
  Write-Host ''
  Write-Host "    PIN: $pin" -ForegroundColor White
  # The agent can send the PIN itself with the saved credentials; older agents have no "pin" command.
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & $agent pin --config $configPath $pin 2>&1 | Out-Null; $auto = ($LASTEXITCODE -eq 0) } catch { $auto = $false } finally { $ErrorActionPreference = $old }
  if ($auto) {
    Ok 'PIN sent to Sunshine automatically.'
  } else {
    Write-Host '    Open https://localhost:47990, sign in, go to the PIN tab and enter it (any device name).'
    Write-Host '    Waiting for you to send it...'
  }
  $rest = $reader.ReadToEnd()
  if ($rest -match 'Fail|Error') { throw "pairing did not finish: $rest" }
  Ok 'Streamer paired with Sunshine.'
}

# ---- Preconditions ----------------------------------------------------------------------------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this script from an elevated PowerShell (Run as administrator).'
}
if (-not [Environment]::Is64BitOperatingSystem) { throw 'NEXUS host needs 64-bit Windows 10 or 11.' }
$serverUri = [Uri]$Server
if ($serverUri.Scheme -ne 'https' -and $serverUri.Host -notin @('localhost', '127.0.0.1')) { throw '-Server must be an https URL.' }
if ($PublicUrl) {
  if (([Uri]$PublicUrl).Scheme -ne 'https') { throw '-PublicUrl must be an https URL (browsers need TLS for the stream).' }
  if (-not $BehindTlsProxy -and (-not $CertFile -or -not $KeyFile)) {
    throw 'Give -CertFile and -KeyFile for the gateway, or -BehindTlsProxy when a tunnel/reverse proxy terminates TLS.'
  }
  foreach ($f in @($CertFile, $KeyFile)) { if ($f -and -not (Test-Path -LiteralPath $f)) { throw "File not found: $f" } }
}
if (-not (Test-Path -LiteralPath $AgentExe)) { throw "nexus-host-agent.exe not found at $AgentExe (pass -AgentExe)." }

$installDir = Join-Path $env:ProgramFiles 'NEXUS'
$dataDir    = Join-Path $env:ProgramData 'NEXUS'
$agent      = Join-Path $installDir 'nexus-host-agent.exe'
$configPath = Join-Path $dataDir 'agent.json'
New-Item -ItemType Directory -Force -Path $installDir, $dataDir | Out-Null

# Restrict the data folder (holds the agent's private key and the Sunshine credentials) to SYSTEM and Administrators.
& icacls.exe $dataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null

# ---- 1. Sunshine ------------------------------------------------------------------------------
$sunshineDir = Join-Path $env:ProgramFiles 'Sunshine'
$sunshineService = 'SunshineService'
$apolloDir = Join-Path $env:ProgramFiles 'Apollo'
if (Test-Path (Join-Path $apolloDir 'sunshine.exe')) {
  # Apollo is a Sunshine fork with the same API; it keeps sunshine.exe but has its own folder and service.
  $sunshineDir = $apolloDir; $sunshineService = 'ApolloService'; $SkipSunshine = $true
  Step 'Apollo is installed; using it in place of Sunshine'
}
if (-not $SkipSunshine) {
  Step 'Installing Sunshine (hardware video encoder)'
  if (Test-Path (Join-Path $sunshineDir 'sunshine.exe')) {
    Ok 'Sunshine is already installed.'
  } else {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
      throw 'winget is not available. Install "App Installer" from the Microsoft Store, or install Sunshine from https://github.com/LizardByte/Sunshine/releases and rerun with -SkipSunshine.'
    }
    & winget install --id LizardByte.Sunshine -e --silent --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) { throw "winget could not install Sunshine (exit $LASTEXITCODE)." }
    Ok 'Sunshine installed.'
  }
}
$sunshineConf = Join-Path $sunshineDir 'config\sunshine.conf'
if (Test-Path -LiteralPath $sunshineConf) {
  # Sunshine's web UI and REST API stay reachable from this PC only. The agent talks to it on 127.0.0.1.
  # address_family = both: the streamer may resolve localhost to ::1, which an IPv4-only Sunshine refuses.
  $lines = @(Get-Content -LiteralPath $sunshineConf | Where-Object { $_ -notmatch '^\s*(origin_web_ui_allowed|address_family)\s*=' })
  $lines += 'origin_web_ui_allowed = pc'
  $lines += 'address_family = both'
  Set-Content -LiteralPath $sunshineConf -Value $lines -Encoding ascii
  Ok 'Sunshine web UI restricted to this PC (origin_web_ui_allowed = pc), listening on IPv4 and IPv6.'
  Restart-Service -Name $sunshineService -ErrorAction SilentlyContinue
} else {
  Warn "sunshine.conf not found at $sunshineConf. Set origin_web_ui_allowed = pc in Sunshine's settings yourself."
}

# ---- 2. Browser streamer -------------------------------------------------------------------------
$streamerDir = Join-Path $installDir 'moonlight-web-stream'
$streamerExe = $null
if (-not $SkipStreamer) {
  Step 'Installing the browser streamer (moonlight-web-stream)'
  $zip = $StreamerZip
  if (-not $zip) {
    $rel = Invoke-RestMethod -UseBasicParsing -Headers @{ 'User-Agent' = 'nexus-installer' } 'https://api.github.com/repos/MrCreativ3001/moonlight-web-stream/releases/latest'
    $asset = $rel.assets | Where-Object { $_.name -match 'windows' -and $_.name -match '\.zip$' -and $_.name -match 'x86_64|amd64|x64' } | Select-Object -First 1
    if (-not $asset) { $asset = $rel.assets | Where-Object { $_.name -match 'windows' -and $_.name -match '\.zip$' } | Select-Object -First 1 }
    if (-not $asset) { throw "No Windows build found in moonlight-web-stream $($rel.tag_name). Download it yourself and pass -StreamerZip." }
    $zip = Join-Path $env:TEMP $asset.name
    Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $zip
    Ok "Downloaded $($asset.name) ($($rel.tag_name))."
  }
  New-Item -ItemType Directory -Force -Path $streamerDir | Out-Null
  Expand-Archive -LiteralPath $zip -DestinationPath $streamerDir -Force
  $streamerExe = Get-ChildItem -LiteralPath $streamerDir -Recurse -Filter '*.exe' |
    Where-Object { $_.Name -match 'web|server|moonlight' } | Select-Object -First 1 -ExpandProperty FullName
  if (-not $streamerExe) { throw "Could not find the streamer executable in $streamerDir." }
  Ok "Streamer at $streamerExe"
  Set-StreamerConfig
}

# ---- 3. Agent ---------------------------------------------------------------------------------
Step 'Installing the NEXUS host agent'
Quiet { & schtasks.exe /End /TN 'NEXUS Host Agent' }
Get-Process -Name 'nexus-host-agent' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Copy-Item -LiteralPath $AgentExe -Destination $agent -Force
Ok "Agent $(& $agent version) at $agent"
# Put the agent on PATH, so "nexus-host-agent games add ..." works in any new terminal.
$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
if (-not (($machinePath -split ';') -contains $installDir)) {
  [Environment]::SetEnvironmentVariable('Path', ($machinePath.TrimEnd(';') + ';' + $installDir), 'Machine')
  Ok "Added $installDir to PATH (open a new terminal to use nexus-host-agent)."
}

# ---- 4. Sunshine credentials -----------------------------------------------------------------------
Step 'Sunshine web UI credentials'
Write-Host '    Use the username and password you set when you first opened Sunshine (https://localhost:47990).'
Write-Host '    They stay in the agent config on this PC and are never sent to NEXUS.'
if ($SunshinePassword) {
  $user = $SunshineUser; $secure = $SunshinePassword
  Ok "Using the Sunshine login '$user' that this installer just created."
} else {
  $user = Read-Host "    Sunshine username [$SunshineUser]"
  if (-not $user) { $user = $SunshineUser }
  $secure = Read-Host '    Sunshine password' -AsSecureString
}
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  $plain | & $agent configure --config $configPath --sunshine-user $user --sunshine-password-stdin --sunshine-config $sunshineConf
  if ($LASTEXITCODE -ne 0) { throw 'Saving the Sunshine credentials failed.' }
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr); $plain = $null
}
Ok 'Saved.'

# ---- 5. Pair -----------------------------------------------------------------------------------
Step 'Pairing with NEXUS'
$pairedOk = $false
for ($try = 1; $try -le 3 -and -not $pairedOk; $try++) {
  if (-not $Code) {
    Write-Host "    On $Server, open My PCs, pick (or add) this PC and click Create pairing code."
    do { $Code = (Read-Host '    Pairing code').Trim() } until ($Code -match '^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$')
  }
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & $agent pair --config $configPath --server $Server --code $Code.ToUpper() } finally { $ErrorActionPreference = $old }
  if ($LASTEXITCODE -eq 0) { $pairedOk = $true } else {
    Warn 'Pairing did not work. Codes work once and expire after 10 minutes: create a new one.'
    $Code = ''
  }
}
if (-not $pairedOk) { throw 'Pairing failed. Create a new code in My PCs and rerun.' }

# ---- 6. Gateway -------------------------------------------------------------------------------
Step 'Stream gateway'
$cfgArgs = @('configure', '--config', $configPath, '--gateway-listen', ":$GatewayPort",
  '--streamer-url', "http://127.0.0.1:$StreamerPort", '--streamer-prefix', '/stream')
if ($streamerExe) { $cfgArgs += @('--streamer-exe', $streamerExe, '--streamer-workdir', (Split-Path $streamerExe)) }
if ($PublicUrl) {
  $cfgArgs += @('--public-url', $PublicUrl)
  if ($BehindTlsProxy) { $cfgArgs += @('--behind-tls-proxy', 'true') } else { $cfgArgs += @('--cert', (Resolve-Path $CertFile).Path, '--key', (Resolve-Path $KeyFile).Path) }
}
& $agent @cfgArgs
if ($LASTEXITCODE -ne 0) { throw 'Saving the gateway settings failed.' }
if ($PublicUrl) { Ok "Gateway on :$GatewayPort, reachable at $PublicUrl" } else { Warn 'No -PublicUrl given: friends cannot stream yet. Rerun "nexus-host-agent configure --public-url ..." later (see docs/WINDOWS-HOST.md).' }

# ---- 7. Firewall --------------------------------------------------------------------------------
Step 'Firewall'
Get-NetFirewallRule -DisplayName 'NEXUS stream gateway' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
if ($PublicUrl -and -not $BehindTlsProxy) {
  New-NetFirewallRule -DisplayName 'NEXUS stream gateway' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $GatewayPort -Program $agent -Profile Any | Out-Null
  Ok "Inbound TCP $GatewayPort allowed for the agent only. Forward this port on your router to this PC."
} else {
  Ok 'No inbound rule needed (tunnel or no public URL).'
}
if ($streamerExe) {
  Get-NetFirewallRule -DisplayName 'NEXUS browser streamer (WebRTC)' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -DisplayName 'NEXUS browser streamer (WebRTC)' -Direction Inbound -Action Allow -Protocol UDP -Program $streamerExe -Profile Any | Out-Null
  Ok 'WebRTC media (UDP) allowed for the streamer program. Its web server stays on 127.0.0.1 behind the gateway.'
}

# ---- 8. Autostart ---------------------------------------------------------------------------------
Step 'Start at sign-in'
& $agent autostart --config $configPath install
if ($LASTEXITCODE -ne 0) { throw 'Registering autostart failed.' }
if (-not $NoStart) { & schtasks.exe /Run /TN 'NEXUS Host Agent' | Out-Null; Ok 'Agent started. My PCs should show "Host agent connected" within a few seconds.' }

# ---- 9. Streamer pairing -------------------------------------------------------------------------
$paired = $false
if ($streamerExe -and -not $NoStart) {
  Step 'Pairing the streamer with Sunshine (one time)'
  try { Pair-Streamer; $paired = $true } catch { Warn "Automatic pairing did not work ($($_.Exception.Message))." }
}
if ($streamerExe) { Set-StreamerData }

Step 'What this PC can do'
& $agent detect

if ($paired -or -not $streamerExe) {
  Write-Host "`nDone. Start a session in NEXUS to stream this PC. docs/TESTING.md has the hardware checklist." -ForegroundColor Green
} else {
  Write-Host @"

Done, except one step at this PC: pair the streamer with Sunshine. Rerun this script, or see
"Two one-time steps at the PC" in docs/WINDOWS-HOST.md. docs/TESTING.md has the hardware checklist.
"@ -ForegroundColor Green
}
