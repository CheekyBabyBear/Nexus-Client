// The one-click "add this PC" installer offered in My PCs. It is a small Windows .cmd file with this
// site's address built in: it asks for administrator rights, downloads the NEXUS installer scripts from
// GitHub and runs installer/add-friend-pc.ps1 (Apollo, Tailscale Funnel, the host agent, pairing).
export const REPO_ZIP = 'https://github.com/CheekyBabyBear/Nexus-Client/archive/refs/heads/master.zip';
export const FILE_NAME = 'nexus-client-add-pc.cmd';

// Only plain https URLs go into the batch file: no quotes, %, &, ^ or spaces that cmd would interpret.
export function safeServerUrl(url) {
  const u = String(url ?? '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~/-]*)?$/.test(u)) throw new Error('The site address must be a plain https URL.');
  return u;
}

export function friendInstallerCmd(serverUrl) {
  const server = safeServerUrl(serverUrl);
  const bat = [
    '@echo off',
    `rem NEXUS: adds this Windows PC as a gaming host for ${server}`,
    'rem Double-click it. It asks for administrator rights, then sets everything up.',
    'setlocal',
    `set "NEXUS_SERVER=${server}"`,
    'set "NEXUS_SELF=%~f0"',
    'net session >nul 2>&1',
    'if errorlevel 1 (',
    '  echo Asking for administrator rights...',
    '  powershell -NoProfile -Command "Start-Process -FilePath $env:NEXUS_SELF -Verb RunAs"',
    '  exit /b',
    ')',
    'title NEXUS - add this PC',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "$t=[IO.File]::ReadAllText($env:NEXUS_SELF); $m='#NEXUS-'+'POWERSHELL#'; & ([scriptblock]::Create($t.Substring($t.LastIndexOf($m))))"`,
    'echo.',
    'pause',
    'exit /b',
  ];
  const ps = [
    '#NEXUS-POWERSHELL#',
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'try {',
    '  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12',
    "  $dir = Join-Path $env:ProgramFiles 'NEXUS\\setup'",
    "  $zip = Join-Path $env:TEMP 'nexus-client-setup.zip'",
    "  Write-Host 'Downloading the NEXUS installer...'",
    `  Invoke-WebRequest -UseBasicParsing -Uri '${REPO_ZIP}' -OutFile $zip`,
    '  if (Test-Path -LiteralPath $dir) { Remove-Item -Recurse -Force -LiteralPath $dir }',
    '  Expand-Archive -LiteralPath $zip -DestinationPath $dir -Force',
    '  $src = Get-ChildItem -LiteralPath $dir -Directory | Select-Object -First 1',
    "  & (Join-Path $src.FullName 'installer\\add-friend-pc.ps1') -Server $env:NEXUS_SERVER",
    '} catch {',
    "  Write-Host ''",
    '  Write-Host "Setup stopped: $($_.Exception.Message)" -ForegroundColor Red',
    "  Write-Host 'Fix that, then double-click the file again. It picks up where it left off.'",
    '}',
  ];
  return [...bat, ...ps, ''].join('\r\n');
}

export function downloadFriendInstaller(serverUrl) {
  const blob = new Blob([friendInstallerCmd(serverUrl)], { type: 'application/octet-stream' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = FILE_NAME;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
